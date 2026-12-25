use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl,
};

/* v1.2.3: console children (curl.exe updater check, PowerShell
   picker) spawned from a GUI app open a visible CMD window on
   Windows unless CREATE_NO_WINDOW is set. That window stole focus
   mid-drag and interrupted tab dragging. Every child process goes
   through here. */
fn no_window(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}


/* ---------- v1.3 error log ----------
   One append-only log in app data (error-log.txt) for every major
   function, openable inside Glass at glass://log (Settings button
   too) so Brian can copy it and send it for diagnosis on any of
   his devices. Capped at 512 KiB with rotation keeping the newest
   half. Privacy: messages are redacted before writing (password,
   token, secret and similar key=value pairs, bearer tokens, URL
   credentials and query strings, email local parts). Vault code
   never logs password or username values, only counts and hosts. */
const ERROR_LOG_CAP: u64 = 512 * 1024;
const LOG_CATEGORIES: &[&str] = &[
    "startup", "session", "tabs", "tearout", "downloads", "updater",
    "vault", "extensions", "fullscreen", "zoom", "translate",
    "hotkeys", "errors", "rust",
];
fn log_category(raw: &str) -> &'static str {
    let lower = raw.trim().to_lowercase();
    LOG_CATEGORIES.iter().copied().find(|c| *c == lower).unwrap_or("errors")
}
fn log_level(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "error" => "error",
        "warn" => "warn",
        _ => "info",
    }
}
/* Pure redaction, unit-tested. Strips secret values even if a
   caller accidentally includes them. */
fn redact_log_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let text: String = raw.chars().map(|c| if c == '\n' || c == '\r' { ' ' } else { c }).collect();
    let mut rest = text.as_str();
    const SECRET_KEYS: &[&str] = &[
        "password", "passwd", "pwd", "master", "token", "secret",
        "authorization", "api_key", "apikey", "cookie", "session_id",
    ];
    while !rest.is_empty() {
        let lower = rest.to_lowercase();
        let mut hit: Option<(usize, usize)> = None; // (start, value_start)
        for key in SECRET_KEYS {
            if let Some(pos) = lower.find(key) {
                let after = pos + key.len();
                let tail = &rest[after..];
                let trimmed = tail.trim_start_matches(['"', '\'', ' ', '\t']);
                if trimmed.starts_with('=') || trimmed.starts_with(':') {
                    let value_start = rest.len() - trimmed.len() + 1;
                    if hit.map(|(h, _)| pos < h).unwrap_or(true) {
                        hit = Some((pos, value_start));
                    }
                }
            }
        }
        // Bearer tokens without a key name.
        if let Some(pos) = lower.find("bearer ") {
            let value_start = pos + "bearer ".len();
            if hit.map(|(h, _)| pos < h).unwrap_or(true) {
                hit = Some((pos, value_start));
            }
        }
        match hit {
            None => { out.push_str(rest); break; }
            Some((start, value_start)) => {
                out.push_str(&rest[..value_start]);
                out.push_str("[redacted]");
                let tail = &rest[value_start.min(rest.len())..];
                // "Authorization: Bearer <token>": skip both words.
                let tail = if tail.trim_start().to_lowercase().starts_with("bearer ") {
                    let t = tail.trim_start();
                    &t["bearer ".len()..]
                } else { tail };
                let skip = tail.find(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '"' || c == '\'')
                    .unwrap_or(tail.len());
                rest = &tail[skip..];
                let _ = start;
            }
        }
    }
    // URL credentials and query strings (tokens hide in queries).
    let mut cleaned = String::with_capacity(out.len());
    for word in out.split(' ') {
        if word.contains("://") {
            let mut w = word.to_string();
            if let Some(at) = w.find('@') {
                if let Some(scheme_end) = w.find("://") {
                    if at > scheme_end + 3 {
                        w = format!("{}[redacted]@{}", &w[..scheme_end + 3], &w[at + 1..]);
                    }
                }
            }
            if let Some(q) = w.find(['?', '#']) {
                w.truncate(q);
                w.push_str("?[redacted]");
            }
            cleaned.push_str(&w);
        } else if word.contains('@') && word.contains('.') {
            // Mask email local parts: brian@example.com -> b***@example.com
            let mut parts = word.splitn(2, '@');
            let local = parts.next().unwrap_or("");
            let domain = parts.next().unwrap_or("");
            let first = local.chars().next().unwrap_or('*');
            cleaned.push_str(&format!("{first}***@{domain}"));
        } else {
            cleaned.push_str(word);
        }
        cleaned.push(' ');
    }
    cleaned.trim_end().chars().take(2000).collect()
}
fn error_log_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("error-log.txt"))
}
fn glass_log(app: &tauri::AppHandle, category: &str, level: &str, message: &str) {
    let Some(path) = error_log_path(app) else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // Rotation: past the cap, keep the newest half at a line boundary.
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > ERROR_LOG_CAP {
        if let Ok(content) = std::fs::read(&path) {
            let keep_from = content.len() / 2;
            let boundary = content[keep_from..].iter().position(|b| *b == b'\n')
                .map(|i| keep_from + i + 1).unwrap_or(content.len());
            let _ = std::fs::write(&path, &content[boundary..]);
        }
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs()).unwrap_or(0);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{secs} [{}] [{}] {}", log_category(category), log_level(level), redact_log_text(message));
    }
}
#[tauri::command]
async fn log_error(app: tauri::AppHandle, category: String, level: String, message: String) {
    glass_log(&app, &category, &level, &message);
}
#[tauri::command]
async fn read_error_log(app: tauri::AppHandle) -> Result<String, String> {
    let device = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".to_string());
    let mut out = format!(
        "Glass error log\nGlass version: {}\nOS: {} ({})\nDevice: {}\nWindows: {:?}\nPrivacy: passwords, tokens and email local parts are redacted; vault entries log hosts and counts only.\n---\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        device,
        registered_window_labels(),
    );
    if let Some(path) = error_log_path(&app) {
        match std::fs::read_to_string(&path) {
            Ok(content) if !content.trim().is_empty() => out.push_str(&content),
            _ => out.push_str("(log is empty)\n"),
        }
    }
    // Merge the older tear-out diagnostics so one copy covers both.
    if let Ok(dir) = app.path().app_data_dir() {
        if let Ok(old) = std::fs::read_to_string(dir.join("reattach-debug.log")) {
            if !old.trim().is_empty() {
                out.push_str("\n--- reattach-debug.log (tear-out/pop-in) ---\n");
                out.push_str(&old);
            }
        }
    }
    Ok(out)
}
#[tauri::command]
async fn clear_error_log(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::write(dir.join("error-log.txt"), "");
        let _ = std::fs::write(dir.join("reattach-debug.log"), "");
    }
    glass_log(&app, "startup", "info", "error log cleared by user");
    Ok(())
}

#[derive(Clone, Serialize)]
struct TabEvent {
    id: String,
    url: Option<String>,
    title: Option<String>,
    loading: Option<bool>,
}

fn tab_label(id: &str) -> String {
    format!("tab-{id}")
}

/* Multi-window (v1.2): tab ids are "<windowLabel>_<counter>"
   (main_1, glass2_3), so every tab event routes to the Glass
   window that owns the tab. Old plain numeric ids map to main. */
fn owner_window(tab_id: &str) -> String {
    match tab_id.split_once('_') {
        Some((owner, _)) if owner == "main" || owner.starts_with("glass") => owner.to_string(),
        _ => "main".to_string(),
    }
}

/* Glass window registry (v1.2.4). Brian's reattach-debug.log proved
   app.webview_windows() returns an EMPTY map on his machine on every
   move (windows=[] bounds=[] picked=None), even with main + glass2
   open, so every pop-in found no target. Likely cause: with Tauri
   multiwebview child webviews added, the host windows no longer
   enumerate as WebviewWindows. So Glass keeps its own registry of
   window labels: "main" registered in setup, each tear-out label
   registered when its window is built, unregistered on Destroyed.
   Resolution goes through get_webview_window(label) first and
   get_window(label) as fallback (create_tab already relies on
   get_window). Never prune the registry just because a getter
   returns None, that is exactly the failure being worked around. */
fn window_registry() -> &'static Mutex<Vec<String>> {
    static REGISTRY: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Vec::new()))
}
/* Pure registry logic, unit-tested without global state. */
fn registry_insert(labels: &mut Vec<String>, label: &str) -> bool {
    if labels.iter().any(|l| l == label) {
        return false;
    }
    labels.push(label.to_string());
    true
}
fn registry_remove(labels: &mut Vec<String>, label: &str) -> bool {
    let before = labels.len();
    labels.retain(|l| l != label);
    labels.len() != before
}
fn register_window_label(label: &str) {
    if let Ok(mut labels) = window_registry().lock() {
        registry_insert(&mut labels, label);
    }
}
fn unregister_window_label(label: &str) {
    if let Ok(mut labels) = window_registry().lock() {
        registry_remove(&mut labels, label);
    }
}
fn registered_window_labels() -> Vec<String> {
    window_registry()
        .lock()
        .map(|labels| labels.clone())
        .unwrap_or_default()
}
/* Resolve one registered label to a window object for bounds,
   focus and acrylic. WebviewWindow first (task spec), plain Window
   fallback, because enumeration/getters disagree under
   multiwebview. Returns bounds (x, y, width, height) physical px
   plus visibility, or None when neither getter knows the label. */
fn registered_window_bounds(
    app: &tauri::AppHandle,
    label: &str,
) -> Option<(i32, i32, i32, i32)> {
    if let Some(window) = app.get_webview_window(label) {
        if !window.is_visible().unwrap_or(true)
            || window.is_minimized().unwrap_or(false)
        {
            return None;
        }
        let pos = window.outer_position().ok()?;
        let size = window.outer_size().ok()?;
        return Some((pos.x, pos.y, size.width as i32, size.height as i32));
    }
    let window = app.get_window(label)?;
    if !window.is_visible().unwrap_or(true)
        || window.is_minimized().unwrap_or(false)
    {
        return None;
    }
    let pos = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some((pos.x, pos.y, size.width as i32, size.height as i32))
}
fn focus_registered_window(app: &tauri::AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    } else if let Some(window) = app.get_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/* Empty tear-out window cleanup (v1.2.5, unit-tested). Only a
   popped-out window (glass2, glass3, ...) may auto-close after its
   last tab pops back in. The main window never auto-closes, and
   tab webviews (tab-...) are not windows to destroy here. */
fn should_auto_close_window(label: &str) -> bool {
    label.len() > 5
        && label.starts_with("glass")
        && label[5..].chars().all(|c| c.is_ascii_digit())
}

/* Destroy an empty popped-out window from Rust (v1.2.5). Brian:
   pop-in worked in v1.2.4 but the empty source window stayed open
   and empty windows multiplied. The JS side relied on
   appWindow.close() inside a setTimeout with errors swallowed,
   the same multiwebview window-resolution unreliability that
   broke pop-in. So resolve the label through the registry
   getters here and destroy() the window (forces teardown, unlike
   close() which only requests it, and unlike hide()). The JS
   close stays as a fallback if this command errors. */
#[tauri::command]
async fn close_glass_window(
    app: tauri::AppHandle,
    label: String,
) -> Result<String, String> {
    if !should_auto_close_window(&label) {
        reattach_debug(&app, &format!(
            "close_glass_window refused label={label} registry={:?}",
            registered_window_labels()));
        return Err(format!("refusing to auto-close window {label}"));
    }
    /* Drop any pending handoff for this label so a later window
       reusing state cannot resurrect the moved tab. */
    if let Ok(mut handoffs) = window_handoffs().lock() {
        handoffs.remove(&label);
    }
    let result = if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map(|_| "webview-window")
    } else if let Some(window) = app.get_window(&label) {
        window.destroy().map(|_| "window")
    } else {
        /* Neither getter knows it (the v1.2.4 enumeration failure).
           Still unregister so the registry cannot accumulate stale
           labels, and report the miss so JS falls back to its own
           close. */
        unregister_window_label(&label);
        reattach_debug(&app, &format!(
            "close_glass_window label={label} resolved=none registry={:?}",
            registered_window_labels()));
        return Err(format!("window {label} not found"));
    };
    match result {
        Ok(how) => {
            unregister_window_label(&label);
            reattach_debug(&app, &format!(
                "close_glass_window label={label} destroyed via {how} registry={:?}",
                registered_window_labels()));
            Ok(format!("closed:{label}"))
        }
        Err(e) => {
            reattach_debug(&app, &format!(
                "close_glass_window label={label} destroy error={e} registry={:?}",
                registered_window_labels()));
            Err(e.to_string())
        }
    }
}

/* Download manager (v1.0.5). Tauri's on_download hook (verified on
   docs.rs, tauri 2.13: WebviewBuilder::on_download) reports
   Requested { url, destination: &mut PathBuf } and
   Finished { url, path: Option<PathBuf>, success }. There is no
   progress/total in that API, so progress is the growing file size
   polled from disk; the UI shows bytes so far, not a fake percent. */
#[derive(Clone, Serialize)]
struct DownloadPayload {
    /* Native WebView2 downloads (v1.1): "<filename>#<counter>".
       Polling fallback downloads keep the old id, the destination
       path. Either way the id is opaque to the UI and is exactly
       what download_control expects back. */
    id: String,
    filename: String,
    path: String,
    folder: String,
    url: String,
    // started | progress | paused | done | failed | cancelled
    status: String,
    /* Aliases for the v1.1 UI contract {state, bytes, total}; the
       original status/size fields stay for the existing UI. */
    state: String,
    size: Option<u64>,
    bytes: Option<u64>,
    total: Option<u64>, // None when the server sent no length
}

fn download_payload(
    id: String,
    filename: String,
    path: String,
    folder: String,
    url: String,
    status: &str,
    size: Option<u64>,
    total: Option<u64>,
) -> DownloadPayload {
    DownloadPayload {
        id,
        filename,
        path,
        folder,
        url,
        status: status.to_string(),
        state: status.to_string(),
        size,
        bytes: size,
        total,
    }
}

#[derive(Clone)]
struct DownloadMeta {
    id: String,
    filename: String,
    path: String,
    folder: String,
    url: String,
}

fn emit_download_meta(
    app: &tauri::AppHandle,
    meta: &DownloadMeta,
    status: &str,
    size: Option<u64>,
    total: Option<u64>,
) {
    emit_download(
        app,
        download_payload(
            meta.id.clone(),
            meta.filename.clone(),
            meta.path.clone(),
            meta.folder.clone(),
            meta.url.clone(),
            status,
            size,
            total,
        ),
    );
}

/* Live ICoreWebView2DownloadOperation handles (v1.1), keyed by the
   payload id, so download_control can pause/resume/cancel. Entries
   are removed on done/failed/cancelled; paused entries stay, which
   is what makes resume possible. The COM handle is only ever
   touched on the main thread (see download_control). */
