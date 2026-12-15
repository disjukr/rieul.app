use std::collections::HashMap;

use rieul_daemon_core::generated::{
    ipc::{UserWindowsRegistryReq, UserWindowsRegistryRes},
    rpc::{
        MutateWindowsRegistryKeyReq, QueryWindowsRegistryKeyReq, ReadWindowsRegistryValuesReq,
        ReadWindowsRegistryValuesRes, WindowsRegistryEntry, WindowsRegistryError,
        WindowsRegistryHive, WindowsRegistryNamedValue, WindowsRegistryQuery,
        WindowsRegistryReadItem, WindowsRegistryReadResult, WindowsRegistrySubkey,
        WindowsRegistryValue, WindowsRegistryValueRef, WindowsRegistryView,
        WriteWindowsRegistryValueReq,
    },
};
use rieul_daemon_core::windows_registry::{
    validate_batch, validate_ref, validate_write, MAX_REQUEST_BYTES, MAX_TOTAL_VALUE_BYTES,
    MAX_VALUE_BYTES,
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{
            ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND,
            ERROR_SUCCESS, WIN32_ERROR,
        },
        System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CLASSES_ROOT,
            HKEY_CURRENT_CONFIG, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS,
            KEY_QUERY_VALUE, KEY_SET_VALUE, KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_SAM_FLAGS,
            REG_VALUE_TYPE,
        },
    },
};

struct KeyHandle(HKEY);

impl Drop for KeyHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn root_and_view(target: &WindowsRegistryValueRef) -> (HKEY, REG_SAM_FLAGS) {
    let root = match target.hive {
        WindowsRegistryHive::ClassesRoot => HKEY_CLASSES_ROOT,
        WindowsRegistryHive::CurrentUser => HKEY_CURRENT_USER,
        WindowsRegistryHive::LocalMachine => HKEY_LOCAL_MACHINE,
        WindowsRegistryHive::Users => HKEY_USERS,
        WindowsRegistryHive::CurrentConfig => HKEY_CURRENT_CONFIG,
    };
    let view = match target.view {
        WindowsRegistryView::View32 => KEY_WOW64_32KEY,
        WindowsRegistryView::View64 => KEY_WOW64_64KEY,
    };
    (root, view)
}

fn native_error(status: WIN32_ERROR, missing_value: bool) -> WindowsRegistryError {
    match status {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND if missing_value => {
            WindowsRegistryError::MissingValue {
                message: "Windows registry value does not exist.".into(),
            }
        }
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => WindowsRegistryError::MissingKey {
            message: "Windows registry key does not exist.".into(),
        },
        ERROR_ACCESS_DENIED => WindowsRegistryError::AccessDenied {
            message: "Access to this Windows registry value was denied.".into(),
        },
        ERROR_MORE_DATA => WindowsRegistryError::LimitExceeded {
            message: "Windows registry request or value exceeds its size limit.".into(),
        },
        _ => WindowsRegistryError::Failed {
            message: "The Windows registry operation failed.".into(),
        },
    }
}

fn open_key(
    root: HKEY,
    path: &str,
    access: REG_SAM_FLAGS,
) -> Result<KeyHandle, WindowsRegistryError> {
    let name = wide(path);
    let mut key = HKEY::default();
    let status = unsafe { RegOpenKeyExW(root, PCWSTR(name.as_ptr()), None, access, &mut key) };
    if status == ERROR_SUCCESS {
        Ok(KeyHandle(key))
    } else {
        Err(native_error(status, false))
    }
}

