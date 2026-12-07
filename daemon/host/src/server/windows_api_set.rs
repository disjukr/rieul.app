use anyhow::{anyhow, ensure, Context, Result};

const PE_SECTION_SIZE: usize = 40;
const NAMESPACE_HEADER_SIZE: usize = 28;
const ENTRY_SIZE: usize = 24;
const HASH_ENTRY_SIZE: usize = 8;
const VALUE_SIZE: usize = 20;
const MAX_PE_SIZE: usize = 4 * 1024 * 1024;
const MAX_SCHEMA_SIZE: usize = 1024 * 1024;

fn slice(bytes: &[u8], offset: usize, len: usize) -> Result<&[u8]> {
    let end = offset.checked_add(len).context("offset overflow")?;
    bytes.get(offset..end).context("range outside data")
}

fn u16_at(bytes: &[u8], offset: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(slice(bytes, offset, 2)?.try_into()?))
}

fn u32_at(bytes: &[u8], offset: usize) -> Result<usize> {
    Ok(u32::from_le_bytes(slice(bytes, offset, 4)?.try_into()?) as usize)
}

fn table(bytes: &[u8], offset: usize, count: usize, record_size: usize) -> Result<&[u8]> {
    ensure!(
        count == 0 || offset >= NAMESPACE_HEADER_SIZE,
        "table overlaps namespace header"
    );
    let size = count
        .checked_mul(record_size)
        .context("table size overflow")?;
    slice(bytes, offset, size)
}

fn check_string(namespace: &[u8], field: &[u8], offset: usize) -> Result<()> {
    let start = u32_at(field, offset)?;
    let len = u32_at(field, offset + 4)?;
    ensure!(len % 2 == 0, "odd API Set UTF-16 byte length");
    ensure!(
        len == 0 || start >= NAMESPACE_HEADER_SIZE,
        "string overlaps namespace header"
    );
    slice(namespace, start, len)?;
    Ok(())
}

fn namespace(section: &[u8]) -> Result<&[u8]> {
    ensure!(
        u32_at(section, 0)? == 6,
        "unsupported API Set schema version"
    );
    let size = u32_at(section, 4)?;
    ensure!(
        (NAMESPACE_HEADER_SIZE..=MAX_SCHEMA_SIZE).contains(&size),
        "invalid API Set namespace size"
    );
    let schema = slice(section, 0, size)?;
    let count = u32_at(schema, 12)?;
    let entries = table(schema, u32_at(schema, 16)?, count, ENTRY_SIZE)?;
    let hashes = table(schema, u32_at(schema, 20)?, count, HASH_ENTRY_SIZE)?;
    for hash in hashes.chunks_exact(HASH_ENTRY_SIZE) {
        ensure!(u32_at(hash, 4)? < count, "API Set hash index out of range");
    }
    // Count only distinct value tables. Shared tables are valid; visiting
    // them repeatedly could make validation quadratic for malformed input.
    let mut checked_value_tables = std::collections::HashSet::new();
    let mut remaining_values = size / VALUE_SIZE;
    for entry in entries.chunks_exact(ENTRY_SIZE) {
        let name_len = u32_at(entry, 8)?;
        let hashed_len = u32_at(entry, 12)?;
        ensure!(
            name_len != 0 && hashed_len % 2 == 0 && hashed_len <= name_len,
            "invalid API Set entry name"
        );
        check_string(schema, entry, 4)?;
        let values_offset = u32_at(entry, 16)?;
        let values_count = u32_at(entry, 20)?;
        if values_count == 0 || !checked_value_tables.insert((values_offset, values_count)) {
            continue;
        }
        remaining_values = remaining_values
            .checked_sub(values_count)
            .context("too many API Set values for namespace size")?;
        let values = table(schema, values_offset, values_count, VALUE_SIZE)?;
        for value in values.chunks_exact(VALUE_SIZE) {
            // A zero-length importer is the default host. Empty host names
            // may represent contracts that do not resolve on this build.
            check_string(schema, value, 4)?;
            check_string(schema, value, 12)?;
        }
    }
    Ok(schema)
}