/* The COM interface is not Send (raw NonNull inside), but the
   registry static must be Sync. This wrapper is sound because the
   handle is only ever created, cloned (AddRef), called
   (Pause/Resume/Cancel) and dropped on the main thread, which owns
   the WebView2 apartment: insertion happens in the
   DownloadStarting handler, removal in StateChanged, and
   download_control explicitly hops via run_on_main_thread. Other
   threads only ever see the Mutex, never the handle itself. */
#[cfg(windows)]
struct SendDownloadOperation(
    webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
);
#[cfg(windows)]
unsafe impl Send for SendDownloadOperation {}
#[cfg(windows)]
unsafe impl Sync for SendDownloadOperation {}

struct DownloadOpEntry {
    #[cfg(windows)]
    operation: SendDownloadOperation,
    #[allow(dead_code)]
    meta: DownloadMeta,
}

fn download_ops() -> &'static Mutex<HashMap<String, DownloadOpEntry>> {
    static OPS: OnceLock<Mutex<HashMap<String, DownloadOpEntry>>> = OnceLock::new();
    OPS.get_or_init(|| Mutex::new(HashMap::new()))
}

static DOWNLOAD_COUNTER: AtomicU64 = AtomicU64::new(0);

/* Download folder setting (v1.0.6). The custom folder lives in Tauri
   app state for this run and in <app data>/download-folder.txt across
   restarts, so the destination is right even before the Settings UI
   has loaded. None means the Windows Downloads folder. */
#[derive(Default)]
struct DownloadSettings {
    custom_dir: Mutex<Option<PathBuf>>,
}

#[derive(Clone, Serialize)]
struct DownloadDirInfo {
    path: String,                 // effective folder downloads will use
    custom_path: Option<String>,  // configured folder, if any
    default_path: String,         // Windows Downloads folder
    custom: bool,                 // effective folder is the custom one
    valid: bool,                  // configured folder exists and is writable
    message: Option<String>,
}

fn download_config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data(app)?.join("download-folder.txt"))
}

fn load_download_setting(app: &tauri::AppHandle) -> Option<PathBuf> {
    let path = download_config_path(app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    let text = text.trim();
    if text.is_empty() { None } else { Some(PathBuf::from(text)) }
}

fn is_writable_dir(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = dir.join(format!(".glass-write-test-{}-{stamp}", std::process::id()));
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn configured_download_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Some(state) = app.try_state::<DownloadSettings>() {
        if let Ok(custom) = state.custom_dir.lock() {
            return custom.clone();
        }
    }
    load_download_setting(app)
}

/* Tauri's download_dir() can fail with "unknown path" when the Windows
   Downloads known folder is moved/redirected (Brian, v1.0.6: Settings
   showed the fallback text and every set failed with "unknown path",
   because download_dir_info bailed before anything else ran). Never
   let that break the setting: fall back to <home>/Downloads, then
   %USERPROFILE%\Downloads, then an app-data Downloads folder. */
fn default_download_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().download_dir() {
        return dir;
    }
    if let Ok(home) = app.path().home_dir() {
        let dir = home.join("Downloads");
        let _ = std::fs::create_dir_all(&dir);
        return dir;
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.trim().is_empty() {
            let dir = PathBuf::from(profile).join("Downloads");
            let _ = std::fs::create_dir_all(&dir);
            return dir;
        }
    }
    let dir = app_data(app)
        .map(|d| d.join("Downloads"))
        .unwrap_or_else(|_| PathBuf::from("Downloads"));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn download_dir_info(app: &tauri::AppHandle) -> Result<DownloadDirInfo, String> {
    let default_dir = default_download_dir(app);
    let custom_dir = configured_download_dir(app);
    let valid = custom_dir.as_ref().map(|d| is_writable_dir(d)).unwrap_or(true);
    let custom = custom_dir.is_some() && valid;
    let effective = if custom {
        custom_dir.clone().unwrap()
    } else {
        default_dir.clone()
    };
    let message = if custom_dir.is_some() && !valid {
        Some("Configured download folder is missing or not writable, using Windows Downloads instead.".to_string())
    } else {
        None
    };
    Ok(DownloadDirInfo {
        path: effective.to_string_lossy().to_string(),
        custom_path: custom_dir.map(|d| d.to_string_lossy().to_string()),
        default_path: default_dir.to_string_lossy().to_string(),
        custom,
        valid,
        message,
    })
}

fn effective_download_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    download_dir_info(app).ok().map(|info| PathBuf::from(info.path))
}

fn emit_download(app: &tauri::AppHandle, payload: DownloadPayload) {
    if payload.status != "progress" {
        glass_log(app, "downloads", if payload.status == "failed" { "error" } else { "info" }, &format!("download {} file={} size={:?} total={:?}", payload.status, payload.filename, payload.size, payload.total));
    }
    // Broadcast: every Glass window shows the same downloads.
    let _ = app.emit("download-event", payload);
}

/* "file.txt" -> "file (1).txt" -> "file (2).txt" ... in the same folder. */
fn dedupe_path(dir: &Path, filename: &str) -> PathBuf {
    let candidate = dir.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(filename);
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| filename.to_string());
    let ext = path.extension().map(|s| s.to_string_lossy().to_string());
    for n in 1..1000 {
        let name = match &ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(filename)
}

fn emit_tab(app: &tauri::AppHandle, event: &str, payload: TabEvent) {
    // Only the owning Glass UI window listens; remote tab webviews
    // get no IPC permissions.
    let owner = owner_window(&payload.id);
    let _ = app.emit_to(&owner, event, payload);
}

/* Chrome/Edge internal new-tab pages do not exist in WebView2. When an
   extension panel (Muse, adblockers) redirects to one, e.g.
   chrome-search://local-ntp/local-ntp.html, WebView2 shows its
   ERR_INVALID_URL error page. These navigations are denied here and
   reported to the UI, which converts the tab to the Glass home page.
   about:blank is deliberately NOT in this list: Rust cannot tell a
   panel redirect from a site legitimately using about:blank, so the
   UI (which knows which tabs are extension panels) decides that one. */
fn is_internal_newtab_url(url: &url::Url) -> bool {
    match url.scheme() {
        "chrome-search" => true,
        "chrome" | "edge" => matches!(url.host_str(), Some("newtab" | "new-tab-page")),
        "about" => matches!(url.path(), "newtab" | "new-tab-page"),
        _ => false,
    }
}

fn emit_internal_newtab(app: &tauri::AppHandle, id: &str, url: &url::Url) {
    emit_tab(
        app,
        "tab-internal-newtab",
        TabEvent {
            id: id.to_string(),
            url: Some(url.to_string()),
            title: None,
            loading: Some(false),
        },
    );
}

/* ---------- page hotkeys (v1.0.10) ----------
   Ctrl+T/W/L/R/D, Ctrl+Tab, Ctrl+Shift+Tab and Ctrl+1..9 must work
   while the page (child webview) has keyboard focus, like Chrome.
   Before this they only worked when the Glass UI itself was focused,
   because the keydown went to the website.

   Mechanism: WebView2's ICoreWebView2Controller AcceleratorKeyPressed
   event, registered per tab webview via with_webview. Microsoft
   documents that this fires before browser-feature handling and
   before the key reaches web content, and that SetHandled(true)
   stops both. That makes it strictly more reliable than the
   alternatives:
   - an initialization_script keydown listener (page JS can stop it
     in an earlier capture listener, it must be re-injected per frame
     and origin, and any page could postMessage spoofed hotkeys), and
   - a Windows low-level keyboard hook (global, needs foreground
     checks, easy to break other apps and IME).
   Nothing is injected into pages and page JS cannot trigger this:
   the only input is the physical key, checked against the exact
   whitelist in hotkey_action() below. The result is one fixed
   identifier string emitted to the main UI webview only; the
   frontend re-checks it against its own whitelist and runs the same
   functions as the UI keydown handler. One press, one action: the
   native handler exists only on tab webviews and the UI handler only
   fires when the UI webview has focus, so they can never both run.
   Extension panel tabs are ordinary tab webviews, so they are
   included. Ctrl+letter still fires while typing in page inputs
   (Chrome behaviour); AltGr (Ctrl+Alt on German layouts), Alt and
   the Windows key are all excluded, so composed characters and IME
   input are untouched. Other combos (Ctrl+F find, Ctrl+P print,
   Ctrl+Shift+T, F5) are left to WebView2/the page. v1.1 adds
   Ctrl+H/J and Ctrl+Plus/Minus/0 zoom to the whitelist below. */

/* Exact whitelist. vk is the Win32 virtual-key code. Returns the
   fixed action identifier sent to the UI, or None to let the key
   through untouched. Shift is only allowed for Ctrl+Shift+Tab, so
   Ctrl+Shift+T/W/L/R/D/1..9 do not trigger the plain actions. */
fn hotkey_action(vk: u32, ctrl: bool, shift: bool, alt: bool, win: bool) -> Option<&'static str> {
    if !ctrl || alt || win {
        return None;
    }
    const VK_TAB: u32 = 0x09;
    if vk == VK_TAB {
        return Some(if shift { "prev-tab" } else { "next-tab" });
    }
    if shift {
        return None;
    }
    match vk {
        0x54 => Some("new-tab"),       // T
        0x57 => Some("close-tab"),     // W
        0x4C => Some("focus-address"), // L
        0x52 => Some("reload"),        // R
        0x44 => Some("bookmark"),      // D
        0x48 => Some("history"),       // H
        0x4A => Some("downloads"),     // J
        /* Zoom (v1.1). VK_OEM_PLUS/MINUS and the numpad keys. Note
           Ctrl+Shift+Plus (German layout "+" is unshifted, but some
           layouts need Shift) is rejected by the shift rule above
           and simply will not fire; Ctrl+Plus itself works. */
        0xBB | 0x6B => Some("zoom-in"),    // OEM_PLUS / numpad +
        0xBD | 0x6D => Some("zoom-out"),   // OEM_MINUS / numpad -
        0x30 | 0x60 => Some("zoom-reset"), // 0 / numpad 0
        0x31 | 0x61 => Some("tab-1"),  // 1 / numpad 1
        0x32 | 0x62 => Some("tab-2"),
        0x33 | 0x63 => Some("tab-3"),
        0x34 | 0x64 => Some("tab-4"),
        0x35 | 0x65 => Some("tab-5"),
        0x36 | 0x66 => Some("tab-6"),
        0x37 | 0x67 => Some("tab-7"),
        0x38 | 0x68 => Some("tab-8"),
        0x39 | 0x69 => Some("tab-9"), // 9 = last tab, Chrome style
        _ => None,
    }
}

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn GetKeyState(n_virt_key: i32) -> i16;
}

#[cfg(windows)]
fn key_is_down(vk: i32) -> bool {
    // GetKeyState reports the state for the calling thread's message
    // queue; the AcceleratorKeyPressed handler runs synchronously on
    // the UI thread, which is exactly the queue these keys belong to.
    unsafe { GetKeyState(vk) < 0 }
}

#[cfg(windows)]
fn install_page_hotkeys(app: &tauri::AppHandle, id: &str, webview: &tauri::webview::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
        COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    };
    use webview2_com::AcceleratorKeyPressedEventHandler;

    let emit_app = app.clone();
    let owner = owner_window(id);
    // with_webview runs the closure on the main thread with the
    // platform handle; on Windows controller() is the WebView2
    // ICoreWebView2Controller (webview2-com 0.39, matching Tauri 2.13).
    let _ = webview.with_webview(move |platform| {
        let controller = platform.controller();
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(
            move |_sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                let mut vk: u32 = 0;
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                unsafe {
                    if args.KeyEventKind(&mut kind).is_err()
                        || args.VirtualKey(&mut vk).is_err()
                    {
                        return Ok(());
                    }
                    let _ = args.PhysicalKeyStatus(&mut status);
                }
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                {
                    return Ok(()); // key-up etc: never ours to handle
                }
                let action = hotkey_action(
                    vk,
                    key_is_down(0x11),                  // VK_CONTROL
                    key_is_down(0x10),                  // VK_SHIFT
                    key_is_down(0x12),                  // VK_MENU (Alt/AltGr)
                    key_is_down(0x5B) || key_is_down(0x5C), // VK_LWIN/RWIN
                );
                let Some(action) = action else { return Ok(()) };
                // Mark handled first: while this handler runs the
                // browser process is blocked waiting for the decision,
                // and Handled(true) stops WebView2's own shortcut and
                // keeps the key away from the page, like Chrome.
                unsafe {
                    let _ = args.SetHandled(true);
                }
                // Auto-repeat: holding Ctrl+Tab/W/T/R/1..9 repeats like
                // Chrome, but a repeated Ctrl+D must not toggle the
                // bookmark back off. WasKeyDown marks repeat presses.
                if action == "bookmark" && status.WasKeyDown.as_bool() {
                    return Ok(());
                }
                let _ = emit_app.emit_to(&owner, "glass-hotkey", action);
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        unsafe {
            // WebView2 keeps its own reference to the handler; the
            // registration lives as long as the tab webview does.
            let _ = controller.add_AcceleratorKeyPressed(&handler, &mut token);
        }
    });
}

#[cfg(not(windows))]
fn install_page_hotkeys(_app: &tauri::AppHandle, _id: &str, _webview: &tauri::webview::Webview) {
    // Glass targets Windows/WebView2; other platforms keep the UI
    // keydown handler only.
}

/* ---------- fullscreen + native downloads (v1.1) ----------
   Registered per tab webview alongside the hotkeys.

   Fullscreen: ContainsFullScreenElementChanged on the core webview;
   the UI gets "tab-fullscreen" with the usual TabEvent shape and
   title "1"/"0", and resizes the tab/window itself.

   Downloads: our own DownloadStarting handler on ICoreWebView2_4
   gives the real ICoreWebView2DownloadOperation (total bytes,
   pause/resume/cancel). Tauri/wry also registers a DownloadStarting
   handler for on_download during webview creation, i.e. before this
   one, so wry runs first (it sets its destination and Handled) and
   this handler then overwrites ResultFilePath with the deduped path
   in the effective download folder. The on_download closure checks
   the native_downloads flag and stays silent (no duplicate events,
   no file polling) when this handler registered successfully; if
   registration fails the flag stays false and the old polling path
   keeps working unchanged as the fallback. */
#[cfg(windows)]
fn download_numbers(
    operation: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2DownloadOperation,
) -> (Option<u64>, Option<u64>) {
    unsafe {
        let mut bytes: i64 = -1;
        let _ = operation.BytesReceived(&mut bytes);
        let mut total: i64 = -1;
        let _ = operation.TotalBytesToReceive(&mut total);
        (
            u64::try_from(bytes).ok(),
            u64::try_from(total).ok().filter(|t| *t > 0),
        )
    }
}