fn read_value(
    key: &KeyHandle,
    name: &str,
    buffer: &mut [u8],
) -> Result<WindowsRegistryValue, WindowsRegistryError> {
    let name = wide(name);
    let mut size = buffer.len() as u32;
    let mut kind = REG_VALUE_TYPE::default();
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            PCWSTR(name.as_ptr()),
            None,
            Some(&mut kind),
            Some(buffer.as_mut_ptr()),
            Some(&mut size),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(native_error(status, true));
    }
    let bytes = buffer
        .get(..size as usize)
        .ok_or(WindowsRegistryError::LimitExceeded {
            message: "Windows registry request or value exceeds its size limit.".into(),
        })?;
    Ok(WindowsRegistryValue {
        r#type: kind.0.into(),
        bytes: bytes.to_vec(),
    })
}

fn read_batch(
    request: ReadWindowsRegistryValuesReq,
) -> Result<ReadWindowsRegistryValuesRes, WindowsRegistryError> {
    validate_batch(request.targets.len())?;
    let mut items = Vec::with_capacity(request.targets.len());
    let mut keys = HashMap::new();
    let mut buffer = vec![0u8; MAX_VALUE_BYTES];
    let mut remaining = MAX_TOTAL_VALUE_BYTES;
    for (index, target) in request.targets.iter().enumerate() {
        let result = (|| {
            validate_ref(target)?;
            let (root, view) = root_and_view(target);
            let opened = keys
                .entry((root.0 as usize, view.0, target.key.as_str()))
                .or_insert_with(|| open_key(root, &target.key, KEY_QUERY_VALUE | view));
            let key = opened.as_ref().map_err(Clone::clone)?;
            let max_bytes = remaining.min(buffer.len());
            let value = read_value(key, &target.name, &mut buffer[..max_bytes])?;
            remaining -= value.bytes.len();
            Ok(value)
        })();
        items.push(WindowsRegistryReadItem {
            index: index as u64,
            result: match result {
                Ok(value) => WindowsRegistryReadResult::Found { value },
                Err(error) => WindowsRegistryReadResult::Failed { error },
            },
        });
    }
    Ok(ReadWindowsRegistryValuesRes { items })
}

fn write_value(request: WriteWindowsRegistryValueReq) -> Result<(), WindowsRegistryError> {
    validate_write(&request)?;
    let (root, view) = root_and_view(&request.target);
    let key = open_key(root, &request.target.key, KEY_SET_VALUE | view)?;
    let name = wide(&request.target.name);
    let status = unsafe {
        RegSetValueExW(
            key.0,
            PCWSTR(name.as_ptr()),
            None,
            REG_VALUE_TYPE(request.value.r#type as u32),
            Some(&request.value.bytes),
        )
    };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(native_error(status, false))
    }
}

fn mutate_key(
    request: MutateWindowsRegistryKeyReq,
) -> Result<rieul_daemon_core::generated::rpc::WindowsRegistryMutationResult, WindowsRegistryError>
{
    use rieul_daemon_core::generated::rpc::{
        WindowsRegistryMutation as Mutation, WindowsRegistryMutationResult as Outcome,
    };
    use windows::Win32::System::Registry::{
        RegCreateKeyExW, RegDeleteKeyExW, RegDeleteValueW, REG_CREATED_NEW_KEY,
        REG_OPTION_NON_VOLATILE,
    };
    rieul_daemon_core::windows_registry::validate_mutation(&request)?;
    let target = WindowsRegistryValueRef {
        hive: request.hive,
        view: request.view,
        key: request.key,
        name: String::new(),
    };
    let (root, view) = root_and_view(&target);
    let path = wide(&target.key);
    match request.mutation {
        Mutation::CreateKey {} => {
            let mut key = HKEY::default();
            let mut disposition = Default::default();
            let status = unsafe {
                RegCreateKeyExW(
                    root,
                    PCWSTR(path.as_ptr()),
                    None,
                    PCWSTR::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_QUERY_VALUE | view,
                    None,
                    &mut key,
                    Some(&mut disposition),
                )
            };
            if status != ERROR_SUCCESS {
                return Err(native_error(status, false));
            }
            drop(KeyHandle(key));
            Ok(if disposition == REG_CREATED_NEW_KEY {
                Outcome::Created {}
            } else {
                Outcome::Opened {}
            })
        }
        Mutation::DeleteKey {} => {
            // Let Windows enforce leaf-only deletion atomically. Disambiguate access denied only on failure.
            let status = unsafe { RegDeleteKeyExW(root, PCWSTR(path.as_ptr()), view.0, None) };
            if status == ERROR_SUCCESS {
                return Ok(Outcome::Deleted {});
            }
            if status == ERROR_ACCESS_DENIED
                && matches!(
                    query_key(QueryWindowsRegistryKeyReq {
                        hive: target.hive,
                        key: target.key,
                        view: target.view,
                        query: WindowsRegistryQuery::Info {},
                        count: None,
                    }),
                    Ok(WindowsRegistryEntry::Info {
                        subkey_count: 1..,
                        ..
                    })
                )
            {
                return Ok(Outcome::HasSubkeys {});
            }
            Err(native_error(status, false))
        }
        Mutation::DeleteValue { name } => {
            let key = open_key(root, &target.key, KEY_SET_VALUE | view)?;
            let name = wide(&name);
            let status = unsafe { RegDeleteValueW(key.0, PCWSTR(name.as_ptr())) };
            if status != ERROR_SUCCESS {
                return Err(native_error(status, true));
            }
            Ok(Outcome::Deleted {})
        }
    }
}

