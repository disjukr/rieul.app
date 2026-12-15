use crate::generated::rpc::{
    MutateWindowsRegistryKeyReq, QueryWindowsRegistryKeyReq, WindowsRegistryError,
    WindowsRegistryQuery, WindowsRegistryValueRef, WriteWindowsRegistryValueReq,
};

pub const MAX_REQUEST_BYTES: usize = 512 * 1024;
pub const MAX_BATCH_VALUES: usize = 64;
pub const MAX_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_TOTAL_VALUE_BYTES: usize = 1024 * 1024;

pub fn validate_ref(target: &WindowsRegistryValueRef) -> Result<(), WindowsRegistryError> {
    if target.key.encode_utf16().count() > 2048
        || target.name.encode_utf16().count() > 512
        || target.key.contains('\0')
        || target.name.contains('\0')
        || (!target.key.is_empty()
            && target
                .key
                .split('\\')
                .any(|part| part.is_empty() || matches!(part, "." | "..")))
    {
        return Err(WindowsRegistryError::Invalid {
            message: "Invalid Windows registry request.".into(),
        });
    }
    Ok(())
}

pub fn validate_query(request: &QueryWindowsRegistryKeyReq) -> Result<(), WindowsRegistryError> {
    let index = match &request.query {
        WindowsRegistryQuery::Info {} => 0,
        WindowsRegistryQuery::Value { index } | WindowsRegistryQuery::Subkey { index } => *index,
    };
    if let Some(count) = request.count {
        if matches!(request.query, WindowsRegistryQuery::Info {})
            || !(1..=MAX_BATCH_VALUES as u64).contains(&count)
            || index > u32::MAX as u64 + 1 - count
        {
            return Err(WindowsRegistryError::Invalid {
                message: "Invalid Windows registry enumeration range.".into(),
            });
        }
    }
    if index > u32::MAX as u64 {
        return Err(WindowsRegistryError::Invalid {
            message: "Invalid Windows registry index.".into(),
        });
    }
    validate_ref(&WindowsRegistryValueRef {
        hive: request.hive.clone(),
        view: request.view.clone(),
        key: request.key.clone(),
        name: String::new(),
    })
}

pub fn validate_mutation(
    request: &MutateWindowsRegistryKeyReq,
) -> Result<(), WindowsRegistryError> {
    if request.key.is_empty() {
        return Err(WindowsRegistryError::Invalid {
            message: "Cannot modify a registry root.".into(),
        });
    }
    let name = match &request.mutation {
        crate::generated::rpc::WindowsRegistryMutation::DeleteValue { name } => name.clone(),
        _ => String::new(),
    };
    validate_ref(&WindowsRegistryValueRef {
        hive: request.hive.clone(),
        view: request.view.clone(),
        key: request.key.clone(),
        name,
    })
}

pub fn validate_write(request: &WriteWindowsRegistryValueReq) -> Result<(), WindowsRegistryError> {
    validate_ref(&request.target)?;
    if request.target.key.is_empty() || request.value.r#type > u32::MAX as u64 {
        return Err(WindowsRegistryError::Invalid {
            message: "Invalid Windows registry request.".into(),
        });
    }
    if request.value.bytes.len() > MAX_VALUE_BYTES {
        return Err(WindowsRegistryError::LimitExceeded {
            message: "Windows registry request or value exceeds its size limit.".into(),
        });
    }
    Ok(())
}

pub fn validate_batch(count: usize) -> Result<(), WindowsRegistryError> {
    if count <= MAX_BATCH_VALUES {
        Ok(())
    } else {
        Err(WindowsRegistryError::LimitExceeded {
            message: "Windows registry request or value exceeds its size limit.".into(),
        })
    }
}