fn api_set_section(pe: &[u8]) -> Result<&[u8]> {
    ensure!(pe.len() <= MAX_PE_SIZE, "API Set PE exceeds size limit");
    ensure!(slice(pe, 0, 2)? == b"MZ", "missing DOS header");
    let nt = u32_at(pe, 0x3c)?;
    let headers = slice(pe, nt, 24)?;
    ensure!(&headers[..4] == b"PE\0\0", "missing PE header");
    let section_count = usize::from(u16_at(headers, 6)?);
    let optional_header_size = usize::from(u16_at(headers, 20)?);
    let optional_header = slice(pe, nt + headers.len(), optional_header_size)?;
    ensure!(
        matches!(u16_at(optional_header, 0)?, 0x10b | 0x20b),
        "invalid PE optional header"
    );
    let section_headers = nt + headers.len() + optional_header_size;
    let section_table = slice(pe, section_headers, section_count * PE_SECTION_SIZE)?;
    let mut result = None;
    for section in section_table.chunks_exact(PE_SECTION_SIZE) {
        if &section[..8] != b".apiset\0" {
            continue;
        }
        ensure!(result.is_none(), "duplicate .apiset section");
        let offset = u32_at(section, 20)?;
        ensure!(
            offset >= section_headers + section_table.len(),
            ".apiset data overlaps PE headers"
        );
        let data = slice(pe, offset, u32_at(section, 16)?)?;
        result = Some(namespace(data)?);
    }
    result.ok_or_else(|| anyhow!("missing .apiset section"))
}

#[cfg(windows)]
fn read_host_schema() -> Result<Vec<u8>> {
    use std::ffi::OsString;
    use std::fs::File;
    use std::io::Read;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    // Take the system directory from Windows, not caller or service environment
    // variables. Open the fixed file as data; never load it as a module.
    let mut path = [0u16; 32_768];
    let len = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) } as usize;
    ensure!(
        len > 0 && len < path.len(),
        "cannot resolve Windows system directory"
    );
    let path = PathBuf::from(OsString::from_wide(&path[..len])).join("apisetschema.dll");
    let file = File::open(path).context("open system apisetschema.dll")?;
    let mut pe = Vec::new();
    file.take(MAX_PE_SIZE as u64 + 1)
        .read_to_end(&mut pe)
        .context("read system apisetschema.dll")?;
    api_set_section(&pe).map(<[u8]>::to_vec)
}

#[cfg(windows)]
impl super::HostRpcHandler {
    pub(super) fn get_windows_api_set_schema_rpc(
        &mut self,
        _: (),
    ) -> super::RpcHandlerFuture<'_, Result<super::UnaryRpcOutcome>> {
        use super::*;
        use rieul_daemon_core::generated::rpc::{
            GetWindowsApiSetSchemaRes, WindowsApiSetSchemaError,
        };