fn query_key(
    request: QueryWindowsRegistryKeyReq,
) -> Result<WindowsRegistryEntry, WindowsRegistryError> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{ERROR_NO_MORE_ITEMS, FILETIME};
    use windows::Win32::System::Registry::{
        RegEnumKeyExW, RegEnumValueW, RegQueryInfoKeyW, KEY_ENUMERATE_SUB_KEYS,
    };
    use WindowsRegistryEntry as Entry;
    use WindowsRegistryQuery as Query;

    rieul_daemon_core::windows_registry::validate_query(&request)?;
    let (root, view) = root_and_view(&WindowsRegistryValueRef {
        hive: request.hive,
        key: String::new(),
        name: String::new(),
        view: request.view,
    });
    let access = match request.query {
        Query::Subkey { .. } => KEY_ENUMERATE_SUB_KEYS,
        _ => KEY_QUERY_VALUE,
    };
    let key = open_key(root, &request.key, access | view)?;
    // One key handle and one set of scratch buffers per request. Avoid
    // allocating a fresh 64 KiB data buffer for every short font name.
    let mut class = if matches!(request.query, Query::Value { .. }) {
        Vec::new()
    } else {
        vec![0u16; 16384]
    };
    let mut name = if matches!(request.query, Query::Info {}) {
        Vec::new()
    } else {
        vec![0u16; 16384]
    };
    let mut bytes = if matches!(request.query, Query::Value { .. }) {
        vec![0u8; MAX_VALUE_BYTES]
    } else {
        Vec::new()
    };
    let string = |data: &[u16], len: u32| {
        String::from_utf16(&data[..len as usize]).map_err(|_| WindowsRegistryError::Failed {
            message: "Invalid UTF-16 in registry entry.".into(),
        })
    };
    let mut read = |offset: u32| -> Result<Entry, WindowsRegistryError> {
        let mut time = FILETIME::default();
        let mut class_len = class.len() as u32;
        let mut name_len = name.len() as u32;
        match request.query {
            Query::Info {} => {
                let mut children = 0;
                let mut longest_child = 0;
                let mut longest_class = 0;
                let mut values = 0;
                let mut longest_name = 0;
                let mut longest_data = 0;
                let status = unsafe {
                    RegQueryInfoKeyW(
                        key.0,
                        Some(PWSTR(class.as_mut_ptr())),
                        Some(&mut class_len),
                        None,
                        Some(&mut children),
                        Some(&mut longest_child),
                        Some(&mut longest_class),
                        Some(&mut values),
                        Some(&mut longest_name),
                        Some(&mut longest_data),
                        None,
                        Some(&mut time),
                    )
                };
                if status != ERROR_SUCCESS {
                    return Err(native_error(status, false));
                }
                Ok(Entry::Info {
                    class_name: string(&class, class_len)?,
                    subkey_count: children.into(),
                    max_subkey_name_length: longest_child.into(),
                    max_subkey_class_length: longest_class.into(),
                    value_count: values.into(),
                    max_value_name_length: longest_name.into(),
                    max_value_data_length: longest_data.into(),
                    time_low: time.dwLowDateTime.into(),
                    time_high: time.dwHighDateTime.into(),
                })
            }
            Query::Subkey { index } => {
                let status = unsafe {
                    RegEnumKeyExW(
                        key.0,
                        index as u32 + offset,
                        Some(PWSTR(name.as_mut_ptr())),
                        &mut name_len,
                        None,
                        Some(PWSTR(class.as_mut_ptr())),
                        Some(&mut class_len),
                        Some(&mut time),
                    )
                };
                if status == ERROR_NO_MORE_ITEMS {
                    return Ok(Entry::End {});
                }
                if status != ERROR_SUCCESS {
                    return Err(native_error(status, false));
                }
                Ok(Entry::Subkey {
                    name: string(&name, name_len)?,
                    class_name: string(&class, class_len)?,
                    time_low: time.dwLowDateTime.into(),
                    time_high: time.dwHighDateTime.into(),
                })
            }
            Query::Value { index } => {
                let mut size = bytes.len() as u32;
                let mut kind = 0;
                let status = unsafe {
                    RegEnumValueW(
                        key.0,
                        index as u32 + offset,
                        Some(PWSTR(name.as_mut_ptr())),
                        &mut name_len,
                        None,
                        Some(&mut kind),
                        Some(bytes.as_mut_ptr()),
                        Some(&mut size),
                    )
                };
                if status == ERROR_NO_MORE_ITEMS {
                    return Ok(Entry::End {});
                }
                if status != ERROR_SUCCESS {
                    return Err(native_error(status, false));
                }
                Ok(Entry::Value {
                    name: string(&name, name_len)?,
                    value: WindowsRegistryValue {
                        r#type: kind.into(),
                        bytes: bytes[..size as usize].to_vec(),
                    },
                })
            }
        }
    };
    let Some(count) = request.count else {
        return read(0);
    };
    let mut subkeys = Vec::new();
    let mut values = Vec::new();
    let mut remaining = MAX_TOTAL_VALUE_BYTES;
    for offset in 0..count as u32 {
        // Return a valid prefix before an oversized/failed entry. The next
        // request starts at that entry and receives its own error.
        let entry = match read(offset) {
            Ok(Entry::End {}) => break,
            Err(_) if offset != 0 => break,
            result => result?,
        };
        // Count UTF-8 names, data and conservative CBOR framing overhead.
        match entry {
            Entry::Value { name, value } => {
                let cost = name.len() + value.bytes.len() + 64;
                if cost > remaining {
                    break;
                }
                remaining -= cost;
                values.push(WindowsRegistryNamedValue { name, value });
            }
            Entry::Subkey {
                name,
                class_name,
                time_low,
                time_high,
            } => {
                let cost = name.len() + class_name.len() + 64;
                if cost > remaining {
                    break;
                }
                remaining -= cost;
                subkeys.push(WindowsRegistrySubkey {
                    name,
                    class_name,
                    time_low,
                    time_high,
                });
            }
            _ => unreachable!("validated enumeration query"),
        }
    }
    if !values.is_empty() {
        Ok(Entry::Values { items: values })
    } else if !subkeys.is_empty() {
        Ok(Entry::Subkeys { items: subkeys })
    } else {
        Ok(Entry::End {})
    }
}