#[cfg(windows)]
fn install_native_tab_hooks(
    app: &tauri::AppHandle,
    id: &str,
    webview: &tauri::webview::Webview,
    native_downloads: Arc<AtomicBool>,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_4, COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED,
        COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_PAUSED,
        COREWEBVIEW2_DOWNLOAD_STATE,
    };
    use webview2_com::{
        take_pwstr, BytesReceivedChangedEventHandler,
        ContainsFullScreenElementChangedEventHandler, DownloadStartingEventHandler,
        StateChangedEventHandler,
    };
    use windows_core::{Interface, BOOL, PCWSTR, PWSTR};

    let fs_app = app.clone();
    let fs_id = id.to_string();
    let dl_app = app.clone();
    let _ = webview.with_webview(move |platform| {
        let controller = platform.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(core) => core,
            Err(_) => return,
        };

        // Fullscreen element changes (video fullscreen etc.).
        {
            let emit_app = fs_app.clone();
            let emit_id = fs_id.clone();
            let handler = ContainsFullScreenElementChangedEventHandler::create(Box::new(
                move |sender, _args| {
                    let Some(sender) = sender else { return Ok(()) };
                    let mut on = BOOL(0);
                    unsafe {
                        if sender.ContainsFullScreenElement(&mut on).is_err() {
                            return Ok(());
                        }
                    }
                    emit_tab(
                        &emit_app,
                        "tab-fullscreen",
                        TabEvent {
                            id: emit_id.clone(),
                            url: None,
                            title: Some(if on.as_bool() { "1" } else { "0" }.to_string()),
                            loading: None,
                        },
                    );
                    Ok(())
                },
            ));
            let mut token: i64 = 0;
            unsafe {
                let _ = core.add_ContainsFullScreenElementChanged(&handler, &mut token);
            }
        }

        // Native downloads with total + pause/resume/cancel.
        let Ok(core4) = core.cast::<ICoreWebView2_4>() else {
            return; // polling fallback stays in charge
        };
        let handler_app = dl_app.clone();
        let handler = DownloadStartingEventHandler::create(Box::new(move |_sender, args| {
            let Some(args) = args else { return Ok(()) };
            unsafe {
                let Ok(operation) = args.DownloadOperation() else {
                    return Ok(());
                };
                let mut suggested = PWSTR::null();
                let suggested_path = if args.ResultFilePath(&mut suggested).is_ok() {
                    take_pwstr(suggested)
                } else {
                    String::new()
                };
                /* Bare filename only, never a path from the page. */
                let filename = Path::new(&suggested_path)
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .filter(|s| !s.trim().is_empty() && s != "." && s != "..")
                    .unwrap_or_else(|| "download".to_string());
                let destination = match effective_download_dir(&handler_app) {
                    Some(dir) => {
                        let _ = std::fs::create_dir_all(&dir);
                        dedupe_path(&dir, &filename)
                    }
                    None if !suggested_path.is_empty() => PathBuf::from(&suggested_path),
                    None => return Ok(()),
                };
                let wide: Vec<u16> = destination
                    .to_string_lossy()
                    .encode_utf16()
                    .chain(std::iter::once(0))
                    .collect();
                if args.SetResultFilePath(PCWSTR::from_raw(wide.as_ptr())).is_err() {
                    return Ok(());
                }
                // Hide WebView2's own download dialog; Glass shows its own.
                let _ = args.SetHandled(true);
                let _ = args.SetCancel(false);

                let mut uri = PWSTR::null();
                let url = if operation.Uri(&mut uri).is_ok() {
                    take_pwstr(uri)
                } else {
                    String::new()
                };
                let counter = DOWNLOAD_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
                let meta = DownloadMeta {
                    id: format!("{filename}#{counter}"),
                    filename: filename.clone(),
                    path: destination.to_string_lossy().to_string(),
                    folder: destination
                        .parent()
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_default(),
                    url,
                };
                if let Ok(mut ops) = download_ops().lock() {
                    ops.insert(
                        meta.id.clone(),
                        DownloadOpEntry {
                            operation: SendDownloadOperation(operation.clone()),
                            meta: meta.clone(),
                        },
                    );
                }

                // Progress, throttled so a fast download cannot flood IPC.
                {
                    let progress_app = handler_app.clone();
                    let progress_meta = meta.clone();
                    let last_emit: Arc<Mutex<Option<std::time::Instant>>> =
                        Arc::new(Mutex::new(None));
                    let progress = BytesReceivedChangedEventHandler::create(Box::new(
                        move |sender, _args| {
                            let Some(sender) = sender else { return Ok(()) };
                            let (bytes, total) = download_numbers(&sender);
                            let finished =
                                matches!((bytes, total), (Some(b), Some(t)) if b >= t);
                            if !finished {
                                if let Ok(mut last) = last_emit.lock() {
                                    let now = std::time::Instant::now();
                                    if let Some(prev) = *last {
                                        if now.duration_since(prev)
                                            < std::time::Duration::from_millis(150)
                                        {
                                            return Ok(());
                                        }
                                    }
                                    *last = Some(now);
                                }
                            }
                            emit_download_meta(
                                &progress_app,
                                &progress_meta,
                                "progress",
                                bytes,
                                total,
                            );
                            Ok(())
                        },
                    ));
                    let mut token: i64 = 0;
                    let _ = operation.add_BytesReceivedChanged(&progress, &mut token);
                }

                // State: done / paused / cancelled / failed / resumed.
                {
                    let state_app = handler_app.clone();
                    let state_meta = meta.clone();
                    let state_handler = StateChangedEventHandler::create(Box::new(
                        move |sender, _args| {
                            let Some(sender) = sender else { return Ok(()) };
                            let (bytes, total) = download_numbers(&sender);
                            let mut state = COREWEBVIEW2_DOWNLOAD_STATE(0);
                            if sender.State(&mut state).is_err() {
                                return Ok(());
                            }
                            let status = match state.0 {
                                2 => "done", // COMPLETED
                                1 => {
                                    // INTERRUPTED: paused, cancelled or failed.
                                    let mut reason =
                                        webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON(0);
                                    let _ = sender.InterruptReason(&mut reason);
                                    if reason
                                        == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_PAUSED
                                    {
                                        "paused"
                                    } else if reason
                                        == COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_USER_CANCELED
                                    {
                                        "cancelled"
                                    } else {
                                        let mut can_resume = BOOL(0);
                                        let _ = sender.CanResume(&mut can_resume);
                                        if can_resume.as_bool() {
                                            "paused"
                                        } else {
                                            "failed"
                                        }
                                    }
                                }
                                _ => "progress", // IN_PROGRESS (incl. resumed)
                            };
                            if matches!(status, "done" | "failed" | "cancelled") {
                                if let Ok(mut ops) = download_ops().lock() {
                                    ops.remove(&state_meta.id);
                                }
                            }
                            let size = if status == "done" {
                                std::fs::metadata(&state_meta.path)
                                    .ok()
                                    .map(|m| m.len())
                                    .or(bytes)
                            } else {
                                bytes
                            };
                            emit_download_meta(
                                &state_app,
                                &state_meta,
                                status,
                                size,
                                total,
                            );
                            Ok(())
                        },
                    ));
                    let mut token: i64 = 0;
                    let _ = operation.add_StateChanged(&state_handler, &mut token);
                }

                let (bytes, total) = download_numbers(&operation);
                emit_download_meta(&handler_app, &meta, "started", bytes, total);
            }
            Ok(())
        }));
        let mut token: i64 = 0;
        let registered =
            unsafe { core4.add_DownloadStarting(&handler, &mut token) }.is_ok();
        if registered {
            native_downloads.store(true, Ordering::Relaxed);
        }
    });
}

#[cfg(not(windows))]
fn install_native_tab_hooks(
    _app: &tauri::AppHandle,
    _id: &str,
    _webview: &tauri::webview::Webview,
    _native_downloads: Arc<AtomicBool>,
) {
    // Fullscreen/native-download hooks are WebView2-only; the polling
    // download path remains the behaviour elsewhere.
}

#[tauri::command]
async fn create_tab(
    app: tauri::AppHandle,
    id: String,
    window_label: Option<String>,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let label = tab_label(&id);
    if app.get_webview(&label).is_some() {
        return Ok(());
    }
    let owner = window_label
        .filter(|l| l == "main" || l.starts_with("glass"))
        .unwrap_or_else(|| owner_window(&id));
    let window = app
        .get_window(&owner)
        .or_else(|| app.get_window("main"))
        .ok_or_else(|| "Glass window not found".to_string())?;
    /* A parse failure is reported as-is, never silently replaced with a
       default page. chrome-extension://<id>/<path> parses fine; if it
       ever did not, Brian must see the exact URL that failed, not a
       mystery new-tab page. Internal Chrome/Edge new-tab URLs are
       refused outright: they do not exist in WebView2. */
    let parsed: url::Url = url.parse().map_err(|e| format!("bad url {url}: {e}"))?;
    if is_internal_newtab_url(&parsed) {
        emit_internal_newtab(&app, &id, &parsed);
        return Err(format!(
            "internal new-tab URL does not exist in Glass/WebView2: {parsed}"
        ));
    }

    let nav_app = app.clone();
    let nav_id = id.clone();
    let load_app = app.clone();
    let load_id = id.clone();
    let title_app = app.clone();
    let title_id = id.clone();
    let new_app = app.clone();
    let new_id = id.clone();
    let dl_app = app.clone();
    /* Downloads land in the configured folder (Settings, v1.0.6), or
       the Windows Downloads folder by default, with the original
       filename, deduped. The folder is resolved when each download
       starts, not when the tab was created, so changing it in Settings
       applies to the next download in already-open tabs too.
       In-flight downloads of this tab: destination path -> (done flag
       for the size watcher, source url). */
    let dl_active: Arc<Mutex<HashMap<String, (Arc<AtomicBool>, String)>>> =
        Arc::new(Mutex::new(HashMap::new()));
    /* Set by install_native_tab_hooks when the WebView2
       DownloadStarting handler registered; then on_download below
       stays silent and the native handler owns events/control.
       If registration fails this stays false and polling works. */
    let native_downloads = Arc::new(AtomicBool::new(false));
    let dl_native = native_downloads.clone();

    // Browser extensions (v0.8, experimental): enabled on every tab webview
    // and on the main window via tauri.conf.json, because WebView2 requires
    // webviews sharing a data directory to agree on AreBrowserExtensionsEnabled.
    // Enabled extensions live unpacked in <app data>/extensions/<id>.
    let ext_dir = extensions_dir(&app);
    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .browser_extensions_enabled(true)
        // Folder/file drops onto websites (v1.0.10): Tauri's drag-drop
        // handler replaces WebView2's own drop target and turns OS file
        // drops into Tauri path events, so the page never sees HTML5
        // dragover/drop and folder entries (webkitGetAsEntry) are lost:
        // dragging a folder onto GitHub's upload area did nothing.
        // Disabling it (plus dragDropEnabled: false on the main window
        // in tauri.conf.json) hands drops back to Chromium, exactly
        // like Chrome. Glass's own bookmark/tab/tile dragging uses
        // pointer events in the UI webview and is unaffected, and
        // downloads use on_download below, also unaffected.
        .disable_drag_drop_handler();
    if dir_has_extensions(&ext_dir) {
        builder = builder.extensions_path(&ext_dir);
    }
    let builder = builder
        .on_navigation(move |url| {
            // Deny Chrome/Edge internal new-tab URLs (chrome-search://,
            // chrome://newtab, edge://newtab, about:newtab): extension
            // panels redirecting there produced the ERR_INVALID_URL
            // Edge error page. The UI converts the tab to Glass home.
            if is_internal_newtab_url(url) {
                emit_internal_newtab(&nav_app, &nav_id, url);
                return false;
            }
            // Allow everything else, explicitly including
            // chrome-extension:// and edge-extension:// pages (extension
            // popup/side-panel/options/onboarding pages opened as tabs).
            emit_tab(
                &nav_app,
                "tab-url",
                TabEvent {
                    id: nav_id.clone(),
                    url: Some(url.to_string()),
                    title: None,
                    loading: Some(true),
                },
            );
            true
        })
        .on_page_load(move |_webview, payload| {
            /* Belt and braces: an internal new-tab URL must never reach
               the UI as a tab URL (it would overwrite the address bar
               and history). Navigation to it is already denied above. */
            if is_internal_newtab_url(payload.url()) {
                emit_internal_newtab(&load_app, &load_id, payload.url());
                return;
            }
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            emit_tab(
                &load_app,
                "tab-loading",
                TabEvent {
                    id: load_id.clone(),
                    url: Some(payload.url().to_string()),
                    title: None,
                    loading: Some(loading),
                },
            );
        })
        .on_document_title_changed(move |_webview, title| {
            emit_tab(
                &title_app,
                "tab-title",
                TabEvent {
                    id: title_id.clone(),
                    url: None,
                    title: Some(title),
                    loading: None,
                },
            );
        })
        .on_new_window(move |url, _features| {
            // window.open / target=_blank becomes a new Glass tab. This
            // includes windows extensions try to open (onboarding, options,
            // control panels): chrome-extension:// and edge-extension://
            // URLs are forwarded as-is and open as normal Glass tabs
            // instead of dying in a WebView2 error page. Internal
            // Chrome/Edge new-tab URLs are forwarded too; the UI turns
            // those into a Glass home tab instead of an error tab.
            let _ = new_app.emit_to(&owner_window(&new_id), "tab-new-window", url.to_string());
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            /* Native handler registered: it runs after wry's handler
               and overwrites the destination, so do not emit, poll
               or dedupe here (that would double-report). Returning
               true lets wry set Handled; the native handler then
               sets the real deduped path in the effective folder. */
            if dl_native.load(Ordering::Relaxed) {
                return true;
            }
            match event {
                DownloadEvent::Requested { url, destination } => {
                    /* Keep only the bare filename the server/WebView2
                       suggested; never trust a path from the page. */
                    let filename = destination
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            url.path_segments()
                                .and_then(|mut seg| seg.next_back())
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_else(|| "download".to_string());
                    if let Some(dir) = effective_download_dir(&dl_app) {
                        let _ = std::fs::create_dir_all(&dir);
                        *destination = dedupe_path(&dir, &filename);
                    }
                    let folder = destination.parent()
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let path = destination.to_string_lossy().to_string();
                    let done = Arc::new(AtomicBool::new(false));
                    if let Ok(mut active) = dl_active.lock() {
                        active.insert(path.clone(), (done.clone(), url.to_string()));
                    }
                    emit_download(&dl_app, download_payload(
                        path.clone(),
                        filename.clone(),
                        path.clone(),
                        folder.clone(),
                        url.to_string(),
                        "started",
                        None,
                        None,
                    ));
                    /* Size watcher: Tauri reports no progress, so poll
                       the growing file and report bytes so far. */
                    let watch_app = dl_app.clone();
                    let watch_path = destination.clone();
                    std::thread::spawn(move || {
                        let mut last: Option<u64> = None;
                        // ~5 hours at 400 ms; Finished sets the flag long before.
                        for _ in 0..45_000 {
                            if done.load(Ordering::Relaxed) {
                                break;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(400));
                            if done.load(Ordering::Relaxed) {
                                break;
                            }
                            let size = std::fs::metadata(&watch_path).ok().map(|m| m.len());
                            if size.is_some() && size != last {
                                last = size;
                                emit_download(&watch_app, download_payload(
                                    path.clone(),
                                    filename.clone(),
                                    path.clone(),
                                    folder.clone(),
                                    url.to_string(),
                                    "progress",
                                    size,
                                    None,
                                ));
                            }
                        }
                    });
                }
                DownloadEvent::Finished { url, path, success } => {
                    /* Match by reported path, else by source url (path can
                       be None even on success per Tauri docs). */
                    let mut found: Option<String> = None;
                    if let Ok(mut active) = dl_active.lock() {
                        let key = path.as_ref().map(|p| p.to_string_lossy().to_string())
                            .filter(|k| active.contains_key(k))
                            .or_else(|| active.iter()
                                .find(|(_, (_, u))| u == &url.to_string())
                                .map(|(k, _)| k.clone()));
                        if let Some(key) = key {
                            if let Some((done, _)) = active.remove(&key) {
                                done.store(true, Ordering::Relaxed);
                            }
                            found = Some(key);
                        }
                    }
                    let final_path = found
                        .or_else(|| path.as_ref().map(|p| p.to_string_lossy().to_string()))
                        .unwrap_or_default();
                    let filename = Path::new(&final_path)
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| "download".to_string());
                    let size = if final_path.is_empty() {
                        None
                    } else {
                        std::fs::metadata(&final_path).ok().map(|m| m.len())
                    };
                    let folder = Path::new(&final_path).parent()
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_default();
                    emit_download(&dl_app, download_payload(
                        if final_path.is_empty() { url.to_string() } else { final_path.clone() },
                        filename,
                        final_path,
                        folder,
                        url.to_string(),
                        if success { "done" } else { "failed" },
                        size,
                        None,
                    ));
                }
                _ => {}
            }
            true
        });

    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(50.0), height.max(50.0)),
        )
        .map_err(|e| e.to_string())?;
    /* Startup overlap (v1.1): a new tab webview starts hidden.
       show_tab is the only thing that shows a tab, and it hides
       every other tab first, so restored tabs can never stack
       visibly on top of each other. */
    let _ = webview.hide();
    install_page_hotkeys(&app, &id, &webview);
    install_native_tab_hooks(&app, &id, &webview, native_downloads);
    Ok(())
}

