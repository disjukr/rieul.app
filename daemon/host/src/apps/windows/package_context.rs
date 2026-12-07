use std::collections::HashSet;
use std::mem::size_of;
use std::ptr::{null_mut, NonNull};

use rieul_daemon_core::generated::rpc::WindowsPackageContext;
use rieul_daemon_core::traits::ServiceError;
use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS};
use windows_sys::Win32::Storage::Packaging::Appx::{
    ClosePackageInfo, FindPackagesByPackageFamily, GetPackageInfo, OpenPackageInfoByFullName,
    _PACKAGE_INFO_REFERENCE, PACKAGE_FILTER_DIRECT, PACKAGE_FILTER_HEAD,
    PACKAGE_FILTER_IS_IN_RELATED_SET, PACKAGE_FILTER_OPTIONAL, PACKAGE_INFO,
    PACKAGE_PROPERTY_BUNDLE, PACKAGE_PROPERTY_RESOURCE,
};

use crate::apps::{path_key, validate_local_platform_path};

pub fn is_package_family_name(name: &str) -> bool {
    name.rsplit_once('_').is_some_and(|(name, publisher)| {
        (3..=50).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            && publisher.len() == 13
            && publisher.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}

fn query_error(operation: &str, status: u32) -> ServiceError {
    ServiceError::OperationFailed(format!("{operation}: Windows error {status}"))
}

fn invalid_response() -> ServiceError {
    ServiceError::OperationFailed("Invalid Windows package metadata".into())
}

/// Decode a pointer whose NUL-terminated contents are owned by a Win32 output buffer.
fn read_wide(buffer: &[u16], value: *const u16) -> Result<String, ServiceError> {
    let byte_offset = (value as usize)
        .checked_sub(buffer.as_ptr() as usize)
        .filter(|offset| offset % size_of::<u16>() == 0)
        .ok_or_else(invalid_response)?;
    let suffix = buffer
        .get(byte_offset / size_of::<u16>()..)
        .ok_or_else(invalid_response)?;
    let end = suffix
        .iter()
        .position(|ch| *ch == 0)
        .ok_or_else(invalid_response)?;
    String::from_utf16(&suffix[..end]).map_err(|_| invalid_response())
}

fn find_package_full_names(family_name: &str) -> Result<Vec<String>, ServiceError> {
    let family: Vec<_> = family_name.encode_utf16().chain([0]).collect();
    let (mut count, mut length) = (0, 0);
    let status = unsafe {
        FindPackagesByPackageFamily(
            family.as_ptr(),
            PACKAGE_FILTER_HEAD,
            &mut count,
            null_mut(),
            &mut length,
            null_mut(),
            null_mut(),
        )
    };
    match status {
        ERROR_SUCCESS if count == 0 => return Ok(Vec::new()),
        ERROR_INSUFFICIENT_BUFFER
            if count > 0 && count <= 128 && length > 0 && length <= 65_536 => {}
        _ => return Err(query_error("FindPackagesByPackageFamily", status)),
    }
    let mut names = vec![null_mut(); count as usize];
    let mut buffer = vec![0u16; length as usize];
    let status = unsafe {
        FindPackagesByPackageFamily(
            family.as_ptr(),
            PACKAGE_FILTER_HEAD,
            &mut count,
            names.as_mut_ptr(),
            &mut length,
            buffer.as_mut_ptr(),
            null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(query_error("FindPackagesByPackageFamily", status));
    }
    names
        .get(..count as usize)
        .ok_or_else(invalid_response)?
        .iter()
        .map(|name| read_wide(&buffer, *name))
        .collect()
}

struct PackageReference(NonNull<_PACKAGE_INFO_REFERENCE>);

impl Drop for PackageReference {
    fn drop(&mut self) {
        unsafe { ClosePackageInfo(self.0.as_ptr()) };
    }
}

struct Package {
    full_name: String,
    path: String,
}

fn read_registered_graph(full_name: &str) -> Result<Vec<Package>, ServiceError> {
    let full_name: Vec<_> = full_name.encode_utf16().chain([0]).collect();
    let mut reference = null_mut();
    let status = unsafe { OpenPackageInfoByFullName(full_name.as_ptr(), 0, &mut reference) };
    if status != ERROR_SUCCESS {
        return Err(query_error("OpenPackageInfoByFullName", status));
    }
    let reference = PackageReference(NonNull::new(reference).ok_or_else(invalid_response)?);
    // Use the static graph Windows has resolved for this user, not package
    // names parsed from the manifest followed by an arbitrary version choice.
    const FLAGS: u32 = PACKAGE_FILTER_HEAD
        | PACKAGE_FILTER_DIRECT
        | PACKAGE_FILTER_OPTIONAL
        | PACKAGE_FILTER_IS_IN_RELATED_SET;
    let (mut length, mut count) = (0, 0);
    let status = unsafe {
        GetPackageInfo(
            reference.0.as_ptr(),
            FLAGS,
            &mut length,
            null_mut(),
            &mut count,
        )
    };
    if status == ERROR_SUCCESS && count == 0 {
        return Ok(Vec::new());
    }
    if status != ERROR_INSUFFICIENT_BUFFER || length == 0 || length > 1_048_576 {
        return Err(query_error("GetPackageInfo", status));
    }
    // The buffer starts with PACKAGE_INFO records followed by owned UTF-16
    // strings. A u64 allocation provides enough alignment for both.
    let mut storage = vec![0u64; (length as usize).div_ceil(size_of::<u64>())];
    let status = unsafe {
        GetPackageInfo(
            reference.0.as_ptr(),
            FLAGS,
            &mut length,
            storage.as_mut_ptr().cast(),
            &mut count,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(query_error("GetPackageInfo", status));
    }
    if count as usize > length as usize / size_of::<PACKAGE_INFO>()
        || length as usize > storage.len() * size_of::<u64>()
    {
        return Err(invalid_response());
    }
    let words =
        unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u16>(), length as usize / 2) };
    let records = unsafe {
        std::slice::from_raw_parts(storage.as_ptr().cast::<PACKAGE_INFO>(), count as usize)
    };
    records
        .iter()
        .filter(|record| record.flags & (PACKAGE_PROPERTY_RESOURCE | PACKAGE_PROPERTY_BUNDLE) == 0)
        .map(|record| {
            Ok(Package {
                full_name: read_wide(words, record.packageFullName)?,
                path: read_wide(words, record.path)?,
            })
        })
        .collect()
}

fn resolve_graph_context(
    full_name: &str,
    executable_path: &str,
    graph: Vec<Package>,
) -> Result<Option<WindowsPackageContext>, ServiceError> {
    if graph.len() > 129 {
        return Err(invalid_response());
    }
    let Some(root) = graph
        .iter()
        .find(|pkg| pkg.full_name.eq_ignore_ascii_case(full_name))
        .map(|pkg| &pkg.path)
    else {
        return Ok(None);
    };
    validate_local_platform_path(root)?;
    // Family registrations can contain more than one installed release. Tie
    // the launch plan to the package containing this exact catalog executable.
    let executable_key = path_key(executable_path);
    let root_key = path_key(root);
    if !executable_key
        .strip_prefix(&root_key)
        .is_some_and(|suffix| suffix.starts_with('\\'))
    {
        return Ok(None);
    }
    let mut seen = HashSet::new();
    let mut search_paths = Vec::new();
    for pkg in graph {
        validate_local_platform_path(&pkg.path)?;
        if seen.insert(path_key(&pkg.path)) {
            search_paths.push(pkg.path);
        }
    }
    Ok(Some(WindowsPackageContext {
        package_full_name: full_name.into(),
        search_paths,
    }))
}

pub fn read_package_context(
    family_name: &str,
    executable_path: &str,
) -> Result<Option<WindowsPackageContext>, ServiceError> {
    if !is_package_family_name(family_name) {
        return Ok(None);
    }
    validate_local_platform_path(executable_path)?;
    // The same active user that enumerated the catalog invokes these APIs.
    // Neither API activates a package or starts an executable.
    for full_name in find_package_full_names(family_name)? {
        let graph = read_registered_graph(&full_name)?;
        if let Some(context) = resolve_graph_context(&full_name, executable_path, graph)? {
            return Ok(Some(context));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_matches_exact_package_root_and_preserves_registered_order() {
        let graph = || {
            [
                ("Fixture_1", r"C:\WindowsApps\Fixture_1"),
                ("Framework_2", r"C:\WindowsApps\Framework_2"),
                ("Framework_2", r"c:\WINDOWSAPPS\FRAMEWORK_2"),
                ("Another_1", r"D:\Apps\Another_1"),
            ]
            .into_iter()
            .map(|(full_name, path)| Package {
                full_name: full_name.into(),
                path: path.into(),
            })
            .collect()
        };
        assert_eq!(
            resolve_graph_context(
                "Fixture_1",
                r"c:\windowsapps\fixture_1\Inner\app.exe",
                graph()
            )
            .unwrap()
            .unwrap()
            .search_paths,
            [
                r"C:\WindowsApps\Fixture_1",
                r"C:\WindowsApps\Framework_2",
                r"D:\Apps\Another_1",
            ]
        );
        assert!(
            resolve_graph_context("Fixture_1", r"C:\WindowsApps\Fixture_10\app.exe", graph())
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn windows_package_query_syntax_is_not_a_wildcard() {
        assert!(is_package_family_name(
            "Microsoft.WindowsNotepad_8wekyb3d8bbwe"
        ));
        assert!(!is_package_family_name("Microsoft.Windows*"));
        assert!(!is_package_family_name(
            "Microsoft.WindowsNotepad_8wekyb3d8bbwe\\more"
        ));
    }
}