fn respond(
    request: UserWindowsRegistryReq,
) -> Result<UserWindowsRegistryRes, WindowsRegistryError> {
    match request {
        UserWindowsRegistryReq::QueryKey { request } => {
            if request.len() > MAX_REQUEST_BYTES {
                return Err(WindowsRegistryError::LimitExceeded {
                    message: "Registry query exceeds its size limit.".into(),
                });
            }
            let query = QueryWindowsRegistryKeyReq::decode(&request).map_err(|_| {
                WindowsRegistryError::Invalid {
                    message: "Invalid Windows registry query.".into(),
                }
            })?;
            Ok(UserWindowsRegistryRes::KeyEntry {
                result: query_key(query)?.encode(),
            })
        }
        UserWindowsRegistryReq::MutateKey { request } => {
            if request.len() > MAX_REQUEST_BYTES {
                return Err(WindowsRegistryError::LimitExceeded {
                    message: "Registry query exceeds its size limit.".into(),
                });
            }
            let query = MutateWindowsRegistryKeyReq::decode(&request).map_err(|_| {
                WindowsRegistryError::Invalid {
                    message: "Invalid Windows registry mutation.".into(),
                }
            })?;
            Ok(UserWindowsRegistryRes::MutationResult {
                result: mutate_key(query)?.encode(),
            })
        }
        UserWindowsRegistryReq::ReadValues { request } => {
            if request.len() > MAX_REQUEST_BYTES {
                return Err(WindowsRegistryError::LimitExceeded {
                    message: "Windows registry request or value exceeds its size limit.".into(),
                });
            }
            let request = ReadWindowsRegistryValuesReq::decode(&request).map_err(|_| {
                WindowsRegistryError::Invalid {
                    message: "Invalid Windows registry request.".into(),
                }
            })?;
            let result = read_batch(request)?.encode();
            Ok(UserWindowsRegistryRes::ReadValues { result })
        }
        UserWindowsRegistryReq::WriteValue { request } => {
            if request.len() > MAX_REQUEST_BYTES {
                return Err(WindowsRegistryError::LimitExceeded {
                    message: "Windows registry request or value exceeds its size limit.".into(),
                });
            }
            let request = WriteWindowsRegistryValueReq::decode(&request).map_err(|_| {
                WindowsRegistryError::Invalid {
                    message: "Invalid Windows registry request.".into(),
                }
            })?;
            write_value(request)?;
            Ok(UserWindowsRegistryRes::Written {})
        }
    }
}

