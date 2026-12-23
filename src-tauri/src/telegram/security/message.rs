use super::validate_nonzero_identifier;
use serde_json::Value;

pub(super) fn validate_target(request: &Value) -> Result<(), String> {
    let chat_id = request
        .get("chat_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| "Chat identifier is missing".to_string())?;
    let message_id = request
        .get("message_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| "Message identifier is missing".to_string())?;
    if chat_id == 0 || message_id <= 0 {
        return Err("Invalid message target".to_string());
    }
    Ok(())
}

// The callback bridge accepts either sign for both identifiers.
pub(super) fn validate_callback_target(request: &Value) -> Result<(), String> {
    validate_nonzero_identifier(request, "chat_id")?;
    validate_nonzero_identifier(request, "message_id")?;
    Ok(())
}

pub(super) fn validate_report_ids(request: &Value) -> Result<(), String> {
    let ids = request
        .get("message_ids")
        .and_then(Value::as_array)
        .ok_or_else(|| "Message identifiers are missing: message_ids".to_string())?;
    if ids.len() > 100
        || ids
            .iter()
            .any(|value| value.as_i64().is_none_or(|id| id <= 0))
    {
        return Err("Invalid message identifiers".to_string());
    }
    Ok(())
}
