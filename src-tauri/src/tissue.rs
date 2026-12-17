// Use the packaged runtime, without accepting arbitrary commands from the UI.
#[tauri::command]
pub async fn build_tissue_model(
    app: tauri::AppHandle,
    subject: String,
    sha256: String,
    seg_run: String,
    settings: serde_json::Value,
) -> Result<String, String> {
    let (exe, mut args, cwd) = crate::runtime::resolve_supervisor(&app)?;
    if args.last().map(String::as_str) == Some("--dev") {
        args.pop();
    }
    let output = tokio::process::Command::new(exe)
        .args(args)
        .current_dir(cwd)
        .arg("tissue-model")
        .arg("--subject")
        .arg(subject)
        .arg("--sha256")
        .arg(sha256)
        .arg("--seg-run")
        .arg(seg_run)
        .arg("--settings")
        .arg(settings.to_string())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| format!("Could not start tissue model worker: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}