pub(crate) async fn operate_as_active_user(
    request: UserWindowsRegistryReq,
) -> UserWindowsRegistryRes {
    let result = tokio::task::spawn_blocking(move || {
        if !crate::terminal_ipc::active_user() {
            return Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            });
        }
        let result = respond(request);
        // Suppress data from a previous active user, but report completed writes accurately.
        if matches!(&result, Ok(UserWindowsRegistryRes::ReadValues { .. }))
            && !crate::terminal_ipc::active_user()
        {
            return Err(WindowsRegistryError::Unavailable {
                message: "No active Windows registry user is available.".into(),
            });
        }
        result
    })
    .await
    .unwrap_or(Err(WindowsRegistryError::Failed {
        message: "The Windows registry operation failed.".into(),
    }));
    result.unwrap_or_else(|error| UserWindowsRegistryRes::Failed {
        error: error.encode(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows::Win32::System::Registry::{
        RegCreateKeyExW, RegDeleteTreeW, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
    };

    static NEXT_TEST_KEY: AtomicUsize = AtomicUsize::new(0);

    struct TestKey(String);

    impl TestKey {
        fn new() -> Self {
            assert!(
                !crate::terminal_ipc::running_as_local_system().unwrap(),
                "require a real test user rather than changing the system registry"
            );
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = format!(
                r"Software\RieulRegistryRpcTest-{}-{unique}-{}",
                std::process::id(),
                NEXT_TEST_KEY.fetch_add(1, Ordering::Relaxed)
            );
            let wide_path = wide(&path);
            let mut key = HKEY::default();
            let status = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(wide_path.as_ptr()),
                    None,
                    PCWSTR::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE | KEY_WOW64_64KEY,
                    None,
                    &mut key,
                    None,
                )
            };
            assert_eq!(status, ERROR_SUCCESS);
            drop(KeyHandle(key));
            Self(path)
        }

        fn target(&self, name: &str) -> WindowsRegistryValueRef {
            WindowsRegistryValueRef {
                hive: WindowsRegistryHive::CurrentUser,
                key: self.0.clone(),
                name: name.into(),
                view: WindowsRegistryView::View64,
            }
        }
    }

    impl Drop for TestKey {
        fn drop(&mut self) {
            let wide_path = wide(&self.0);
            let _ = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(wide_path.as_ptr())) };
        }
    }

    #[test]
    fn registry_mutations_are_leaf_only_and_preserve_disposition() {
        use rieul_daemon_core::generated::rpc::{
            WindowsRegistryMutation as Op, WindowsRegistryMutationResult as Outcome,
        };
        let parent = TestKey::new();
        let child = format!(r"{}\테스트", parent.0);
        let apply = |path: &str, mutation| {
            let reply = respond(UserWindowsRegistryReq::MutateKey {
                request: MutateWindowsRegistryKeyReq {
                    hive: WindowsRegistryHive::CurrentUser,
                    key: path.into(),
                    view: WindowsRegistryView::View64,
                    mutation,
                }
                .encode(),
            })?;
            let UserWindowsRegistryRes::MutationResult { result } = reply else {
                panic!("expected mutation result")
            };
            Ok::<_, WindowsRegistryError>(Outcome::decode(&result).unwrap())
        };
        assert!(matches!(
            apply("", Op::DeleteKey {}),
            Err(WindowsRegistryError::Invalid { .. })
        ));
        assert!(matches!(
            apply(&child, Op::CreateKey {}),
            Ok(Outcome::Created {})
        ));
        assert!(matches!(
            apply(&child, Op::CreateKey {}),
            Ok(Outcome::Opened {})
        ));
        assert!(matches!(
            apply(&parent.0, Op::DeleteKey {}),
            Ok(Outcome::HasSubkeys {})
        ));
        for name in ["", "테스트"] {
            write_value(WriteWindowsRegistryValueReq {
                target: parent.target(name),
                value: WindowsRegistryValue {
                    r#type: 3,
                    bytes: vec![1],
                },
            })
            .unwrap();
            assert!(matches!(
                apply(&parent.0, Op::DeleteValue { name: name.into() }),
                Ok(Outcome::Deleted {})
            ));
            assert!(matches!(
                apply(&parent.0, Op::DeleteValue { name: name.into() }),
                Err(WindowsRegistryError::MissingValue { .. })
            ));
        }
        assert!(matches!(
            apply(&child, Op::DeleteKey {}),
            Ok(Outcome::Deleted {})
        ));
        assert!(matches!(
            apply(&child, Op::DeleteKey {}),
            Err(WindowsRegistryError::MissingKey { .. })
        ));
    }

    #[test]
    fn query_metadata_and_enumerate_private_fixture() {
        let root = TestKey::new();
        let request = |query, count| {
            respond(UserWindowsRegistryReq::QueryKey {
                request: QueryWindowsRegistryKeyReq {
                    hive: WindowsRegistryHive::CurrentUser,
                    key: root.0.clone(),
                    view: WindowsRegistryView::View64,
                    query,
                    count,
                }
                .encode(),
            })
            .map(|reply| {
                let UserWindowsRegistryRes::KeyEntry { result } = reply else {
                    panic!("missing registry reply")
                };
                WindowsRegistryEntry::decode(&result).unwrap()
            })
        };
        use WindowsRegistryEntry as Entry;
        use WindowsRegistryQuery as Query;
        let query = |item| request(item, None);
        assert!(matches!(
            query(Query::Subkey { index: 0 }),
            Ok(Entry::End {})
        ));
        let name = "한글😀";
        let value = WindowsRegistryValue {
            r#type: 3,
            bytes: vec![0, 255, 7],
        };
        write_value(WriteWindowsRegistryValueReq {
            target: root.target(name),
            value: value.clone(),
        })
        .unwrap();
        let mut child = HKEY::default();
        let path = wide(&format!("{}\\{}", root.0, name));
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(path.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE | KEY_WOW64_64KEY,
                None,
                &mut child,
                None,
            )
        };
        assert_eq!(status, ERROR_SUCCESS);
        drop(KeyHandle(child));
        assert!(matches!(
            query(Query::Info {}),
            Ok(Entry::Info {
                subkey_count: 1,
                value_count: 1,
                max_subkey_name_length: 4,
                max_value_name_length: 4,
                max_value_data_length: 3,
                time_high: 1..,
                ..
            })
        ));
        assert!(matches!(query(Query::Subkey{index:0}),Ok(Entry::Subkey{name:n,..}) if n==name));
        assert!(
            matches!(query(Query::Value{index:0}),Ok(Entry::Value{name:n,value:v}) if n==name && v==value)
        );
        assert!(matches!(
            query(Query::Value { index: 1 }),
            Ok(Entry::End {})
        ));
        assert!(matches!(
            query(Query::Value { index: 1 << 32 }),
            Err(WindowsRegistryError::Invalid { .. })
        ));
        assert!(matches!(
            request(Query::Subkey { index: 0 }, Some(64)),
            Ok(Entry::Subkeys { items }) if items.len() == 1 && items[0].name == name && items[0].time_high > 0
        ));
        assert!(matches!(
            request(Query::Value { index: 1 }, Some(64)),
            Ok(Entry::End {})
        ));
        for (kind, count) in [
            (Query::Info {}, 1),
            (Query::Value { index: 0 }, 0),
            (Query::Subkey { index: 0 }, 65),
            (
                Query::Value {
                    index: u32::MAX as u64,
                },
                2,
            ),
        ] {
            assert!(matches!(
                request(kind, Some(count)),
                Err(WindowsRegistryError::Invalid { .. })
            ));
        }
        // Exercise the byte bound and verify continuation against individual
        // queries without assuming Windows returns a particular name order.
        for i in 0..18 {
            write_value(WriteWindowsRegistryValueReq {
                target: root.target(&format!("page-{i}")),
                value: WindowsRegistryValue {
                    r#type: 3,
                    bytes: vec![i; MAX_VALUE_BYTES],
                },
            })
            .unwrap();
        }
        let mut index = 0;
        let mut pages = 0;
        loop {
            let result = request(Query::Value { index }, Some(64)).unwrap();
            assert!(result.encode().len() <= MAX_TOTAL_VALUE_BYTES);
            let Entry::Values { items } = result else {
                assert!(matches!(result, Entry::End {}));
                break;
            };
            assert!(!items.is_empty());
            pages += 1;
            for item in items {
                assert!(matches!(
                    query(Query::Value { index }),
                    Ok(Entry::Value { name, value }) if name==item.name && value==item.value
                ));
                index += 1;
            }
        }
        assert_eq!(index, 19);
        assert!(pages > 1);
    }

    #[test]
    fn native_registry_batch_keeps_types_order_and_missing_statuses() {
        let fixture = TestKey::new();
        let target = fixture.target("설정");
        let default_target = fixture.target("");
        let value = WindowsRegistryValue {
            r#type: 4,
            bytes: 0xdeadbeefu32.to_le_bytes().to_vec(),
        };
        let default_value = WindowsRegistryValue {
            r#type: 1,
            bytes: wide("한글")
                .into_iter()
                .flat_map(u16::to_le_bytes)
                .collect(),
        };
        assert!(matches!(
            respond(UserWindowsRegistryReq::WriteValue {
                request: WriteWindowsRegistryValueReq {
                    target: target.clone(),
                    value: value.clone()
                }
                .encode()
            })
            .unwrap(),
            UserWindowsRegistryRes::Written {}
        ));
        write_value(WriteWindowsRegistryValueReq {
            target: default_target.clone(),
            value: default_value.clone(),
        })
        .unwrap();
        let mut missing_subkey = target.clone();
        missing_subkey.key.push_str(r"\Absent");
        assert!(matches!(
            write_value(WriteWindowsRegistryValueReq {
                target: missing_subkey.clone(),
                value: value.clone(),
            }),
            Err(WindowsRegistryError::MissingKey { .. })
        ));
        let missing_value = fixture.target("not-there");
        let mut invalid = target.clone();
        invalid.key.push('\0');
        let request = ReadWindowsRegistryValuesReq {
            targets: vec![
                target.clone(),
                missing_value,
                missing_subkey,
                default_target,
                invalid,
                target,
            ],
        };
        let reply = respond(UserWindowsRegistryReq::ReadValues {
            request: request.encode(),
        })
        .unwrap();
        let UserWindowsRegistryRes::ReadValues { result } = reply else {
            panic!("unexpected reply");
        };
        let items = ReadWindowsRegistryValuesRes::decode(&result).unwrap().items;
        assert_eq!(
            items.iter().map(|item| item.index).collect::<Vec<_>>(),
            [0, 1, 2, 3, 4, 5]
        );
        assert!(
            matches!(&items[0].result, WindowsRegistryReadResult::Found { value: found } if found == &value)
        );
        assert!(matches!(
            &items[1].result,
            WindowsRegistryReadResult::Failed {
                error: WindowsRegistryError::MissingValue { .. }
            }
        ));
        assert!(matches!(
            &items[2].result,
            WindowsRegistryReadResult::Failed {
                error: WindowsRegistryError::MissingKey { .. }
            }
        ));
        assert!(
            matches!(&items[3].result, WindowsRegistryReadResult::Found { value: found } if found == &default_value)
        );
        assert!(matches!(
            &items[4].result,
            WindowsRegistryReadResult::Failed {
                error: WindowsRegistryError::Invalid { .. }
            }
        ));
        assert_eq!(items[0].result, items[5].result);
    }

    #[test]
    fn native_registry_bounds_value_batch_and_aggregate_size() {
        let fixture = TestKey::new();
        let target = fixture.target("large");
        let value = WindowsRegistryValue {
            r#type: 3,
            bytes: vec![7; MAX_VALUE_BYTES],
        };
        write_value(WriteWindowsRegistryValueReq {
            target: target.clone(),
            value: value.clone(),
        })
        .unwrap();
        let items = read_batch(ReadWindowsRegistryValuesReq {
            targets: vec![target.clone(); 17],
        })
        .unwrap()
        .items;
        for item in &items[..16] {
            match &item.result {
                WindowsRegistryReadResult::Found { value: found } => {
                    assert_eq!(found.r#type, value.r#type);
                    assert_eq!(found.bytes.len(), value.bytes.len());
                    assert!(found.bytes == value.bytes);
                }
                WindowsRegistryReadResult::Failed { error } => {
                    panic!("item {}: {:?}", item.index, error);
                }
            }
        }
        assert!(matches!(
            items[16].result,
            WindowsRegistryReadResult::Failed {
                error: WindowsRegistryError::LimitExceeded { .. }
            }
        ));
        assert!(matches!(
            read_batch(ReadWindowsRegistryValuesReq {
                targets: vec![target.clone(); 65]
            }),
            Err(WindowsRegistryError::LimitExceeded { .. })
        ));
        let mut oversized = value;
        oversized.bytes.push(0);
        assert!(matches!(
            write_value(WriteWindowsRegistryValueReq {
                target,
                value: oversized
            }),
            Err(WindowsRegistryError::LimitExceeded { .. })
        ));
    }
}
