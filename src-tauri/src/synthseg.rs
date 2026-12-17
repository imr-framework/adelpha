// Only the bundled adapter can be launched. The webview supplies data, never a command.
#[tauri::command]
pub async fn segment_anatomy(
    app: tauri::AppHandle,
    subject: String,
    sha256: String,
    mode: Option<String>,
) -> Result<String, String> {
    let path = std::path::Path::new(&subject);
    if !path.is_absolute()
        || path.file_name() != Some(std::ffi::OsStr::new("subject.json"))
        || sha256.len() != 64
        || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid subject path or digest".into());
    }
    let mode = mode.as_deref().unwrap_or("standard");
    if !matches!(mode, "standard" | "robust") {
        return Err("Invalid segmentation mode".into());
    }
    run_worker(
        &app,
        &["--subject", &subject, "--sha256", &sha256, "--mode", mode],
    )
    .await
}

#[tauri::command]
pub async fn check_synthseg(app: tauri::AppHandle) -> Result<String, String> {
    run_worker(&app, &["--check"]).await
}

async fn run_worker(app: &tauri::AppHandle, worker_args: &[&str]) -> Result<String, String> {
    // Both checks and inference use exactly the same runtime resolver.
    let (exe, args, cwd) = crate::runtime::resolve_supervisor(app)?;
    let args = worker_launch_args(args, worker_args);
    let output = tokio::process::Command::new(exe)
        .args(args)
        .current_dir(cwd)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| format!("Could not start Adelpha segmentation worker. {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn worker_launch_args(mut args: Vec<String>, worker_args: &[&str]) -> Vec<String> {
    if args.last().map(String::as_str) == Some("--dev") {
        args.pop();
    }
    args.push("segment-anatomy".into());
    args.extend(worker_args.iter().map(|arg| (*arg).to_string()));
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthseg_dev_dispatch_uses_runtime_module() {
        let args = vec!["-m".into(), "adelpha_runtime".into(), "--dev".into()];
        assert_eq!(
            worker_launch_args(args, &["--check"]),
            vec!["-m", "adelpha_runtime", "segment-anatomy", "--check"]
        );
    }

    #[test]
    fn synthseg_frozen_dispatch_preserves_subject_with_spaces() {
        assert_eq!(
            worker_launch_args(vec![], &["--subject", "/data/my subject/subject.json"]),
            vec![
                "segment-anatomy",
                "--subject",
                "/data/my subject/subject.json"
            ]
        );
    }
}
