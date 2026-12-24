use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl,
};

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

/* Download manager (v1.0.5). Tauri's on_download hook (verified on
   docs.rs, tauri 2.13: WebviewBuilder::on_download) reports
   Requested { url, destination: &mut PathBuf } and
   Finished { url, path: Option<PathBuf>, success }. There is no
   progress/total in that API, so progress is the growing file size
   polled from disk; the UI shows bytes so far, not a fake percent. */
#[derive(Clone, Serialize)]
struct DownloadPayload {
    id: String, // destination path, unique per download
    filename: String,
    path: String,
    folder: String,
    url: String,
    status: String, // started | progress | done | failed
    size: Option<u64>,
}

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
    let _ = app.emit_to("main", "download-event", payload);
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
    // Only the main UI webview listens; remote tab webviews get no IPC permissions.
    let _ = app.emit_to("main", event, payload);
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
   Ctrl+Shift+T, F5, zoom) are left to WebView2/the page. */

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
fn install_page_hotkeys(app: &tauri::AppHandle, webview: &tauri::webview::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
        COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    };
    use webview2_com::AcceleratorKeyPressedEventHandler;

    let emit_app = app.clone();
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
                let _ = emit_app.emit_to("main", "glass-hotkey", action);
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
fn install_page_hotkeys(_app: &tauri::AppHandle, _webview: &tauri::webview::Webview) {
    // Glass targets Windows/WebView2; other platforms keep the UI
    // keydown handler only.
}

#[tauri::command]
async fn create_tab(
    app: tauri::AppHandle,
    id: String,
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
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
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
            let _ = new_app.emit_to("main", "tab-new-window", url.to_string());
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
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
                    emit_download(&dl_app, DownloadPayload {
                        id: path.clone(),
                        filename: filename.clone(),
                        path: path.clone(),
                        folder: folder.clone(),
                        url: url.to_string(),
                        status: "started".to_string(),
                        size: None,
                    });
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
                                emit_download(&watch_app, DownloadPayload {
                                    id: path.clone(),
                                    filename: filename.clone(),
                                    path: path.clone(),
                                    folder: folder.clone(),
                                    url: url.to_string(),
                                    status: "progress".to_string(),
                                    size,
                                });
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
                    emit_download(&dl_app, DownloadPayload {
                        id: if final_path.is_empty() { url.to_string() } else { final_path.clone() },
                        filename,
                        folder: Path::new(&final_path).parent()
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_default(),
                        path: final_path,
                        url: url.to_string(),
                        status: if success { "done" } else { "failed" }.to_string(),
                        size,
                    });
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
    install_page_hotkeys(&app, &webview);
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
async fn show_tab(app: tauri::AppHandle, id: Option<String>, focus: Option<bool>) -> Result<(), String> {
    for (label, webview) in app.webviews() {
        if label.starts_with("tab-") {
            let is_active = id
                .as_ref()
                .map(|active| label == tab_label(active))
                .unwrap_or(false);
            if is_active {
                let _ = webview.show();
                // Focus only when the UI explicitly asks. Always focusing
                // here stole the keyboard from the address bar whenever an
                // overlay (autocomplete) closed and the page was re-shown.
                if focus.unwrap_or(false) {
                    let _ = webview.set_focus();
                }
            } else {
                let _ = webview.hide();
            }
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

#[tauri::command]
async fn set_acrylic(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    // Acrylic is OFF by default: window-vibrancy documents that apply_acrylic
    // has bad performance when dragging/resizing on Windows 10 v1903+, which
    // is exactly the multi-second drag lag Brian reported. The settings
    // toggle can turn it back on live.
    #[cfg(windows)]
    {
        if let Some(window) = app.get_webview_window("main") {
            if enabled {
                let _ = window_vibrancy::apply_acrylic(&window, Some((16, 16, 22, 110)));
            } else {
                let _ = window_vibrancy::clear_acrylic(&window);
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
                "main",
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

#[tauri::command]
async fn vault_save(app: tauri::AppHandle, data: String) -> Result<(), String> {
    let encrypted = dpapi(data.as_bytes(), true)?;
    std::fs::write(vault_path(&app)?, b64_encode(&encrypted)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn vault_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = vault_path(&app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let encoded = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let decrypted = dpapi(&b64_decode(&encoded)?, false)?;
    String::from_utf8(decrypted).map(Some).map_err(|_| "vault is corrupted".to_string())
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
                "main",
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
            let output = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-STA", "-Command", script])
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
        /* canonicalize gives a \\?\ verbatim path; Explorer is happier
           with the plain form. */
        let plain = target.to_string_lossy()
            .strip_prefix(r"\\?\").map(|s| s.to_string())
            .unwrap_or_else(|| target.to_string_lossy().to_string());
        let mut cmd = std::process::Command::new("explorer.exe");
        if reveal && target.is_file() {
            cmd.arg(format!("/select,{plain}"));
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

pub fn run() {
    tauri::Builder::default()
        .manage(DownloadSettings::default())
        .setup(|app| {
            // Restore the custom download folder before any tab can
            // download, independent of the Settings UI loading.
            let handle = app.handle().clone();
            if let Some(state) = handle.try_state::<DownloadSettings>() {
                if let Ok(mut custom) = state.custom_dir.lock() {
                    *custom = load_download_setting(&handle);
                }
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
            set_acrylic,
            get_tab_color,
            vault_save,
            vault_load,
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