#[tauri::command]
async fn navigate_tab(app: tauri::AppHandle, id: String, url: String) -> Result<(), String> {
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    let parsed: url::Url = url.parse().map_err(|e| format!("bad url {url}: {e}"))?;
    if is_internal_newtab_url(&parsed) {
        // UI converts this tab to Glass home; not an error for the caller.
        emit_internal_newtab(&app, &id, &parsed);
        return Ok(());
    }
    webview.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
async fn close_tab(app: tauri::AppHandle, id: String) -> Result<(), String> {
    if let Some(webview) = app.get_webview(&tab_label(&id)) {
        webview.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn show_tab(app: tauri::AppHandle, id: Option<String>, focus: Option<bool>, window_label: Option<String>) -> Result<(), String> {
    let owner = window_label
        .filter(|l| l == "main" || l.starts_with("glass"))
        .unwrap_or_else(|| id.as_deref().map(owner_window).unwrap_or_else(|| "main".to_string()));
    /* Exactly one tab visible: hide every other tab first, then show
       the active one, so two tab webviews never overlap on screen
       (startup restore, v1.1). id None hides all tabs (home page). */
    let active_label = id.as_ref().map(|active| tab_label(active));
    let mut active_webview = None;
    for (label, webview) in app.webviews() {
        if !label.starts_with("tab-") {
            continue;
        }
        // Only this window's tabs: another Glass window keeps its
        // own active tab visible (v1.2 multi-window).
        if owner_window(label.strip_prefix("tab-").unwrap_or("")) != owner {
            continue;
        }
        if Some(&label) == active_label.as_ref() {
            active_webview = Some(webview);
        } else {
            let _ = webview.hide();
        }
    }
    if let Some(webview) = active_webview {
        let _ = webview.show();
        // Focus only when the UI explicitly asks. Always focusing
        // here stole the keyboard from the address bar whenever an
        // overlay (autocomplete) closed and the page was re-shown.
        if focus.unwrap_or(false) {
            let _ = webview.set_focus();
        }
    }
    Ok(())
}

#[tauri::command]
async fn set_tab_bounds(
    app: tauri::AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if let Some(webview) = app.get_webview(&tab_label(&id)) {
        webview
            .set_position(LogicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
        webview
            .set_size(LogicalSize::new(width.max(50.0), height.max(50.0)))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn tab_action(app: tauri::AppHandle, id: String, action: String) -> Result<(), String> {
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    let script = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        "stop" => "window.stop()",
        "mute" => "document.querySelectorAll('video,audio').forEach(m=>{m.muted=true})",
        "unmute" => "document.querySelectorAll('video,audio').forEach(m=>{m.muted=false})",
        _ => return Err(format!("unknown action: {action}")),
    };
    webview.eval(script).map_err(|e| e.to_string())
}

/* Page translation (v1.1): evaluate a script in that tab only. The
   script comes from the Glass UI (trusted), never from page data;
   it runs in the tab webview, which has no Tauri IPC permissions. */
#[tauri::command]
async fn eval_tab(app: tauri::AppHandle, id: String, script: String) -> Result<(), String> {
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    webview.eval(script).map_err(|e| e.to_string())
}

/* Zoom (v1.1): WebView2 controller zoom factor, clamped to the
   range Chrome allows. No-op off Windows. */
#[tauri::command]
async fn set_zoom(app: tauri::AppHandle, id: String, factor: f64) -> Result<(), String> {
    if !factor.is_finite() {
        return Err("zoom factor must be a number".to_string());
    }
    let factor = factor.clamp(0.25, 5.0);
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    #[cfg(windows)]
    {
        webview
            .with_webview(move |platform| unsafe {
                let _ = platform.controller().SetZoomFactor(factor);
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, factor);
    }
    Ok(())
}

/* Snapshot (v1.1): PNG data URL of the visible page via WebView2
   CapturePreview, for the menu background and taskbar-restore
   cover. Best effort by contract: any failure (no tab, COM error,
   timeout, oversized or non-PNG data) returns Ok(None) so the UI
   falls back gracefully, and the wait is bounded at 3 seconds.
   The PNG is written by WebView2 into an in-memory IStream
   (SHCreateMemStream) and read back in the completion handler. */
#[cfg(windows)]
fn read_stream_bytes(stream: &windows::Win32::System::Com::IStream) -> Option<Vec<u8>> {
    use windows::Win32::System::Com::STREAM_SEEK_SET;
    unsafe {
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut out: Vec<u8> = Vec::new();
        let mut buffer = [0u8; 65_536];
        loop {
            let mut read: u32 = 0;
            stream
                .Read(
                    buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
                    buffer.len() as u32,
                    Some(&mut read),
                )
                /* IStream::Read returns a bare HRESULT: first .ok()
                   turns it into a Result, second .ok() into the
                   Option this function returns. */
                .ok()
                .ok()?;
            if read == 0 {
                break;
            }
            out.extend_from_slice(&buffer[..read as usize]);
            if out.len() > 32 * 1024 * 1024 {
                return None; // absurd for a viewport PNG; fall back
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }
}

#[tauri::command]
async fn capture_snapshot(
    app: tauri::AppHandle,
    id: String,
) -> Result<Option<String>, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, id);
        return Ok(None);
    }
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
        use webview2_com::CapturePreviewCompletedHandler;
        use windows::Win32::UI::Shell::SHCreateMemStream;

        let Some(webview) = app.get_webview(&tab_label(&id)) else {
            return Ok(None);
        };
        let (tx, rx) = std::sync::mpsc::channel::<Option<Vec<u8>>>();
        let tx = Arc::new(Mutex::new(Some(tx)));
        let started = webview.with_webview(move |platform| {
            let send_none = |tx: &Arc<Mutex<Option<std::sync::mpsc::Sender<Option<Vec<u8>>>>>>| {
                if let Ok(mut guard) = tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(None);
                    }
                }
            };
            let core = match unsafe { platform.controller().CoreWebView2() } {
                Ok(core) => core,
                Err(_) => {
                    send_none(&tx);
                    return;
                }
            };
            let stream = match unsafe { SHCreateMemStream(None) } {
                Some(stream) => stream,
                None => {
                    send_none(&tx);
                    return;
                }
            };
            let handler_stream = stream.clone();
            let handler_tx = tx.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                let bytes = if result.is_ok() {
                    read_stream_bytes(&handler_stream)
                } else {
                    None
                };
                if let Ok(mut guard) = handler_tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(bytes);
                    }
                }
                Ok(())
            }));
            let called = unsafe {
                core.CapturePreview(
                    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    &stream,
                    &handler,
                )
            };
            if called.is_err() {
                send_none(&tx);
            }
        });
        if started.is_err() {
            return Ok(None);
        }
        /* Bounded wait on a blocking thread; a wedged capture can
           never hang the UI. The handler may still fire later, its
           send then just fails because the receiver is gone. */
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(std::time::Duration::from_secs(3))
                .ok()
                .flatten()
        })
        .await
        .ok()
        .flatten();
        Ok(bytes
            .filter(|b| b.starts_with(b"\x89PNG\r\n\x1a\n"))
            .map(|b| format!("data:image/png;base64,{}", b64_encode(&b))))
    }
}

/* Download pause/resume/cancel (v1.1). The operation handle lives
   in the registry keyed by payload id; the COM call itself runs on
   the main thread (WebView2 objects belong to that apartment) and
   the answer is awaited with a bound. Polling-fallback downloads
   have no operation and report not found. */
#[tauri::command]
async fn download_control(
    app: tauri::AppHandle,
    id: String,
    action: String,
) -> Result<(), String> {
    if !matches!(action.as_str(), "pause" | "resume" | "cancel") {
        return Err(format!("unknown download action: {action}"));
    }
    #[cfg(not(windows))]
    {
        let _ = (app, id);
        return Err("download control needs Windows/WebView2".to_string());
    }
    #[cfg(windows)]
    {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        app.run_on_main_thread(move || {
            let operation = download_ops()
                .lock()
                .ok()
                .and_then(|ops| ops.get(&id).map(|entry| entry.operation.0.clone()));
            let result = match operation {
                Some(operation) => unsafe {
                    let called = match action.as_str() {
                        "pause" => operation.Pause(),
                        "resume" => operation.Resume(),
                        _ => operation.Cancel(),
                    };
                    called.map_err(|e| format!("download {action} failed: {e}"))
                },
                None => Err("download not found or already finished".to_string()),
            };
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(std::time::Duration::from_secs(3))
                .map_err(|_| "download control timed out".to_string())?
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
async fn set_acrylic(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    // Acrylic is OFF by default: window-vibrancy documents that apply_acrylic
    // has bad performance when dragging/resizing on Windows 10 v1903+, which
    // is exactly the multi-second drag lag Brian reported. The settings
    // toggle can turn it back on live.
    #[cfg(windows)]
    {
        register_window_label("main");
        for label in registered_window_labels() {
            if let Some(window) = app.get_webview_window(&label) {
                if enabled {
                    let _ = window_vibrancy::apply_acrylic(&window, Some((16, 16, 22, 110)));
                } else {
                    let _ = window_vibrancy::clear_acrylic(&window);
                }
            } else if let Some(window) = app.get_window(&label) {
                if enabled {
                    let _ = window_vibrancy::apply_acrylic(&window, Some((16, 16, 22, 110)));
                } else {
                    let _ = window_vibrancy::clear_acrylic(&window);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enabled);
    }
    Ok(())
}

#[tauri::command]
async fn get_tab_color(app: tauri::AppHandle, id: String) -> Result<(), String> {
    // Fixed script only, no page data is executed. Returns the site's
    // theme-color, else the first non-transparent background walking up
    // from body. Result arrives via the "tab-color" event to main only;
    // remote tab webviews get no IPC permissions.
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    let script = r#"(() => { try {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta && meta.content) return meta.content.trim();
      let el = document.body;
      while (el) {
        const bg = getComputedStyle(el).backgroundColor;
        if (bg && bg !== 'transparent' && !/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(bg)) return bg;
        el = el.parentElement;
      }
      return '';
    } catch (e) { return ''; } })()"#;
    let emit_app = app.clone();
    // Report which page the colour came from so the UI can ignore stale
    // answers after the tab navigated elsewhere.
    let page_url = webview.url().map(|u| u.to_string()).ok();
    webview
        .eval_with_callback(script, move |result| {
            // Result is JSON-serialized; a JS string arrives quoted.
            let color = serde_json::from_str::<String>(&result).unwrap_or(result);
            let _ = emit_app.emit_to(
                &owner_window(&id),
                "tab-color",
                TabEvent { id: id.clone(), url: page_url.clone(), title: Some(color), loading: None },
            );
        })
        .map_err(|e| e.to_string())
}

/* ---------- v0.8: data import/export, password vault, extensions ---------- */

fn app_data(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn extensions_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|d| d.join("extensions"))
        .unwrap_or_else(|_| PathBuf::from("extensions"))
}

fn dir_has_extensions(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries.flatten().any(|e| {
                e.path().is_dir() && e.path().join("manifest.json").is_file()
            })
        })
        .unwrap_or(false)
}

/* Password vault: the whole vault JSON is encrypted with Windows DPAPI
   (current user, this PC) and stored base64 in the app data dir.
   Plaintext passwords never touch localStorage or disk. On non-Windows
   the vault refuses to store anything rather than fall back to plaintext. */
