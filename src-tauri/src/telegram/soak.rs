//! Opt-in Windows measurements for the isolated native smoke build.
use super::{TelegramRuntime, media_stream::MediaStreamRegistry, update_delivery::UpdateDelivery};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    io::Write,
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, WebviewWindow};
use windows_sys::Win32::System::{
    ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
    Threading::GetCurrentProcess,
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Event {
    Sample,
    Switch,
    Minimized,
    Restored,
    Offline,
    Online,
    Playing,
    Released,
    SettingsOpened,
    SettingsClosed,
    Failed,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Action {
    Inspect,
    PauseNetwork,
    ResumeNetwork,
    CloseSettings,
    Record {
        event: Event,
        round: u8,
        cycle: u8,
        value: f64,
    },
    Finish,
}

fn memory_bytes() -> Result<(usize, usize), String> {
    let mut counters = PROCESS_MEMORY_COUNTERS_EX {
        cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..Default::default()
    };
    // K32 selects the extended structure (including private bytes) by its size.
    let ok = unsafe {
        K32GetProcessMemoryInfo(GetCurrentProcess(), (&raw mut counters).cast(), counters.cb)
    };
    if ok == 0 {
        return Err("Process memory unavailable".into());
    }
    Ok((counters.WorkingSetSize, counters.PrivateUsage))
}

fn inspect(window: &WebviewWindow) -> Result<Value, String> {
    let app = window.app_handle();
    let settings = app.get_webview_window("settings");
    Ok(json!({
        "minimized": window.is_minimized().map_err(|e| e.to_string())?,
        "settings": settings.is_some(),
        "settingsVisible": settings.is_some_and(|w| w.is_visible().unwrap_or(false)),
        "viewer": app.webview_windows().keys().any(|label| label.starts_with("media-viewer-")),
        "leases": app.state::<MediaStreamRegistry>().active_leases()?,
    }))
}

#[tauri::command]
pub(crate) async fn native_soak(window: WebviewWindow, action: Action) -> Result<Value, String> {
    let app = window.app_handle();
    if app.config().identifier != "dev.notgram.desktop.smoke" || window.label() != "main" {
        return Err("Requires the smoke main window".into());
    }
    let runtime = app.state::<TelegramRuntime>();
    match action {
        Action::Inspect => return inspect(&window),
        Action::PauseNetwork => runtime.send(&crate::proxy::recovery::initial_network_request())?,
        Action::ResumeNetwork => runtime.send(&crate::proxy::recovery::reopen_request())?,
        Action::CloseSettings => app
            .get_webview_window("settings")
            .ok_or("Missing settings window")?
            .close()
            .map_err(|e| e.to_string())?,
        Action::Finish => {
            runtime.shutdown()?;
            app.exit(0);
        }
        Action::Record {
            event,
            round,
            cycle,
            value,
        } => {
            if matches!(event, Event::Minimized) {
                window.minimize().map_err(|e| e.to_string())?;
                // Do not depend on a suspended WebView timer to wake the window.
                let restore = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    let _ = restore.unminimize();
                });
                for _ in 0..20 {
                    if window.is_minimized().unwrap_or(false) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            static ORIGIN: OnceLock<Instant> = OnceLock::new();
            let elapsed = ORIGIN.get_or_init(Instant::now).elapsed();
            let mut entry = inspect(&window)?;
            let reset = matches!(event, Event::Sample) && cycle == 0;
            let (pending, in_flight, peak) = app.state::<UpdateDelivery>().sample(reset)?;
            let (working_set, private) = memory_bytes()?;
            let timing = crate::display_metrics::notgram_display_timing(window.clone());
            entry["event"] = json!(event);
            entry["round"] = json!(round);
            entry["cycle"] = json!(cycle);
            entry["value"] = json!(value);
            entry["elapsedMs"] = json!(elapsed.as_millis());
            entry["timestampMs"] = json!(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|e| e.to_string())?
                    .as_millis()
            );
            entry["display"] = json!(timing);
            entry["pending"] = json!(pending);
            entry["inFlight"] = json!(in_flight);
            entry["peak"] = json!(peak);
            entry["workingSetBytes"] = json!(working_set);
            entry["privateBytes"] = json!(private);
            let path = runtime
                .logger()
                .ok_or("Missing runtime logger")?
                .path
                .with_file_name("e2.jsonl");
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|e| e.to_string())?;
            writeln!(file, "{entry}").map_err(|e| e.to_string())?;
            return Ok(entry);
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_process_memory_and_rejects_free_form_evidence() {
        let (working, private) = memory_bytes().unwrap();
        assert!(working > 0 && private > 0);
        assert!(
            serde_json::from_value::<Action>(json!({
                "kind": "record", "event": "switch", "round": 1, "cycle": 1,
                "value": 15, "message": "unexpected"
            }))
            .is_err()
        );
    }
}