        Box::pin(async move {
            let outcome = match tokio::task::spawn_blocking(read_host_schema).await {
                Ok(Ok(schema)) => {
                    RpcResponse::GetWindowsApiSetSchema(GetWindowsApiSetSchemaRes { schema }).into()
                }
                failure => {
                    warn!(?failure, "unable to read Windows API Set schema");
                    let error = WindowsApiSetSchemaError::Unavailable {
                        message: "The daemon could not read the Windows API Set schema.".into(),
                    };
                    UnaryRpcOutcome::Message(ReqResMessage::ResponseUnaryError {
                        error: error.encode(),
                        error_kind: RpcErrorKind::Method,
                    })
                }
            };
            Ok(outcome)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::desktop_rpc::tests::Fixture;
    use super::super::*;
    use super::{api_set_section, MAX_PE_SIZE};
    #[cfg(windows)]
    use super::{namespace, u32_at, ENTRY_SIZE};

    const SECTION: usize = 0x200;

    fn write_int(bytes: &mut [u8], offset: usize, value: u32) {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn fixture_pe() -> Vec<u8> {
        let mut pe = vec![0; 2 * SECTION];
        pe[..2].copy_from_slice(b"MZ");
        write_int(&mut pe, 0x3c, 0x80);
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        pe[0x86] = 1;
        pe[0x94] = 0xf0;
        pe[0x98..0x9a].copy_from_slice(&0x20bu16.to_le_bytes());
        let section_header = 0x98 + 0xf0;
        pe[section_header..section_header + 8].copy_from_slice(b".apiset\0");
        write_int(&mut pe, section_header + 16, SECTION as u32);
        write_int(&mut pe, section_header + 20, SECTION as u32);
        let section = &mut pe[SECTION..];
        write_int(section, 0, 6);
        write_int(section, 4, 140);
        write_int(section, 12, 1);
        write_int(section, 16, 28);
        write_int(section, 20, 52);
        write_int(section, 32, 100);
        write_int(section, 36, 20);
        write_int(section, 40, 16);
        write_int(section, 44, 60);
        write_int(section, 48, 2);
        write_int(section, 72, 120);
        write_int(section, 76, 20);
        // A named importer entry with an empty host string is also valid.
        write_int(section, 84, 100);
        write_int(section, 88, 20);
        section[100..120].copy_from_slice(b"a\0p\0i\0-\0m\0s\0-\0w\0i\0n\0");
        section[120..140].copy_from_slice(b"e\0x\0a\0m\0p\0l\0e\0d\0l\0l\0");
        pe
    }

    #[test]
    fn extracts_only_declared_namespace_not_pe_headers_or_alignment_padding() {
        let pe = fixture_pe();
        assert_eq!(api_set_section(&pe).unwrap(), &pe[SECTION..SECTION + 140]);
    }

    #[test]
    fn rejects_bad_pe_and_namespace_ranges_and_versions() {
        let pe = fixture_pe();
        for cutoff in [0, 2, 60, 150, SECTION, SECTION + 28, pe.len() - 1] {
            assert!(api_set_section(&pe[..cutoff]).is_err(), "cutoff {cutoff}");
        }
        assert!(api_set_section(&vec![0; MAX_PE_SIZE + 1]).is_err());
        for (offset, value) in [
            (0x3c, u32::MAX),         // invalid NT header
            (0x80, 0),                // missing PE signature
            (0x98 + 0xf0, 0),         // missing .apiset
            (0x98 + 0xf0 + 20, 128),  // section overlaps headers
            (SECTION, 5),             // unknown schema version
            (SECTION + 4, 27),        // short namespace header
            (SECTION + 4, 513),       // namespace exceeds section
            (SECTION + 12, u32::MAX), // invalid entry count
            (SECTION + 16, u32::MAX), // entry table out of range
            (SECTION + 20, 0),        // hash table overlaps header
            (SECTION + 56, 1),        // unknown hash target
            (SECTION + 36, 19),       // odd UTF-16 byte length
            (SECTION + 40, 22),       // hashed length exceeds name
            (SECTION + 44, u32::MAX), // value table out of range
            (SECTION + 48, u32::MAX), // value count out of range
            (SECTION + 72, 140),      // target string out of range
        ] {
            let mut damaged = pe.clone();
            write_int(&mut damaged, offset, value);
            assert!(api_set_section(&damaged).is_err(), "offset {offset}");
        }
    }

    #[tokio::test]
    async fn api_set_rpc_requires_pairing_and_is_advertised_only_on_windows() {
        assert_eq!(
            build_rpc_handlers(None, None, None, None)
                .supported_procs()
                .contains(&ProcId::GetWindowsApiSetSchema),
            cfg!(windows)
        );
        let fixture = Fixture::new().await;
        let response = fixture.unary(ProcId::GetWindowsApiSetSchema, None).await;
        let ReqResMessage::ResponseUnaryError { error, .. } = response else {
            panic!("expected auth error, got {response:?}");
        };
        assert_eq!(
            RpcErrorPayload::decode(&error).unwrap().code,
            RpcErrorCode::Unauthorized
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn api_set_rpc_returns_the_native_windows_schema() {
        use rieul_daemon_core::generated::rpc::GetWindowsApiSetSchemaRes;

        let fixture = Fixture::new().await;
        fixture.authenticate().await;
        let response = fixture
            .unary_with_response_limit(
                ProcId::GetWindowsApiSetSchema,
                None,
                super::MAX_SCHEMA_SIZE + 64,
            )
            .await;
        let ReqResMessage::ResponseUnaryOk {
            payload: Some(payload),
        } = response
        else {
            panic!("expected a schema, got {response:?}");
        };
        let schema = GetWindowsApiSetSchemaRes::decode(&payload).unwrap().schema;
        assert_eq!(namespace(&schema).unwrap().len(), schema.len());
        let count = u32_at(&schema, 12).unwrap();
        let entries =
            super::table(&schema, u32_at(&schema, 16).unwrap(), count, ENTRY_SIZE).unwrap();
        let utf16 = |field: &[u8], offset: usize| {
            let start = u32_at(field, offset).unwrap();
            let len = u32_at(field, offset + 4).unwrap();
            let units = schema[start..start + len]
                .chunks_exact(2)
                .map(|bytes| u16::from_le_bytes(bytes.try_into().unwrap()))
                .collect::<Vec<_>>();
            String::from_utf16(&units).unwrap()
        };
        assert!(count > 0);
        let unlock = entries
            .chunks_exact(ENTRY_SIZE)
            .find(|entry| utf16(entry, 4) == "api-ms-win-appmodel-unlock-l1-1-0")
            .map(|entry| {
                super::table(
                    &schema,
                    u32_at(entry, 16).unwrap(),
                    u32_at(entry, 20).unwrap(),
                    super::VALUE_SIZE,
                )
                .unwrap()
                .chunks_exact(super::VALUE_SIZE)
                .find(|value| u32_at(value, 8).unwrap() == 0)
                .map(|value| utf16(value, 12))
            });
        // Contract presence is OS-build-dependent; report it for the host smoke test.
        println!(
            "native API Set v6: {} bytes, {count} entries, appmodel-unlock default: {unlock:?}",
            schema.len()
        );
    }
}