fn vault_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data(app)?.join("vault.dpapi"))
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(B64[(b[0] >> 2) as usize] as char);
        out.push(B64[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { B64[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}

fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::new();
    for c in text.trim().bytes() {
        if c == b'=' { break; }
        let v = B64.iter().position(|&x| x == c).ok_or("vault file is corrupted")?;
        vals.push(v as u8);
    }
    let mut out = Vec::new();
    for chunk in vals.chunks(4) {
        if chunk.len() < 2 { return Err("vault file is corrupted".to_string()); }
        out.push((chunk[0] << 2) | (chunk[1] >> 4));
        if chunk.len() > 2 { out.push(((chunk[1] & 15) << 4) | (chunk[2] >> 2)); }
        if chunk.len() > 3 { out.push(((chunk[2] & 3) << 6) | chunk[3]); }
    }
    Ok(out)
}

#[cfg(windows)]
fn dpapi(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| "vault too large".to_string())?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: ptr::null_mut() };
    let ok = unsafe {
        if protect {
            CryptProtectData(&input, ptr::null(), ptr::null(), ptr::null(), ptr::null(),
                             CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        } else {
            CryptUnprotectData(&input, ptr::null_mut(), ptr::null(), ptr::null(), ptr::null(),
                               CRYPTPROTECT_UI_FORBIDDEN, &mut output)
        }
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("Windows DPAPI failed; passwords were not stored".to_string());
    }
    let bytes = unsafe {
        std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
    };
    unsafe { LocalFree(output.pbData.cast()); }
    Ok(bytes)
}

#[cfg(not(windows))]
fn dpapi(_data: &[u8], _protect: bool) -> Result<Vec<u8>, String> {
    Err("Password vault needs Windows DPAPI; refusing to store plaintext".to_string())
}

/* ---------- v1.2 master password vault ----------
   Layers: DPAPI (Windows account) outside, optional Argon2id +
   AES-256-GCM inside. The file on disk is base64(DPAPI(envelope)),
   where envelope is either the plain vault JSON array (no master
   password, v1.1 compatible) or a JSON object
   {glassVault:2,kdf:"argon2id",salt,nonce,ciphertext} with the
   vault JSON AES-GCM encrypted under a key derived from the master
   password. The derived key lives only in this process memory
   while unlocked. Honest limit: malware running as Brian while
   the vault is unlocked can read memory or keylog the master
   password; this stops offline file stealers and other Windows
   users, it is not invincible. Windows Hello confirmation is not
   available through Tauri/WebView2 without WinRT interop, so
   show/copy/export confirm with the master password instead. */
struct VaultState {
    key: Option<[u8; 32]>,
    unlocked_at: Option<std::time::Instant>,
    auto_lock_secs: u64,
}
fn vault_state() -> &'static Mutex<VaultState> {
    static STATE: OnceLock<Mutex<VaultState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(VaultState {
        key: None, unlocked_at: None, auto_lock_secs: 900,
    }))
}
fn vault_check_auto_lock(state: &mut VaultState) {
    if state.auto_lock_secs > 0 {
        if let Some(at) = state.unlocked_at {
            if at.elapsed().as_secs() >= state.auto_lock_secs {
                state.key = None;
                state.unlocked_at = None;
            }
        }
    }
}
fn random_bytes<const N: usize>() -> [u8; N] {
    use rand_core::RngCore;
    let mut buf = [0u8; N];
    rand_core::OsRng.fill_bytes(&mut buf);
    buf
}
fn derive_vault_key(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| format!("key derivation failed: {e}"))?;
    Ok(key)
}
fn vault_encrypt_inner(plaintext: &str, password: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let salt = random_bytes::<16>();
    let nonce = random_bytes::<12>();
    let key = derive_vault_key(password, &salt)?;
    let cipher = aes_gcm::Aes256Gcm::new(&key.into());
    let ciphertext = cipher
        .encrypt(&nonce.into(), plaintext.as_bytes())
        .map_err(|_| "vault encryption failed".to_string())?;
    Ok(serde_json::json!({
        "glassVault": 2, "kdf": "argon2id",
        "salt": b64_encode(&salt), "nonce": b64_encode(&nonce),
        "ciphertext": b64_encode(&ciphertext),
    }).to_string())
}
fn vault_decrypt_inner(envelope: &serde_json::Value, password: &str)
    -> Result<(String, [u8; 32]), String>
{
    use aes_gcm::aead::{Aead, KeyInit};
    let salt = b64_decode(envelope.get("salt").and_then(|v| v.as_str()).unwrap_or(""))?;
    let nonce = b64_decode(envelope.get("nonce").and_then(|v| v.as_str()).unwrap_or(""))?;
    let ciphertext = b64_decode(
        envelope.get("ciphertext").and_then(|v| v.as_str()).unwrap_or(""))?;
    if nonce.len() != 12 || salt.len() < 8 {
        return Err("vault is corrupted".to_string());
    }
    let key = derive_vault_key(password, &salt)?;
    let cipher = aes_gcm::Aes256Gcm::new(&key.into());
    let nonce_arr: [u8; 12] = nonce.try_into().map_err(|_| "vault is corrupted".to_string())?;
    let plain = cipher
        .decrypt(&nonce_arr.into(), ciphertext.as_ref())
        .map_err(|_| "wrong master password".to_string())?;
    String::from_utf8(plain)
        .map(|text| (text, key))
        .map_err(|_| "vault is corrupted".to_string())
}
/* Decrypt with an already-derived key (unlocked state). */
fn vault_decrypt_with_key(envelope: &serde_json::Value, key: &[u8; 32])
    -> Result<String, String>
{
    use aes_gcm::aead::{Aead, KeyInit};
    let nonce = b64_decode(envelope.get("nonce").and_then(|v| v.as_str()).unwrap_or(""))?;
    let ciphertext = b64_decode(
        envelope.get("ciphertext").and_then(|v| v.as_str()).unwrap_or(""))?;
    if nonce.len() != 12 {
        return Err("vault is corrupted".to_string());
    }
    let cipher = aes_gcm::Aes256Gcm::new(&(*key).into());
    let nonce_arr: [u8; 12] = nonce.try_into().map_err(|_| "vault is corrupted".to_string())?;
    let plain = cipher
        .decrypt(&nonce_arr.into(), ciphertext.as_ref())
        .map_err(|_| "VAULT_LOCKED".to_string())?;
    String::from_utf8(plain).map_err(|_| "vault is corrupted".to_string())
}
fn vault_encrypt_with_key(plaintext: &str, key: &[u8; 32], salt: &[u8])
    -> Result<String, String>
{
    use aes_gcm::aead::{Aead, KeyInit};
    let nonce = random_bytes::<12>();
    let cipher = aes_gcm::Aes256Gcm::new(&(*key).into());
    let ciphertext = cipher
        .encrypt(&nonce.into(), plaintext.as_bytes())
        .map_err(|_| "vault encryption failed".to_string())?;
    Ok(serde_json::json!({
        "glassVault": 2, "kdf": "argon2id",
        "salt": b64_encode(salt), "nonce": b64_encode(&nonce),
        "ciphertext": b64_encode(&ciphertext),
    }).to_string())
}
/* Read + DPAPI-decrypt the vault file. Returns the inner text:
   plain JSON array, or the master-password envelope object. */
fn vault_read_inner(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let path = vault_path(app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let encoded = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let decrypted = dpapi(&b64_decode(&encoded)?, false)?;
    String::from_utf8(decrypted).map(Some).map_err(|_| "vault is corrupted".to_string())
}
fn vault_write_inner(app: &tauri::AppHandle, inner: &str) -> Result<(), String> {
    let encrypted = dpapi(inner.as_bytes(), true)?;
    std::fs::write(vault_path(app)?, b64_encode(&encrypted)).map_err(|e| e.to_string())
}
fn vault_envelope(inner: &str) -> Option<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_str(inner).ok()?;
    if value.get("glassVault").and_then(|v| v.as_u64()) == Some(2) {
        Some(value)
    } else {
        None
    }
}

#[derive(Clone, Serialize)]
struct VaultStatus {
    exists: bool,
    master_enabled: bool,
    locked: bool,
}

#[tauri::command]
async fn vault_status(app: tauri::AppHandle) -> Result<VaultStatus, String> {
    let inner = vault_read_inner(&app)?;
    let master_enabled = inner.as_deref().map(|t| vault_envelope(t).is_some()).unwrap_or(false);
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    vault_check_auto_lock(&mut state);
    Ok(VaultStatus {
        exists: inner.is_some(),
        master_enabled,
        locked: master_enabled && state.key.is_none(),
    })
}

#[tauri::command]
async fn vault_unlock(app: tauri::AppHandle, password: String) -> Result<(), String> {
    let inner = vault_read_inner(&app)?.unwrap_or_else(|| "[]".to_string());
    let Some(envelope) = vault_envelope(&inner) else {
        return Ok(()); // no master password set, nothing to unlock
    };
    let (_plain, key) = vault_decrypt_inner(&envelope, &password)?;
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    state.key = Some(key);
    state.unlocked_at = Some(std::time::Instant::now());
    Ok(())
}

#[tauri::command]
async fn vault_lock() -> Result<(), String> {
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    state.key = None;
    state.unlocked_at = None;
    Ok(())
}

#[tauri::command]
async fn vault_touch() -> Result<(), String> {
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    if state.key.is_some() {
        state.unlocked_at = Some(std::time::Instant::now());
    }
    Ok(())
}

#[tauri::command]
async fn vault_set_autolock(secs: u64) -> Result<(), String> {
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    state.auto_lock_secs = secs;
    Ok(())
}

/* Confirm the master password for show/copy/export. Without a
   master password this is a no-op success (documented limit). */
#[tauri::command]
async fn vault_confirm(app: tauri::AppHandle, password: Option<String>) -> Result<(), String> {
    let inner = vault_read_inner(&app)?.unwrap_or_else(|| "[]".to_string());
    let Some(envelope) = vault_envelope(&inner) else {
        return Ok(());
    };
    let password = password.filter(|p| !p.is_empty())
        .ok_or_else(|| "master password required".to_string())?;
    let (_plain, key) = vault_decrypt_inner(&envelope, &password)?;
    let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
    state.key = Some(key);
    state.unlocked_at = Some(std::time::Instant::now());
    Ok(())
}

/* Set, change or remove (new_password None/empty) the master
   password. Changing/removing requires the current password. */
#[tauri::command]
async fn vault_set_master(
    app: tauri::AppHandle,
    new_password: Option<String>,
    current_password: Option<String>,
) -> Result<(), String> {
    let inner = vault_read_inner(&app)?.unwrap_or_else(|| "[]".to_string());
    let plaintext = match vault_envelope(&inner) {
        Some(envelope) => {
            let current = current_password.filter(|p| !p.is_empty())
                .ok_or_else(|| "current master password required".to_string())?;
            vault_decrypt_inner(&envelope, &current)?.0
        }
        None => inner,
    };
    match new_password.filter(|p| !p.is_empty()) {
        Some(new_password) => {
            if new_password.chars().count() < 8 {
                return Err("master password must be at least 8 characters".to_string());
            }
            let envelope = vault_encrypt_inner(&plaintext, &new_password)?;
            vault_write_inner(&app, &envelope)?;
            // Stay unlocked with the new key.
            let parsed: serde_json::Value = serde_json::from_str(&envelope)
                .map_err(|_| "vault is corrupted".to_string())?;
            let (_plain, key) = vault_decrypt_inner(&parsed, &new_password)?;
            let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
            state.key = Some(key);
            state.unlocked_at = Some(std::time::Instant::now());
            Ok(())
        }
        None => {
            vault_write_inner(&app, &plaintext)?;
            let mut state = vault_state().lock().map_err(|_| "vault state poisoned".to_string())?;
            state.key = None;
            state.unlocked_at = None;
            Ok(())
        }
    }
}

#[tauri::command]
async fn vault_save(app: tauri::AppHandle, data: String) -> Result<(), String> {
    let existing = vault_read_inner(&app)?.unwrap_or_else(|| "[]".to_string());
    match vault_envelope(&existing) {
        Some(envelope) => {
            let salt = b64_decode(
                envelope.get("salt").and_then(|v| v.as_str()).unwrap_or(""))?;
            let key = {
                let mut state = vault_state().lock()
                    .map_err(|_| "vault state poisoned".to_string())?;
                vault_check_auto_lock(&mut state);
                state.key.ok_or_else(|| "VAULT_LOCKED".to_string())?
            };
            let inner = vault_encrypt_with_key(&data, &key, &salt)?;
            vault_write_inner(&app, &inner)
        }
        None => vault_write_inner(&app, &data),
    }
}

#[tauri::command]
async fn vault_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(inner) = vault_read_inner(&app)? else {
        return Ok(None);
    };
    match vault_envelope(&inner) {
        Some(envelope) => {
            let key = {
                let mut state = vault_state().lock()
                    .map_err(|_| "vault state poisoned".to_string())?;
                vault_check_auto_lock(&mut state);
                state.key.ok_or_else(|| "VAULT_LOCKED".to_string())?
            };
            vault_decrypt_with_key(&envelope, &key).map(Some)
        }
        None => Ok(Some(inner)),
    }
}

/* Login capture poll (v1.2): installs a submit hook in the tab
   (idempotent) and returns any captured login as JSON, clearing it.
   The hook only reads the password field of its own page on submit
   (or Enter/click on a submit control) and keeps it in a page
   variable until Glass polls it out; nothing is sent anywhere.
   Result: {"hasPassword":bool,"capture":{username,password,url}|null} */
#[tauri::command]
async fn poll_login_capture(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    let script = r#"(() => {
      try {
        if (!window.__glassLoginHook) {
          window.__glassLoginHook = true;
          const grab = () => {
            try {
              const pw = [...document.querySelectorAll('input[type="password"]')]
                .find((el) => el.value);
              if (!pw) return;
              const form = pw.form || document;
              const hint = (el) => ((el.name || '') + ' ' + (el.id || '') + ' ' +
                (el.autocomplete || '') + ' ' + (el.placeholder || '') +
                ' ' + (el.type || '')).toLowerCase();
              const candidates = [...form.querySelectorAll('input')].filter((el) =>
                ['text', 'email', 'tel', ''].includes((el.type || '').toLowerCase()));
              const un = candidates.find((el) => /user|email|login|account|mail/.test(hint(el)))
                || candidates[0];
              window.__glassLoginCapture = {
                username: un ? un.value : '', password: pw.value,
                url: location.href, at: Date.now(),
              };
            } catch (e) {}
          };
          document.addEventListener('submit', grab, true);
          document.addEventListener('click', (e) => {
            const el = e.target && e.target.closest &&
              e.target.closest('button,input[type="submit"],[role="button"]');
            if (el && document.querySelector('input[type="password"]')) {
              const text = ((el.textContent || '') + ' ' + (el.value || '')).toLowerCase();
              if (/log|sign|anmeld|einlogg|weiter|continue|submit/.test(text)) grab();
            }
          }, true);
          document.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.target &&
                e.target.type === 'password') grab();
          }, true);
        }
        const capture = window.__glassLoginCapture || null;
        window.__glassLoginCapture = null;
        return JSON.stringify({
          hasPassword: !!document.querySelector('input[type="password"]'),
          capture,
        });
      } catch (e) { return JSON.stringify({ hasPassword: false, capture: null }); }
    })()"#;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    webview
        .eval_with_callback(script, move |result| {
            let text = serde_json::from_str::<String>(&result).unwrap_or(result);
            let _ = tx.send(text);
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(2))
            .unwrap_or_else(|_| "{\"hasPassword\":false,\"capture\":null}".to_string())
    })
    .await
    .map_err(|e| e.to_string())
}

/* Explicit-click autofill only. Credentials are JSON-encoded into a fixed
   script; the result ("filled" / "no-fields") returns via event. */
