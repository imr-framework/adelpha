#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationExport {
    metrics_path: String,
    destination: String,
    metric: String,
    direction: String,
    slice: usize,
}

// Invoke the local validation worker.
#[tauri::command]
pub async fn reference_validation(
    app: tauri::AppHandle,
    subject: String,
    runs: Option<Vec<String>>,
    review: Option<String>,
    prepare: Option<String>,
    comparison: Option<String>,
    contrast: Option<String>,
    metrics: Option<String>,
    saved_metrics: Option<String>,
    export_report: Option<ValidationExport>,
    degrade: Option<serde_json::Value>,
    dicom_import: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let (exe, mut args, cwd) = crate::runtime::resolve_supervisor(&app)?;
    if args.last().map(String::as_str) == Some("--dev") {
        args.pop();
    }
    let mut command = tokio::process::Command::new(exe);
    command
        .args(args)
        .current_dir(cwd)
        .arg("reference-validation")
        .arg("--subject")
        .arg(subject)
        .kill_on_drop(true);
    if let Some(options) = dicom_import {
        command.arg("--dicom-import").arg(options.to_string());
    }
    let is_degradation = degrade.is_some();
    if let Some(options) = degrade {
        command.arg("--degrade").arg(options.to_string());
    }
    if let Some(runs) = runs {
        command.arg("--runs").arg(
            serde_json::to_string(&runs).map_err(|e| format!("Invalid acquisition list: {e}"))?,
        );
    }
    if let Some(path) = review {
        command.arg("--review").arg(path);
    }
    if let Some(path) = prepare {
        command.arg("--prepare").arg(path);
    }
    if let Some(path) = comparison {
        command.arg("--comparison").arg(path);
    }
    if let Some(value) = contrast {
        command.arg("--contrast").arg(value);
    }
    if let Some(path) = metrics {
        command.arg("--metrics").arg(path);
    }
    if let Some(path) = saved_metrics {
        command.arg("--saved-metrics").arg(path);
    }
    if let Some(export) = export_report {
        command
            .arg("--export")
            .arg(export.metrics_path)
            .arg("--destination")
            .arg(export.destination)
            .arg("--export-options")
            .arg(
                serde_json::json!({
                    "metric": export.metric,
                    "direction": export.direction,
                    "slice": export.slice,
                })
                .to_string(),
            );
    }
    let output = command
        .output()
        .await
        .map_err(|e| format!("Could not start reference validation worker: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    if is_degradation {
        for line in String::from_utf8_lossy(&output.stderr).lines() {
            if line.starts_with("LFsim sampling: ") {
                eprintln!("{line}");
            }
        }
    }
    serde_json::from_slice(&output.stdout).map_err(|e| format!("Invalid validation result: {e}"))
}