#[tauri::command]
async fn fill_login(app: tauri::AppHandle, id: String, username: String, password: String) -> Result<(), String> {
    let webview = app
        .get_webview(&tab_label(&id))
        .ok_or_else(|| "tab not found".to_string())?;
    let user_json = serde_json::to_string(&username).map_err(|e| e.to_string())?;
    let pass_json = serde_json::to_string(&password).map_err(|e| e.to_string())?;
    let script = format!(r#"(() => {{
      const user = {user_json}, pass = {pass_json};
      const visible = (el) => el && el.offsetParent !== null && !el.disabled;
      const setVal = (el, v) => {{
        const proto = el.constructor === HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
        el.dispatchEvent(new Event('change', {{ bubbles: true }}));
      }};
      const pw = [...document.querySelectorAll('input[type="password"]')].find(visible);
      if (!pw) return 'no-fields';
      const form = pw.form || document;
      const hint = (el) => ((el.name || '') + ' ' + (el.id || '') + ' ' +
        (el.autocomplete || '') + ' ' + (el.placeholder || '')).toLowerCase();
      const candidates = [...form.querySelectorAll('input')].filter((el) =>
        visible(el) && ['text', 'email', 'tel', ''].includes((el.type || '').toLowerCase()));
      const un = candidates.find((el) => /user|email|login|account/.test(hint(el))) || candidates[0];
      if (un && user) setVal(un, user);
      setVal(pw, pass);
      pw.focus();
      return 'filled';
    }})()"#);
    let emit_app = app.clone();
    webview
        .eval_with_callback(script, move |result| {
            let status = serde_json::from_str::<String>(&result).unwrap_or(result);
            let _ = emit_app.emit_to(
                &owner_window(&id),
                "fill-result",
                TabEvent { id: id.clone(), url: None, title: Some(status), loading: None },
            );
        })
        .map_err(|e| e.to_string())
}

/* Exports (bookmarks HTML / passwords CSV) land in the Downloads folder
   with a fixed, validated filename; returns the full path for display. */
#[tauri::command]
async fn write_export_file(app: tauri::AppHandle, name: String, contents: String) -> Result<String, String> {
    if name.is_empty()
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        || name.contains("..")
    {
        return Err("bad export filename".to_string());
    }
    let dir = default_download_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(&name);
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/* Chrome extensions (experimental). Scans the Chrome Default profile,
   copies enabled ones unpacked into Glass app data; tab webviews load
   them via extensions_path. WebView2 has no extension toolbar/popup UI,
   so content-script/background extensions may work, popup ones may not. */
#[derive(Serialize)]
struct ExtInfo {
    id: String,
    name: String,
    version: String,
    enabled: bool,
    /* v0.9: pages the puzzle-piece menu can open as tabs, because
       WebView2 provides no extension toolbar/popup/side-panel UI.
       Paths are relative to the extension root, opened as
       chrome-extension://<id>/<path>. */
    popup: Option<String>,
    side_panel: Option<String>,
    options: Option<String>,
    /* manifest chrome_url_overrides.newtab: the extension wants to
       replace the browser new-tab page. Glass ignores this (its own
       home page is always used) and says so in Settings. */
    newtab_override: Option<String>,
    manifest_version: Option<i64>,
    permissions: Vec<String>,
    icon: Option<String>, // data: URL read from the extension folder
}

#[derive(Serialize)]
struct ExtScan {
    path: String,
    extensions: Vec<ExtInfo>,
}

fn chrome_extensions_dir() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("Google").join("Chrome").join("User Data")
        .join("Default").join("Extensions"))
}

fn valid_ext_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric())
}

/* Newest version folder of an extension that contains a manifest. */
fn best_version_dir(ext_dir: &Path) -> Option<PathBuf> {
    let mut versions: Vec<PathBuf> = std::fs::read_dir(ext_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.join("manifest.json").is_file())
        .collect();
    versions.sort();
    versions.pop()
}

fn resolve_ext_name(version_dir: &Path, manifest: &serde_json::Value) -> String {
    let raw = manifest.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if let Some(key) = raw.strip_prefix("__MSG_").and_then(|s| s.strip_suffix("__")) {
        let locale = manifest.get("default_locale").and_then(|v| v.as_str()).unwrap_or("en");
        for loc in [locale, "en", "en_US", "de"] {
            let messages = version_dir.join("_locales").join(loc).join("messages.json");
            if let Ok(text) = std::fs::read_to_string(&messages) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                    if let Some(obj) = json.as_object() {
                        for (k, v) in obj {
                            if k.eq_ignore_ascii_case(key) {
                                if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
                                    return msg.to_string();
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if raw.is_empty() { "Unknown extension".to_string() } else { raw }
}

/* A manifest page path is only usable if it is a plain relative path
   inside the extension (no scheme, no leading slash, no traversal). */
fn safe_ext_page(value: Option<&serde_json::Value>) -> Option<String> {
    let path = value?.as_str()?.trim().trim_start_matches('/').to_string();
    if path.is_empty() || path.contains("..") || path.contains('\\') || path.contains(':') {
        return None;
    }
    Some(path)
}

fn manifest_str<'a>(manifest: &'a serde_json::Value, keys: &[&str]) -> Option<&'a serde_json::Value> {
    let mut cur = manifest;
    for key in keys {
        cur = cur.get(key)?;
    }
    Some(cur)
}

/* Icon from manifest "icons" (or action default_icon), largest up to
   128px, returned as a data: URL so the UI needs no file access.
   Capped at 256 KB; anything odd falls back to a letter chip in the UI. */
fn ext_icon_data_url(version_dir: &Path, manifest: &serde_json::Value) -> Option<String> {
    let mut candidates: Vec<(i64, String)> = Vec::new();
    let mut collect = |value: Option<&serde_json::Value>| match value {
        Some(serde_json::Value::String(s)) => candidates.push((48, s.clone())),
        Some(serde_json::Value::Object(map)) => {
            for (size, path) in map {
                if let (Ok(n), Some(p)) = (size.parse::<i64>(), path.as_str()) {
                    candidates.push((n, p.to_string()));
                }
            }
        }
        _ => {}
    };
    collect(manifest.get("icons"));
    collect(manifest_str(manifest, &["action", "default_icon"]));
    collect(manifest_str(manifest, &["browser_action", "default_icon"]));
    candidates.sort_by_key(|(size, _)| if *size <= 128 { *size } else { 128 - (*size - 128) });
    let (_, rel) = candidates.pop()?;
    let rel = safe_ext_page(Some(&serde_json::Value::String(rel)))?;
    let path = version_dir.join(&rel);
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 256 * 1024 {
        return None;
    }
    let mime = match path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("svg") => "image/svg+xml",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ => return None,
    };
    let bytes = std::fs::read(&path).ok()?;
    Some(format!("data:{mime};base64,{}", b64_encode(&bytes)))
}

fn ext_info(id: String, version_dir: &Path, enabled: bool) -> ExtInfo {
    let manifest = std::fs::read_to_string(version_dir.join("manifest.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .unwrap_or(serde_json::Value::Null);
    let popup = safe_ext_page(manifest_str(&manifest, &["action", "default_popup"]))
        .or_else(|| safe_ext_page(manifest_str(&manifest, &["browser_action", "default_popup"])))
        .or_else(|| safe_ext_page(manifest_str(&manifest, &["page_action", "default_popup"])));
    let side_panel = safe_ext_page(manifest_str(&manifest, &["side_panel", "default_path"]));
    let options = safe_ext_page(manifest.get("options_page"))
        .or_else(|| safe_ext_page(manifest_str(&manifest, &["options_ui", "page"])));
    let newtab_override =
        safe_ext_page(manifest_str(&manifest, &["chrome_url_overrides", "newtab"]));
    let mut permissions: Vec<String> = Vec::new();
    for key in ["permissions", "host_permissions"] {
        if let Some(list) = manifest.get(key).and_then(|v| v.as_array()) {
            for item in list {
                if let Some(s) = item.as_str() {
                    permissions.push(s.to_string());
                }
            }
        }
    }
    permissions.truncate(12);
    ExtInfo {
        name: resolve_ext_name(version_dir, &manifest),
        version: manifest.get("version").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        popup,
        side_panel,
        options,
        newtab_override,
        manifest_version: manifest.get("manifest_version").and_then(|v| v.as_i64()),
        permissions,
        icon: ext_icon_data_url(version_dir, &manifest),
        enabled,
        id,
    }
}

#[tauri::command]
async fn scan_chrome_extensions(app: tauri::AppHandle) -> Result<ExtScan, String> {
    let glass_dir = extensions_dir(&app);
    let chrome_dir = chrome_extensions_dir();
    let path = chrome_dir.as_ref().map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "%LOCALAPPDATA%\\Google\\Chrome\\User Data\\Default\\Extensions".to_string());
    let mut extensions = Vec::new();
    if let Some(dir) = chrome_dir {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let id = entry.file_name().to_string_lossy().to_string();
                if !valid_ext_id(&id) || !entry.path().is_dir() { continue; }
                let Some(version_dir) = best_version_dir(&entry.path()) else { continue };
                let enabled = glass_dir.join(&id).join("manifest.json").is_file();
                extensions.push(ext_info(id, &version_dir, enabled));
            }
        }
    }
    /* Extensions enabled in Glass but since removed from Chrome must
       still show in the puzzle menu (they are what actually loads). */
    if let Ok(entries) = std::fs::read_dir(&glass_dir) {
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().to_string();
            if !valid_ext_id(&id) || !entry.path().is_dir() { continue; }
            if extensions.iter().any(|e| e.id == id) { continue; }
            if entry.path().join("manifest.json").is_file() {
                extensions.push(ext_info(id, &entry.path(), true));
            }
        }
    }
    extensions.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(ExtScan { path, extensions })
}

fn copy_dir_capped(src: &Path, dst: &Path, budget: &mut u64) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let meta = std::fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() { continue; }
        if meta.is_dir() {
            copy_dir_capped(&from, &to, budget)?;
        } else {
            *budget = budget.checked_sub(meta.len())
                .ok_or_else(|| "extension is larger than 200 MB, not copied".to_string())?;
            std::fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn set_extension_enabled(app: tauri::AppHandle, id: String, enabled: bool) -> Result<(), String> {
    if !valid_ext_id(&id) {
        return Err("invalid extension id".to_string());
    }
    let dst = extensions_dir(&app).join(&id);
    if !enabled {
        if dst.is_dir() {
            std::fs::remove_dir_all(&dst).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let chrome_dir = chrome_extensions_dir().ok_or("Chrome profile not found")?;
    let src = best_version_dir(&chrome_dir.join(&id))
        .ok_or_else(|| "extension not found in Chrome profile".to_string())?;
    if dst.is_dir() {
        std::fs::remove_dir_all(&dst).map_err(|e| e.to_string())?;
    }
    let mut budget: u64 = 200 * 1024 * 1024;
    copy_dir_capped(&src, &dst, &mut budget)
}

/* ---------- download manager commands (v1.0.5, folder setting v1.0.6) ---------- */

#[tauri::command]
async fn downloads_dir(app: tauri::AppHandle) -> Result<DownloadDirInfo, String> {
    download_dir_info(&app)
}

/* Persist (or with None, clear) the custom download folder. The folder
   must exist and be writable; anything else is refused here so Settings
   can say why, and downloads keep using the previous folder. */
fn apply_download_dir(
    app: &tauri::AppHandle,
    path: Option<String>,
) -> Result<DownloadDirInfo, String> {
    let chosen = match path {
        Some(raw) => {
            // Accept pasted paths with surrounding quotes (Explorer
            // "Copy as path" adds them).
            let cleaned = raw.trim().trim_matches('"').trim().to_string();
            let dir = PathBuf::from(&cleaned);
            if !dir.is_dir() {
                return Err(format!("Folder \"{cleaned}\" does not exist."));
            }
            if !is_writable_dir(&dir) {
                return Err(format!("Folder \"{cleaned}\" is not writable."));
            }
            Some(
                std::fs::canonicalize(&dir)
                    .map(|canonical| {
                        // canonicalize gives a \\?\ verbatim path on
                        // Windows; store/show the plain form instead.
                        let text = canonical.to_string_lossy().to_string();
                        PathBuf::from(
                            text.strip_prefix(r"\\?\")
                                .map(|plain| plain.to_string())
                                .unwrap_or(text),
                        )
                    })
                    .unwrap_or(dir),
            )
        }
        None => None,
    };
    let config = download_config_path(app)?;
    match &chosen {
        Some(dir) => std::fs::write(&config, dir.to_string_lossy().as_bytes())
            .map_err(|e| e.to_string())?,
        None => {
            if config.is_file() {
                std::fs::remove_file(&config).map_err(|e| e.to_string())?;
            }
        }
    }
    if let Some(state) = app.try_state::<DownloadSettings>() {
        if let Ok(mut custom) = state.custom_dir.lock() {
            *custom = chosen;
        }
    }
    download_dir_info(app)
}


#[tauri::command]
async fn set_download_dir(
    app: tauri::AppHandle,
    path: Option<String>,
) -> Result<DownloadDirInfo, String> {
    apply_download_dir(&app, path)
}

/* Native Windows folder picker without a new Tauri plugin: PowerShell +
   WinForms FolderBrowserDialog. The starting folder is passed through
   an environment variable, never interpolated into the script, so a
   path with quotes cannot break or inject into the command.
   Returns None when Brian cancels. */
#[tauri::command]
async fn pick_and_set_download_dir(app: tauri::AppHandle) -> Result<Option<DownloadDirInfo>, String> {
    let initial = effective_download_dir(&app)
        .map(|d| d.to_string_lossy().to_string())
        .unwrap_or_default();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Choose the folder Glass downloads to'
$dialog.ShowNewFolderButton = $true
if ($env:GLASS_INITIAL_FOLDER -and (Test-Path -LiteralPath $env:GLASS_INITIAL_FOLDER)) {
  $dialog.SelectedPath = $env:GLASS_INITIAL_FOLDER
}
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Show()
$owner.BringToFront()
try {
  $result = $dialog.ShowDialog($owner)
  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.WriteLine($dialog.SelectedPath)
  }
} finally {
  $owner.Close()
  $dialog.Dispose()
}
"#;
            let mut ps = std::process::Command::new("powershell.exe");
            let output = no_window(&mut ps)
                .args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script])
                .env("GLASS_INITIAL_FOLDER", initial)
                .output()
                .map_err(|e| format!("could not open folder picker: {e}"))?;
            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    "folder picker failed".to_string()
                } else {
                    format!("folder picker failed: {err}")
                });
            }
            // PowerShell can prepend banner/profile lines or a BOM;
            // the chosen path is the last non-empty line.
            let stdout = String::from_utf8_lossy(&output.stdout);
            let chosen = stdout
                .lines()
                .map(|line| line.trim().trim_start_matches('\u{feff}').trim().trim_matches('"').trim())
                .filter(|line| !line.is_empty())
                .last()
                .unwrap_or("")
                .to_string();
            if chosen.is_empty() {
                return Ok(None);
            }
            if !Path::new(&chosen).is_dir() {
                return Err(format!(
                    "Folder picker returned \"{chosen}\", which is not an existing folder. Type the path in Settings instead."
                ));
            }
            Ok(Some(chosen))
        }
        #[cfg(not(windows))]
        {
            let _ = initial;
            Err("Folder picker needs Windows".to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    match picked {
        Some(path) => apply_download_dir(&app, Some(path)).map(Some),
        None => Ok(None),
    }
}

/* canonicalize() on Windows returns a \\?\ verbatim path, and for
   network shares \\?\UNC\server\share. Explorer wants the plain
   form: C:\... or \\server\share\... */
fn plain_windows_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

/* The exact command line fragment Explorer needs to open the
   containing folder with the file selected. The quotes must wrap
   only the path, not the whole /select, argument: Rust's normal
   arg() quoting produces "/select,C:\path with spaces\file.zip",
   which Explorer cannot parse, so it silently opens the default
   Documents folder instead. That was the v1.1.0 Show in folder
   bug. raw_arg() passes this fragment through untouched. */
fn explorer_select_arg(plain_path: &str) -> String {
    format!("/select,\"{plain_path}\"")
}

#[cfg(test)]
mod explorer_path_tests {
    use super::{explorer_select_arg, plain_windows_path};

    #[test]
    fn strips_verbatim_prefix() {
        assert_eq!(
            plain_windows_path(r"\\?\C:\Users\bribr\Downloads\file.zip"),
            r"C:\Users\bribr\Downloads\file.zip"
        );
    }

    #[test]
    fn strips_verbatim_unc_prefix() {
        assert_eq!(
            plain_windows_path(r"\\?\UNC\nas\share\file.zip"),
            r"\\nas\share\file.zip"
        );
    }

    #[test]
    fn leaves_plain_paths_alone() {
        assert_eq!(
            plain_windows_path(r"D:\My Downloads\file.zip"),
            r"D:\My Downloads\file.zip"
        );
    }

    #[test]
    fn select_arg_quotes_only_the_path() {
        assert_eq!(
            explorer_select_arg(r"C:\Users\bribr\My Downloads\my file.zip"),
            r#"/select,"C:\Users\bribr\My Downloads\my file.zip""#
        );
    }
}

/* Open a downloaded file, or reveal it in Explorer. The path must exist
   and live inside the configured download folder or the Windows
   Downloads folder (history from before a folder change stays openable;
   either folder itself counts, for "open folder" in Settings).
   Anything else is refused, so the UI can never launch arbitrary paths. */
#[tauri::command]
async fn open_download(app: tauri::AppHandle, path: String, reveal: bool) -> Result<(), String> {
    let info = download_dir_info(&app)?;
    let mut roots: Vec<PathBuf> = Vec::new();
    for candidate in [Some(info.path), Some(info.default_path), info.custom_path] {
        if let Some(candidate) = candidate {
            if let Ok(root) = std::fs::canonicalize(&candidate) {
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
        }
    }
    let target = std::fs::canonicalize(&path)
        .map_err(|_| "file no longer exists".to_string())?;
    if !roots.iter().any(|root| target == *root || target.starts_with(root)) {
        return Err("only files in the download folder can be opened".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let plain = plain_windows_path(&target.to_string_lossy());
        let mut cmd = std::process::Command::new("explorer.exe");
        no_window(&mut cmd);
        if reveal && target.is_file() {
            /* raw_arg, not arg: see explorer_select_arg. Normal
               quoting breaks /select, for paths with spaces and
               Explorer falls back to the Documents folder. */
            cmd.raw_arg(explorer_select_arg(&plain));
        } else {
            cmd.arg(&plain);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = reveal;
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/* ---------- updater (v1.1) ----------
   Checks the latest GitHub release of Kezkzi/GLASS and can download
   and launch its setup installer. No HTTP crate: curl.exe ships
   with Windows 10+ and does TLS/redirects; --max-time bounds every
   call. Installing only replaces program files, the app data dir
   (bookmarks, vault, extensions, settings) is never touched. */
#[derive(Clone, Serialize)]
struct UpdateInfo {
    current: String,
    latest: String,
    available: bool,
    asset_url: Option<String>,
    asset_name: Option<String>,
    notes: String,
}

/* "1.10.2" / "v1.10.2-beta" -> (1, 10, 2); missing parts are 0. */
fn version_tuple(version: &str) -> (u64, u64, u64) {
    let mut parts = [0u64; 3];
    for (i, part) in version
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .take(3)
        .enumerate()
    {
        parts[i] = part
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap_or(0);
    }
    (parts[0], parts[1], parts[2])
}

fn run_curl(args: &[&str]) -> Result<Vec<u8>, String> {
    let mut curl = std::process::Command::new("curl.exe");
    let output = no_window(&mut curl)
        .args(args)
        .output()
        .map_err(|e| format!("could not run curl.exe: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("curl.exe failed ({})", output.status)
        } else {
            format!("curl.exe failed: {err}")
        });
    }
    Ok(output.stdout)
}

#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    let _ = app;
    tauri::async_runtime::spawn_blocking(|| {
        let body = run_curl(&[
            "-sS",
            "-L",
            "--fail",
            "--max-time",
            "15",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "User-Agent: Glass",
            "https://api.github.com/repos/Kezkzi/GLASS/releases/latest",
        ])?;
        let json: serde_json::Value =
            serde_json::from_slice(&body).map_err(|e| format!("bad GitHub reply: {e}"))?;
        let latest = json
            .get("tag_name")
            .and_then(|v| v.as_str())
            .map(|tag| tag.trim().trim_start_matches(['v', 'V']).to_string())
            .filter(|tag| !tag.is_empty())
            .ok_or_else(|| "GitHub reply has no release tag".to_string())?;
        let notes = json
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(4000)
            .collect::<String>();
        /* Prefer a setup installer .exe, else any .exe asset. */
        let mut exe_assets: Vec<(String, String)> = Vec::new();
        if let Some(assets) = json.get("assets").and_then(|v| v.as_array()) {
            for asset in assets {
                let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let url = asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if name.to_lowercase().ends_with(".exe") && !url.is_empty() {
                    exe_assets.push((name.to_string(), url.to_string()));
                }
            }
        }
        let chosen = exe_assets
            .iter()
            .find(|(name, _)| name.to_lowercase().contains("setup"))
            .or_else(|| exe_assets.first())
            .cloned();
        let current = env!("CARGO_PKG_VERSION").to_string();
        Ok(UpdateInfo {
            available: version_tuple(&latest) > version_tuple(&current),
            current,
            latest,
            asset_url: chosen.as_ref().map(|(_, url)| url.clone()),
            asset_name: chosen.map(|(name, _)| name),
            notes,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn install_update(
    app: tauri::AppHandle,
    url: String,
    name: String,
) -> Result<(), String> {
    /* Only ever download from this repo's GitHub releases, and only
       ever write a bare .exe filename into the temp update folder. */
    if !url.starts_with("https://github.com/Kezkzi/GLASS/") {
        return Err("update URL is not a Kezkzi/GLASS GitHub release".to_string());
    }
    let filename = Path::new(&name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| {
            s.to_lowercase().ends_with(".exe")
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
        })
        .ok_or_else(|| "bad installer filename".to_string())?;
    let dir = std::env::temp_dir().join("glass-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let destination = dir.join(&filename);
    let download_path = destination.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let target = download_path.to_string_lossy().to_string();
        run_curl(&[
            "-sS",
            "-L",
            "--fail",
            "--max-time",
            "600",
            "-H",
            "User-Agent: Glass",
            "-o",
            &target,
            &url,
        ])?;
        let size = std::fs::metadata(&download_path)
            .map(|m| m.len())
            .unwrap_or(0);
        if size == 0 {
            return Err("downloaded installer is empty".to_string());
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    /* NSIS silent install, detached, then exit so the installer can
       replace the running executable. The short delay lets this
       command reply reach the UI first. */
    let mut installer = std::process::Command::new(&destination);
    no_window(&mut installer)
        .arg("/S")
        .spawn()
        .map_err(|e| format!("could not launch installer: {e}"))?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(800));
        app.exit(0);
    });
    Ok(())
}

/* ---------- multi-window tab tear-out (v1.2) ----------
   Dragging a tab out of its strip (or the tab menu) calls
   move_tab_window with the tab state as JSON. If the cursor is
   over another Glass window, that window gets a "tab-reattach"
   event and the tab lands in its strip. Otherwise a new Glass
   window (label glass2, glass3, ...) opens at the cursor and
   picks the tab up via take_window_handoff on startup. The page
   reloads in the new window; live webview moves are not possible
   with Tauri multiwebview. Each window runs the same UI with its
   own tab strip and session key. */
fn window_handoffs() -> &'static Mutex<HashMap<String, String>> {
    static HANDOFFS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    HANDOFFS.get_or_init(|| Mutex::new(HashMap::new()))
}
static WINDOW_COUNTER: AtomicU64 = AtomicU64::new(1);
/* Serializes tear-out window creation (v1.2.1): two concurrent
   move_tab_window calls creating WebviewWindows at once is a
   crash suspect on repeat tear-out. Held only across the sync
   build below, never across an await. */
fn move_window_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}
/* Next free tear-out label, skipping labels still in use, so a
   label is never reused while its window (or a closing one) exists. */
fn next_window_label(existing: &[String]) -> String {
    loop {
        let n = WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
        let label = format!("glass{n}");
        if !existing.iter().any(|l| l == &label) {
            return label;
        }
    }
}

#[cfg(windows)]
#[repr(C)]
struct WinPoint { x: i32, y: i32 }

#[cfg(windows)]
fn cursor_position() -> Option<(i32, i32)> {
    #[link(name = "user32")]
    extern "system" { fn GetCursorPos(point: *mut WinPoint) -> i32; }
    let mut point = WinPoint { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut point) } != 0 {
        Some((point.x, point.y))
    } else {
        None
    }
}
#[cfg(not(windows))]
fn cursor_position() -> Option<(i32, i32)> { None }

/* Which Glass window is actually on top at the cursor (v1.2.2).
   The old hit test iterated the window HashMap in arbitrary order
   and took the first window whose bounds contained the cursor, so
   with overlapping windows it could pick a covered window, and it
   had no idea whether the visible window at the drop point was
   Glass at all. WindowFromPoint + GetAncestor(GA_ROOT) gives the
   top-level window the user sees at that point; map its HWND back
   to a Glass label. Returns (known, label): known=false means the
   OS could not tell us, fall back to bounds. known=true with
   label=None means the top window there is not Glass (or is the
   source), so no reattach. Coordinates are physical pixels on both
   sides: GetCursorPos and Tauri outer_position/outer_size. */
#[cfg(windows)]
fn topmost_glass_window(
    app: &tauri::AppHandle,
    cx: i32,
    cy: i32,
) -> (bool, Option<String>) {
    #[link(name = "user32")]
    extern "system" {
        fn WindowFromPoint(point: WinPoint) -> *mut std::ffi::c_void;
        fn GetAncestor(
            hwnd: *mut std::ffi::c_void,
            flags: u32,
        ) -> *mut std::ffi::c_void;
    }
    const GA_ROOT: u32 = 2;
    let root = unsafe {
        let hit = WindowFromPoint(WinPoint { x: cx, y: cy });
        if hit.is_null() { hit } else { GetAncestor(hit, GA_ROOT) }
    };
    if root.is_null() {
        return (false, None);
    }
    for label in registered_window_labels() {
        let hwnd = app
            .get_webview_window(&label)
            .and_then(|window| window.hwnd().ok())
            .or_else(|| {
                app.get_window(&label)
                    .and_then(|window| window.hwnd().ok())
            });
        if let Some(hwnd) = hwnd {
            if hwnd.0 as usize == root as usize {
                return (true, Some(label));
            }
        }
    }
    (true, None)
}
#[cfg(not(windows))]
fn topmost_glass_window(
    _app: &tauri::AppHandle,
    _cx: i32,
    _cy: i32,
) -> (bool, Option<String>) {
    (false, None)
}

/* Pure reattach decision (v1.2.2, unit-tested). windows is
   (label, x, y, width, height) in physical pixels. A known topmost
   window decides alone: reattach only if it is another Glass
   window. Unknown topmost falls back to bounds, preferring "main"
   (the usual reattach home), then the smallest containing window. */
fn pick_reattach_target(
    windows: &[(String, i32, i32, i32, i32)],
    source_label: &str,
    cx: i32,
    cy: i32,
    topmost_known: bool,
    topmost_label: Option<&str>,
) -> Option<String> {
    if topmost_known {
        return match topmost_label {
            Some(label) if label != source_label
                && windows.iter().any(|(l, ..)| l == label) =>
            {
                Some(label.to_string())
            }
            _ => None,
        };
    }
    let mut containing: Vec<&(String, i32, i32, i32, i32)> = windows
        .iter()
        .filter(|(label, x, y, w, h)| {
            label != source_label
                && cx >= *x && cy >= *y
                && cx < x + w && cy < y + h
        })
        .collect();
    containing.sort_by(|a, b| {
        let rank = |l: &str| if l == "main" { 0 } else { 1 };
        rank(&a.0)
            .cmp(&rank(&b.0))
            .then_with(|| (a.3 as i64 * a.4 as i64).cmp(&(b.3 as i64 * b.4 as i64)))
            .then_with(|| a.0.cmp(&b.0))
    });
    containing.first().map(|w| w.0.clone())
}

/* Pure pick for the menu fallback "Move tab to other window":
   main first when coming from a tear-out window, else the
   lowest-numbered other Glass window. */
fn pick_other_window(labels: &[String], source_label: &str) -> Option<String> {
    let mut others: Vec<&String> =
        labels.iter().filter(|l| l.as_str() != source_label).collect();
    others.sort_by(|a, b| {
        let rank = |l: &str| if l == "main" { 0 } else { 1 };
        rank(a).cmp(&rank(b)).then_with(|| a.cmp(b))
    });
    others.first().map(|l| l.to_string())
}

/* v1.2.3 reattach diagnostics: append-only log in app data so a
   failed pop-in can be diagnosed from Brian's machine instead of
   guessing. Capped: past 256 KiB it restarts. */
fn reattach_debug(app: &tauri::AppHandle, line: &str) {
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("reattach-debug.log");
        if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > 256 * 1024 {
            let _ = std::fs::write(&path, "");
        }
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs()).unwrap_or(0);
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{secs} {line}");
        }
    }
}
#[tauri::command]
async fn log_reattach_debug(app: tauri::AppHandle, message: String) {
    reattach_debug(&app, &format!("js {message}"));
    glass_log(&app, "tearout", "info", &message);
}

/* Simplified reattach decision (v1.2.3, unit-tested). Brian's
   v1.2.2 pop-in still failed: the source window overlaps the
   target and stays topmost at the cursor, so the strict
   topmost/bounds test said no. New rule: a drop outside the
   strip from a tear-out window always reattaches to the other
   window (main preferred). From main, reattach when the cursor
   is over/near (96 px margin) another window or outside main
   bounds entirely while another window exists; inside main
   bounds is a plain tear-out to a new window. */
fn pick_reattach_simple(
    windows: &[(String, i32, i32, i32, i32)],
    source_label: &str,
    cx: i32,
    cy: i32,
) -> Option<String> {
    let labels: Vec<String> = windows.iter().map(|w| w.0.clone()).collect();
    let other = pick_other_window(&labels, source_label)?;
    if source_label != "main" {
        return Some(other);
    }
    let inside = |w: &(String, i32, i32, i32, i32), margin: i32| {
        cx >= w.1 - margin && cy >= w.2 - margin
            && cx < w.1 + w.3 + margin && cy < w.2 + w.4 + margin
    };
    if windows.iter().any(|w| w.0 != source_label && inside(w, 96)) {
        return Some(other);
    }
    let source = windows.iter().find(|w| w.0 == source_label);
    match source {
        Some(w) if !inside(w, 0) => Some(other),
        _ => None,
    }
}

/* Registry-backed reattach decision (v1.2.4, unit-tested).
   Bounds may be empty when neither window getter resolves a label
   (Brian's log: windows=[] bounds=[] on every move). The registry
   still knows main + glass2 exist, so: from a popped-out window,
   always pop in to the other window (main preferred). From main
   with allow_new=false (single tab, cannot tear out), pop in to
   the other window too. From main with allow_new=true and no
   usable bounds, return None so a plain tear-out still opens a
   new window instead of wrongly reattaching. */
fn pick_reattach_with_registry(
    bounds: &[(String, i32, i32, i32, i32)],
    registry_labels: &[String],
    source_label: &str,
    cx: i32,
    cy: i32,
    topmost_known: bool,
    topmost_label: Option<&str>,
    allow_new: bool,
) -> Option<String> {
    pick_reattach_target(bounds, source_label, cx, cy, topmost_known, topmost_label)
        .or_else(|| pick_reattach_simple(bounds, source_label, cx, cy))
        .or_else(|| {
            if source_label != "main" || !allow_new {
                pick_other_window(registry_labels, source_label)
            } else {
                None
            }
        })
}

/* Async command on purpose: creating a webview window inside a
   synchronous command deadlocks on Windows (Tauri docs). Returns
   "reattach:<label>", "new:<label>", or "none:<reason>" where
   reason is "no-target" (no other Glass window under the cursor)
   or "no-other" (menu fallback, no other Glass window open), so
   the UI can toast why a reattach did not happen (v1.2.2). */
#[tauri::command]
async fn move_tab_window(
    app: tauri::AppHandle,
    tab_json: String,
    source_label: String,
    force_new: Option<bool>,
    target_other: Option<bool>,
    allow_new: Option<bool>,
) -> Result<String, String> {
    /* Self-heal the registry: main always exists, and the source
       window calling us obviously exists, even if a registration
       was missed. Enumeration is logged for diagnosis only, never
       trusted (it returned [] on Brian's machine, v1.2.3 log). */
    register_window_label("main");
    register_window_label(&source_label);
    let registry = registered_window_labels();
    let cursor = cursor_position();
    reattach_debug(&app, &format!(
        "move source={source_label} force_new={:?} target_other={:?} allow_new={:?} cursor={cursor:?} registry={registry:?} enum_webview_windows={:?} enum_windows={:?}",
        force_new, target_other, allow_new,
        app.webview_windows().keys().collect::<Vec<_>>(),
        app.windows().keys().collect::<Vec<_>>()));
    let send_to = |label: &str| -> Result<String, String> {
        let result = app.emit_to(label, "tab-reattach", tab_json.clone());
        reattach_debug(&app, &format!("emit tab-reattach to={label} result={result:?}"));
        result.map_err(|e| e.to_string())?;
        focus_registered_window(&app, label);
        Ok(format!("reattach:{label}"))
    };
    if target_other.unwrap_or(false) {
        return match pick_other_window(&registry, &source_label) {
            Some(label) => send_to(&label),
            None => { reattach_debug(&app, "menu other: none"); Ok("none:no-other".to_string()) }
        };
    }
    if !force_new.unwrap_or(false) {
        let bounds: Vec<(String, i32, i32, i32, i32)> = registry
            .iter()
            .filter_map(|label| {
                let (x, y, w, h) = registered_window_bounds(&app, label)?;
                Some((label.clone(), x, y, w, h))
            })
            .collect();
        let (cx, cy) = cursor.unwrap_or((i32::MIN / 2, i32::MIN / 2));
        let (known, topmost) = if cursor.is_some() {
            topmost_glass_window(&app, cx, cy)
        } else { (false, None) };
        reattach_debug(&app, &format!(
            "bounds={bounds:?} topmost_known={known} topmost={topmost:?}"));
        /* Strict pick, simplified pick, then registry fallback
           for when bounds are empty (see v1.2.4 registry note). */
        let label = pick_reattach_with_registry(
            &bounds, &registry, &source_label, cx, cy, known,
            topmost.as_deref(), allow_new.unwrap_or(true));
        reattach_debug(&app, &format!("picked={label:?}"));
        if let Some(label) = label {
            return send_to(&label);
        }
    }
    if !allow_new.unwrap_or(true) {
        reattach_debug(&app, "outcome none:no-target");
        return Ok("none:no-target".to_string());
    }
    let _move_guard = move_window_lock().lock()
        .map_err(|_| "move state poisoned".to_string())?;
    let label = next_window_label(&registered_window_labels());
    if let Ok(mut handoffs) = window_handoffs().lock() {
        handoffs.insert(label.clone(), tab_json);
    }
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        WebviewUrl::App("index.html".into()),
    )
    .title("Glass")
    .inner_size(1200.0, 850.0)
    .min_inner_size(900.0, 600.0)
    .decorations(false)
    .transparent(true)
    .browser_extensions_enabled(true)
    .disable_drag_drop_handler();
    if let Some((cx, cy)) = cursor_position() {
        builder = builder.position((cx - 120).max(0) as f64, (cy - 20).max(0) as f64);
    } else {
        builder = builder.center();
    }
    let window = match builder.build() {
        Ok(window) => window,
        Err(e) => {
            // No orphan handoff for a window that never opened.
            if let Ok(mut handoffs) = window_handoffs().lock() {
                handoffs.remove(&label);
            }
            return Err(e.to_string());
        }
    };
    register_window_label(&label);
    let _ = window.set_background_color(Some(tauri::window::Color(24, 24, 27, 255)));
    let _ = window.set_focus();
    reattach_debug(&app, &format!(
        "outcome new:{label} registry={:?}", registered_window_labels()));
    Ok(format!("new:{label}"))
}

#[tauri::command]
async fn take_window_handoff(label: String) -> Result<Option<String>, String> {
    let mut handoffs = window_handoffs().lock()
        .map_err(|_| "handoff state poisoned".to_string())?;
    Ok(handoffs.remove(&label))
}

pub fn run() {
    tauri::Builder::default()
        .manage(DownloadSettings::default())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                unregister_window_label(window.label());
            }
        })
        .setup(|app| {
            // Restore the custom download folder before any tab can
            // download, independent of the Settings UI loading.
            let handle = app.handle().clone();
            if let Some(state) = handle.try_state::<DownloadSettings>() {
                if let Ok(mut custom) = state.custom_dir.lock() {
                    *custom = load_download_setting(&handle);
                }
            }
            /* Taskbar-restore black flash (v1.1): dark grey window
               background, so the frame Windows repaints before the
               webviews come back matches the Glass UI instead of
               flashing black/white. Guarded: failure is cosmetic. */
            register_window_label("main");
            glass_log(&handle, "startup", "info", &format!("Glass v{} started, registry={:?}", env!("CARGO_PKG_VERSION"), registered_window_labels()));
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window
                    .set_background_color(Some(tauri::window::Color(24, 24, 27, 255)));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            create_tab,
            navigate_tab,
            close_tab,
            show_tab,
            set_tab_bounds,
            tab_action,
            eval_tab,
            set_zoom,
            capture_snapshot,
            download_control,
            check_update,
            install_update,
            set_acrylic,
            get_tab_color,
            vault_save,
            vault_load,
            vault_status,
            vault_unlock,
            vault_lock,
            vault_touch,
            vault_set_autolock,
            vault_confirm,
            vault_set_master,
            poll_login_capture,
            move_tab_window,
            close_glass_window,
            log_reattach_debug,
            log_error,
            read_error_log,
            clear_error_log,
            take_window_handoff,
            fill_login,
            write_export_file,
            scan_chrome_extensions,
            set_extension_enabled,
            downloads_dir,
            set_download_dir,
            pick_and_set_download_dir,
            open_download
        ])
        .run(tauri::generate_context!())
        .expect("error while running Glass");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_redaction_strips_secrets() {
        assert!(!redact_log_text("password=hunter2 ok").contains("hunter2"));
        assert!(!redact_log_text("Authorization: Bearer abc123").contains("abc123"));
        assert!(!redact_log_text("open https://user:pw@example.com/x?token=abc").contains("pw@"));
        assert!(!redact_log_text("open https://example.com/x?token=abc").contains("abc"));
        assert_eq!(redact_log_text("mail brian@example.com"), "mail b***@example.com");
        assert_eq!(log_category("vault"), "vault");
        assert_eq!(log_category("nonsense"), "errors");
    }

    #[test]
    fn updater_compare_never_downgrades() {
        // Item 21: current 1.1.1 vs latest release 1.0.10 is not an update.
        assert!(version_tuple("1.0.10") < version_tuple("1.1.1"));
        assert!(version_tuple("v1.2.0") > version_tuple("1.1.1"));
        assert_eq!(version_tuple("1.2"), version_tuple("1.2.0"));
    }

    #[test]
    fn owner_window_routing() {
        assert_eq!(owner_window("main_3"), "main");
        assert_eq!(owner_window("glass2_7"), "glass2");
        assert_eq!(owner_window("5"), "main");
    }

    #[test]
    fn window_labels_never_collide() {
        // Repeat tear-out: labels keep increasing and skip in-use ones.
        let a = next_window_label(&[]);
        let b = next_window_label(&[a.clone()]);
        assert_ne!(a, b);
        assert!(a.starts_with("glass") && b.starts_with("glass"));
    }

    #[test]
    fn reattach_topmost_window_decides() {
        // Overlapping main + glass2, cursor inside both bounds.
        let wins = vec![
            ("main".to_string(), 0, 0, 1200, 850),
            ("glass2".to_string(), 200, 200, 1200, 850),
        ];
        // Dragging from glass2 onto visible main strip: reattach main.
        assert_eq!(
            pick_reattach_target(&wins, "glass2", 300, 50, true, Some("main")),
            Some("main".to_string())
        );
        // Top window at cursor is the source itself: no reattach,
        // even though main bounds also contain the point.
        assert_eq!(
            pick_reattach_target(&wins, "glass2", 300, 300, true, Some("glass2")),
            None
        );
        // Top window is some other app: no reattach.
        assert_eq!(
            pick_reattach_target(&wins, "glass2", 300, 50, true, None),
            None
        );
        // Unknown topmost: bounds fallback prefers main.
        assert_eq!(
            pick_reattach_target(&wins, "glass2", 300, 300, false, None),
            Some("main".to_string())
        );
        // Cursor outside every other window: none.
        assert_eq!(
            pick_reattach_target(&wins, "glass2", 5000, 5000, false, None),
            None
        );
        // From main onto glass2.
        assert_eq!(
            pick_reattach_target(&wins, "main", 1300, 900, true, Some("glass2")),
            Some("glass2".to_string())
        );
    }

    #[test]
    fn other_window_menu_pick() {
        let labels = vec![
            "glass3".to_string(),
            "main".to_string(),
            "glass2".to_string(),
        ];
        assert_eq!(
            pick_other_window(&labels, "glass2"),
            Some("main".to_string())
        );
        assert_eq!(
            pick_other_window(&labels, "main"),
            Some("glass2".to_string())
        );
        assert_eq!(pick_other_window(&["main".to_string()], "main"), None);
    }

    #[test]
    fn reattach_simple_tearout_always_pops_in() {
        let wins = vec![
            ("main".to_string(), 0, 0, 1400, 900),
            ("glass2".to_string(), 200, 200, 1200, 850),
        ];
        // Source overlaps target and is topmost: still pops in.
        assert_eq!(pick_reattach_simple(&wins, "glass2", 300, 300), Some("main".to_string()));
        // From main inside main, far from glass2: plain tear-out.
        assert_eq!(pick_reattach_simple(&wins, "main", 50, 50), None);
        // From main over glass2 area: reattach there.
        assert_eq!(pick_reattach_simple(&wins, "main", 500, 500), Some("glass2".to_string()));
        // From main outside main bounds, other exists: reattach.
        assert_eq!(pick_reattach_simple(&wins, "main", 2000, 500), Some("glass2".to_string()));
        // No other window: none.
        assert_eq!(pick_reattach_simple(&wins[..1], "main", 2000, 500), None);
    }

    #[test]
    fn window_registry_insert_remove() {
        let mut labels: Vec<String> = Vec::new();
        assert!(registry_insert(&mut labels, "main"));
        assert!(registry_insert(&mut labels, "glass2"));
        // Duplicate registration is a no-op (self-heal in move).
        assert!(!registry_insert(&mut labels, "main"));
        assert_eq!(labels, vec!["main".to_string(), "glass2".to_string()]);
        assert!(registry_remove(&mut labels, "glass2"));
        assert!(!registry_remove(&mut labels, "glass2"));
        assert_eq!(labels, vec!["main".to_string()]);
    }

    #[test]
    fn reattach_registry_fallback_empty_bounds() {
        // Brian's v1.2.3 log exactly: windows=[] bounds=[] and
        // pop-in from glass2 picked None every time. With the
        // registry populated it must pick main.
        let registry = vec!["main".to_string(), "glass2".to_string()];
        assert_eq!(
            pick_reattach_with_registry(
                &[], &registry, "glass2", 618, 108, true, None, false),
            Some("main".to_string())
        );
        // Menu fallback uses the same registry.
        assert_eq!(
            pick_other_window(&registry, "glass2"),
            Some("main".to_string())
        );
        // From main, single tab (allow_new=false): pop in to glass2.
        assert_eq!(
            pick_reattach_with_registry(
                &[], &registry, "main", 1579, 397, true, None, false),
            Some("glass2".to_string())
        );
        // From main with tabs to spare and no bounds: tear out new,
        // do not wrongly reattach.
        assert_eq!(
            pick_reattach_with_registry(
                &[], &registry, "main", 808, 449, true, None, true),
            None
        );
        // No other window in registry: none.
        assert_eq!(
            pick_reattach_with_registry(
                &[], &["main".to_string()], "main", 0, 0, false, None, false),
            None
        );
    }

    #[test]
    fn auto_close_only_popped_out_windows() {
        // v1.2.5: empty tear-out windows close, main never does.
        assert!(should_auto_close_window("glass2"));
        assert!(should_auto_close_window("glass17"));
        assert!(!should_auto_close_window("main"));
        assert!(!should_auto_close_window("glass"));
        assert!(!should_auto_close_window("glass2x"));
        assert!(!should_auto_close_window("tab-glass2_1"));
        assert!(!should_auto_close_window(""));
    }

    #[test]
    fn vault_master_roundtrip() {
        let plain = "[{\"name\":\"x\",\"password\":\"secret\"}]";
        let envelope = vault_encrypt_inner(plain, "correct horse battery").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&envelope).unwrap();
        let (out, _key) = vault_decrypt_inner(&parsed, "correct horse battery").unwrap();
        assert_eq!(out, plain);
        assert!(vault_decrypt_inner(&parsed, "wrong password").is_err());
        assert!(!envelope.contains("secret"));
    }
}
