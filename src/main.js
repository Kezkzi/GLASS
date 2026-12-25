"use strict";
const T = window.__TAURI__;
const invokeBase = T ? T.core.invoke : async () => { throw new Error("Tauri API missing"); };
const listen = T ? T.event.listen : async () => () => {};
const appWindow = T ? T.window.getCurrentWindow() : null;
/* v1.2 multi-window: main window label "main", tear-out windows
   "glass2", "glass3", ... Tab ids carry the label as prefix so
   Rust routes events to the owning window. */
const WIN_LABEL = (appWindow && appWindow.label) || "main";
const IS_MAIN_WINDOW = WIN_LABEL === "main";
const SESSION_KEY = IS_MAIN_WINDOW ? "glass.session" : "glass.session." + WIN_LABEL;

/* ---------- v1.3 error log ----------
   glass://log (Settings button too) shows one timestamped log for
   every major function, persisted in app data by Rust, copyable
   in one click so Brian can send it from any device. Redaction
   runs here and again in Rust: no password/token values, no URL
   credentials or query strings, email local parts masked. Vault
   logging uses hosts and counts only, never usernames/passwords. */
/* PURE-LOG-START (no DOM, unit-tested in node) */
const LOG_CATEGORIES = ["startup", "session", "tabs", "tearout", "downloads",
  "updater", "vault", "extensions", "fullscreen", "zoom", "translate",
  "hotkeys", "errors", "rust"];
function redactLogText(raw) {
  let text = String(raw == null ? "" : raw).replace(/[\r\n]+/g, " ");
  text = text.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
  text = text.replace(/\b(password|passwd|pwd|master|token|secret|authorization|api[_-]?key|cookie|session_id)\b(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    (m, key, sep) => key + sep + "[redacted]");
  text = text.split(" ").map((word) => {
    if (word.includes("://")) {
      let w = word.replace(/^(\w[\w+.-]*:\/\/)[^/@\s]+@/, "$1[redacted]@");
      const q = w.search(/[?#]/);
      if (q >= 0) w = w.slice(0, q) + "?[redacted]";
      return w;
    }
    const mail = word.match(/^([^@\s])[^@\s]*@([^@\s]+\.[^@\s]+)$/);
    if (mail) return mail[1] + "***@" + mail[2];
    return word;
  }).join(" ");
  return text.slice(0, 2000);
}
function logCategoryForCommand(cmd) {
  const map = {
    create_tab: "tabs", navigate_tab: "tabs", close_tab: "tabs",
    tab_action: "tabs", show_tab: "tabs", set_tab_bounds: "tabs",
    capture_snapshot: "tabs", get_tab_color: "tabs", eval_tab: "translate",
    move_tab_window: "tearout", close_glass_window: "tearout",
    take_window_handoff: "tearout", log_reattach_debug: "tearout",
    download_control: "downloads", downloads_dir: "downloads",
    set_download_dir: "downloads", pick_and_set_download_dir: "downloads",
    open_download: "downloads", write_export_file: "downloads",
    check_update: "updater", install_update: "updater",
    vault_save: "vault", vault_load: "vault", vault_status: "vault",
    vault_unlock: "vault", vault_lock: "vault", vault_confirm: "vault",
    vault_set_master: "vault", poll_login_capture: "vault",
    fill_login: "vault",
    scan_chrome_extensions: "extensions",
    set_extension_enabled: "extensions",
    set_zoom: "zoom", set_acrylic: "startup",
  };
  return map[cmd] || "rust";
}
/* Commands too chatty to log on success (bounds, visibility,
   colour, polling). Failures of these still log. */
const LOG_QUIET_OK = new Set(["set_tab_bounds", "show_tab", "get_tab_color",
  "capture_snapshot", "poll_login_capture", "vault_touch",
  "vault_set_autolock", "log_error", "read_error_log"]);
function filterLogText(text, category, query) {
  const q = String(query || "").trim().toLowerCase();
  return String(text || "").split("\n").filter((line) => {
    if (category && category !== "all" && !line.includes("[" + category + "]")) return false;
    if (q && !line.toLowerCase().includes(q)) return false;
    return true;
  }).join("\n");
}
/* PURE-LOG-END */
const rawInvoke = invokeBase;
function glog(category, message, level) {
  const cat = LOG_CATEGORIES.includes(category) ? category : "errors";
  try {
    rawInvoke("log_error", { category: cat, level: level || "info",
      message: WIN_LABEL + " " + redactLogText(message) }).catch(() => {});
  } catch {}
}
/* Every Rust command failure lands in the log with its category;
   major commands also log success. The original invoke binding
   above is shadowed by this wrapper for all call sites below. */
const invokeLogged = async (cmd, args) => {
  try {
    const result = await rawInvoke(cmd, args);
    if (!LOG_QUIET_OK.has(cmd) && cmd !== "log_error")
      glog(logCategoryForCommand(cmd), cmd + " ok");
    return result;
  } catch (e) {
    glog(logCategoryForCommand(cmd), cmd + " failed: " + e, "error");
    throw e;
  }
};
window.addEventListener("error", (e) => {
  glog("errors", "uncaught JS error: " + (e.message || e.error || "unknown") +
    (e.filename ? " at " + String(e.filename).split("/").pop() + ":" + e.lineno : ""), "error");
});
const invoke = invokeLogged;
window.addEventListener("unhandledrejection", (e) => {
  glog("errors", "unhandled promise rejection: " + (e.reason && e.reason.message ? e.reason.message : e.reason), "error");
});

const $ = (id) => document.getElementById(id);
const tabsEl = $("tabs"), bookmarksEl = $("bookmarks"), barEl = $("bookmarks-bar"), addressEl = $("address");
const homeEl = $("home"), contentEl = $("content"), statusEl = $("status"), menuEl = $("menu");
/* Address-bar edit guard (v0.7): once Brian clicks the URL bar and types,
   page events (YouTube SPA fires tab-url/title/loading constantly) must
   never overwrite his text or selection. addressDirty is set on the first
   input event and cleared only on submit, Esc, blur-revert or an explicit
   tab switch/new tab he initiated. renderAddress() checks it, and the
   overlay show/hide dance restores focus+selection if hiding the page
   webview stole it. */
let addressDirty = false;

/* ---------- home shortcuts (v1.0.10, customizable) ----------
   Stored in localStorage glass.shortcuts as [{name, url}], so they
   survive updates (same storage as settings/bookmarks). Missing or
   corrupt storage falls back to the defaults; an explicitly emptied
   list stays empty. Right-click a tile to edit/remove, the + tile
   adds, drag reorders, Settings can reset to the defaults. */
/* PURE-SHORTCUTS-START (no DOM, unit-tested in node) */
const SHORTCUT_MAX = 24;
const DEFAULT_SHORTCUTS = [
  { name: "YouTube", url: "https://www.youtube.com" },
  { name: "TradingView", url: "https://www.tradingview.com" },
  { name: "FOM", url: "https://oc-digital.de" },
  { name: "GitHub", url: "https://github.com" },
  { name: "Reddit", url: "https://www.reddit.com" },
  { name: "Muse", url: "https://muse.ai" },
];
/* Validate a user-typed shortcut address. Returns the URL string to
   store, or null to reject. A missing scheme gets https:// (http://
   for localhost); anything that is not http/https is rejected,
   including javascript:, data: and file:, so a tile can never run
   script or open local files. Credentials in the URL are rejected. */
function normalizeShortcutUrl(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 2048 || /\s/.test(text)) return null;
  let candidate = text;
  const scheme = candidate.match(/^([a-z][a-z0-9+.-]*):/i);
  if (candidate.startsWith("//")) {
    candidate = "https:" + candidate;
  } else if (scheme && !/^\d+$/.test(candidate.slice(scheme[0].length).split(/[/?#]/)[0])) {
    /* A real scheme. host:port (localhost:3000) is handled below. */
    const name = scheme[1].toLowerCase();
    if (name !== "http" && name !== "https") return null;
    if (!/^https?:\/\//i.test(candidate)) return null;
  } else {
    const hostPart = candidate.split(/[/?#]/)[0].toLowerCase();
    const local = hostPart === "localhost" || hostPart.startsWith("localhost:") ||
      hostPart === "127.0.0.1" || hostPart.startsWith("127.0.0.1:");
    candidate = (local ? "http://" : "https://") + candidate;
  }
  let parsed;
  try { parsed = new URL(candidate); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || (host !== "localhost" && !host.includes("."))) return null;
  return candidate;
}
function normalizeShortcut(entry) {
  /* Accepts {name, url} and the old [name, url] pair shape. */
  let name = "", url = "";
  if (Array.isArray(entry)) { name = entry[0]; url = entry[1]; }
  else if (entry && typeof entry === "object") { name = entry.name; url = entry.url; }
  else return null;
  const cleanUrl = normalizeShortcutUrl(url);
  if (!cleanUrl) return null;
  let cleanName = String(name || "").trim().slice(0, 48);
  if (!cleanName) {
    try { cleanName = new URL(cleanUrl).hostname.replace(/^www\./, ""); }
    catch { cleanName = cleanUrl; }
  }
  return { name: cleanName, url: cleanUrl };
}
function deserializeShortcuts(raw) {
  if (!Array.isArray(raw))
    return DEFAULT_SHORTCUTS.map((s) => ({ name: s.name, url: s.url }));
  return raw.map(normalizeShortcut).filter(Boolean).slice(0, SHORTCUT_MAX);
}
function serializeShortcuts(list) {
  if (!Array.isArray(list)) return [];
  return list.map(normalizeShortcut).filter(Boolean).slice(0, SHORTCUT_MAX);
}
/* Reorder: move the tile at fromIndex to before/after targetIndex.
   Returns a new list; the input is not mutated. Invalid or no-op
   moves return an unchanged copy. */
function moveShortcut(list, fromIndex, targetIndex, after) {
  const out = Array.isArray(list) ? list.slice() : [];
  if (!Number.isInteger(fromIndex) || !Number.isInteger(targetIndex)) return out;
  if (fromIndex < 0 || fromIndex >= out.length ||
      targetIndex < 0 || targetIndex >= out.length ||
      fromIndex === targetIndex) return out;
  const [moved] = out.splice(fromIndex, 1);
  let dest = targetIndex + (after ? 1 : 0);
  if (fromIndex < dest) dest -= 1;
  out.splice(Math.min(Math.max(dest, 0), out.length), 0, moved);
  return out;
}
/* PURE-SHORTCUTS-END */

/* ---------- settings (persisted, applied on startup) ---------- */
const ACCENTS = {
  mono: ["#ffffff", "#8a8a8a"],
  violet: ["#7c5cff", "#00b4d8"], blue: ["#2563eb", "#06b6d4"],
  green: ["#059669", "#84cc16"], orange: ["#ea580c", "#f59e0b"],
  pink: ["#db2777", "#8b5cf6"], red: ["#dc2626", "#f97316"],
};
const ENGINES = {
  duckduckgo: "https://duckduckgo.com/?q=",
  google: "https://www.google.com/search?q=",
  bing: "https://www.bing.com/search?q=",
};
let settings = { acrylic: false, bookmarksBar: true, sidebarWidth: 260, searchEngine: "duckduckgo", accent: "mono", tabColor: true, tabsPosition: "left", downloadDir: "", restoreTabs: true, language: "en", defaultZoom: 1, autoLockSecs: 900 };
try { settings = { ...settings, ...(JSON.parse(localStorage.getItem("glass.settings")) || {}) }; } catch {}
/* v0.4: monochrome theme. A saved colour accent from v0.3 would hide the
   new black/white look, so reset to mono exactly once; the user can pick
   a colour again in Settings afterwards and it will stick. */
if (!settings.themeV4) { settings.accent = "mono"; settings.themeV4 = true; saveSettings(); }
function saveSettings() { localStorage.setItem("glass.settings", JSON.stringify(settings)); }
/* ---------- v1.1 language (EN standard / DE) + zoom helpers ---------- */
/* PURE-I18N-START (no DOM, unit-tested in node) */
const I18N = {
  en: {
    "newTab": "+ New Tab",
    "tabs": "Tabs",
    "bookmarks": "Bookmarks",
    "settings": "Settings",
    "searchAddress": "Search or enter address",
    "searchWeb": "Search the web or type an address",
    "clean": "Clean. Fast. Yours.",
    "recent": "Recent",
    "history": "History",
    "downloads": "Downloads",
    "translate": "Translate page",
    "clear": "Clear",
    "search": "Search",
    "close": "Close",
    "hideSidebar": "Hide sidebar",
    "showSidebar": "Show sidebar",
    "newTabTitle": "New tab (Ctrl+T)",
    "back": "Back",
    "forward": "Forward",
    "reload": "Reload",
    "bookmarkPage": "Bookmark this page (Ctrl+D)",
    "extensionsTitle": "Extensions: open an extension panel",
    "passwordsTitle": "Passwords",
    "minimize": "Minimize",
    "maximize": "Maximize",
    "bookmarksBarTitle": "Bookmarks bar (right-click for folders)",
    "sidebarFoot": "Ctrl+T new · Ctrl+W close · Ctrl+L address<br />Ctrl+D bookmark · Ctrl+Tab switch tab<br />Ctrl+1 to 9 jump to tab (9 = last)<br />Right-click tabs, bookmarks &amp; home tiles for more",
    "closeSettings": "Close settings",
    "updates": "Updates",
    "currentVersion": "Current version:",
    "checkUpdates": "Check for updates",
    "installUpdate": "Install update",
    "language": "Language",
    "languageDesc": "Language of the Glass interface.",
    "defaultZoom": "Default zoom",
    "defaultZoomDesc": "Zoom level new pages start at. The zoom button in the toolbar resets the current page to 100%.",
    "acrylic": "Acrylic glass blur",
    "acrylicDesc": "See-through blur behind the window. Looks great, but makes dragging laggy on Windows 10. Off = smooth dragging.",
    "colourMatching": "Website colour matching",
    "colourMatchingDesc": "The whole browser takes a subtle wash of the website's own colour, strongest on the open tab. Dark websites stay dark.",
    "tabsPosition": "Tabs position",
    "tabsPositionDesc": "Left sidebar, or an aesthetic tab strip on top. The website colour gradient follows either way. Switches live, no restart.",
    "left": "Left",
    "top": "Top",
    "restoreTabs": "Restore tabs on startup",
    "restoreTabsDesc": "Reopen the tabs you had open when Glass closed, also after a PC restart. The tab you were on loads first, the rest reload in the background. Turning this off clears the saved session.",
    "bookmarksBar": "Bookmarks bar",
    "bookmarksBarDesc": "Show the compact bookmarks bar under the address bar.",
    "homeShortcuts": "Home shortcuts",
    "homeShortcutsDesc": "The tiles on the home page are yours: right-click a tile to edit or remove it, use the + tile to add one, drag tiles to reorder. They are saved on this PC and survive updates.",
    "resetShortcuts": "Reset home shortcuts",
    "sidebarWidth": "Sidebar width",
    "searchEngine": "Search engine",
    "searchEngineDesc": "Used when the address bar text is not a website.",
    "accent": "Accent colour",
    "accentDesc": "Monochrome black and white is the default. Colour presets only change the logo and highlights.",
    "dataSection": "Data: Chrome import & export",
    "bookmarksDesc": "Import from Chrome: in Chrome open chrome://bookmarks, three-dot menu, Export bookmarks. Or pick Chrome's profile file named Bookmarks (JSON). Export saves a file Chrome can import, into your Downloads folder.",
    "importBookmarks": "Import bookmarks",
    "exportBookmarks": "Export bookmarks",
    "passwords": "Passwords",
    "passwordsDesc": "In Chrome: Google Password Manager, Settings, Export passwords, save the CSV, then import it here. Saved passwords are encrypted with Windows DPAPI for your user account, never stored as plain text.",
    "importPasswords": "Import passwords",
    "exportPasswords": "Export passwords",
    "fillLogin": "Fill login on this page",
    "managePasswords": "Manage passwords",
    "masterPassword": "Master password",
    "masterDesc": "Optional second lock: the vault is additionally encrypted with Argon2id + AES-256-GCM from your master password, on top of Windows DPAPI. Unlock on startup, auto-lock after inactivity. Showing, copying or exporting a password asks for it again. Honest limit: malware running as you while the vault is unlocked can still read memory or record keys. This stops stolen files and other Windows users, it is not invincible. Windows Hello is not available inside Glass, so the master password is the confirmation.",
    "setMaster": "Set master password",
    "changeMaster": "Change master password",
    "removeMaster": "Remove master password",
    "lockNow": "Lock vault now",
    "autoLock": "Auto-lock",
    "minutes": "minutes",
    "never": "Never",
    "downloadFolder": "Download folder",
    "downloadFolderDesc": "Downloads save to:",
    "downloadFolderDesc2": "Use the download icon top right to see recent downloads, open a file, or show it in its folder. The download badge only appears when something is actually downloading.",
    "pastePath": "Or paste a folder path, e.g. F:\Downloads",
    "changeFolder": "Change folder",
    "applyPath": "Apply path",
    "openFolder": "Open folder",
    "resetDownloads": "Reset to Downloads",
    "extensionsSection": "Extensions (experimental)",
    "extensionsName": "Chrome extensions in Glass",
    "extensionsDesc": "Glass finds extensions installed in your Chrome profile. Turn one on and it is copied into Glass and loaded in new tabs, restart Glass if a tab does not pick it up. To open an extension's control panel, use the puzzle-piece icon top right next to the bookmark star: WebView2 has no extension toolbar, so Glass opens the panel (popup or side panel) as a normal tab instead. Muse controlling a tab this way is experimental: if the panel tab shows an error, screenshot it including the address bar and the status toast at the bottom left, they say exactly what was tried. If an extension redirects to Chrome's new tab page, which does not exist in Glass, the tab becomes the Glass home page and the status toast explains it instead of showing an Edge error. Extensions that override the new tab page are ignored for that; Glass home is always used.",
    "rescan": "Rescan",
    "clearHistory": "Clear history",
    "clearHistoryDesc": "Deletes saved history and visit counts used for autocomplete.",
    "clearBookmarks": "Clear bookmarks",
    "clearBookmarksDesc": "Deletes all bookmarks and folders.",
    "aboutLine": "Tauri + Rust · your browser, your rules",
    "changelog": "Changelog",
    "clearHistoryTitle": "Clear download history (files stay)",
    "clearHistoryBtn": "Clear history",
    "dlFoot": "Files save to your download folder.",
    "cancel": "Cancel",
    "ok": "OK",
    "vaultSearch": "Search passwords",
    "addPassword": "Add password",
    "saveLoginQ": "Save this login?",
    "save": "Save",
    "neverForSite": "Never for this site",
    "dismiss": "Dismiss",
    "fillWith": "Fill login",
    "autofillUnlockTitle": "Saved login for {host}",
    "autofillUnlockDesc": "Unlock your password vault to fill it.",
    "unlockAndFill": "Unlock and fill",
    "upToDate": "You are up to date (Glass v{v}).",
    "updateAvailable": "Update available: v{v}. One click installs it over this version, your tabs, bookmarks and passwords stay.",
    "checkingUpdates": "Checking GitHub releases...",
    "updateCheckFailed": "Update check failed: {e}",
    "updateAvailableToast": "Glass v{v} is available. Open Settings to update.",
    "upToDateToast": "Glass is up to date (v{v})",
    "downloadingUpdate": "Downloading v{v}, Glass will restart...",
    "updateFailed": "Update failed: {e}",
    "languageSet": "Language: English",
    "vaultLocked": "Password vault is locked. Unlock it with your master password.",
    "unlockVault": "Unlock password vault",
    "masterPrompt": "Master password",
    "wrongMaster": "Wrong master password.",
    "vaultUnlocked": "Password vault unlocked",
    "vaultLockedToast": "Password vault locked",
    "noMaster": "No master password set. The vault is protected by Windows DPAPI only.",
    "masterOn": "Master password is on. The vault needs it after startup and auto-lock.",
    "masterSet": "Master password set. Do not forget it, there is no recovery.",
    "masterRemoved": "Master password removed. DPAPI protection stays.",
    "newMaster": "New master password (at least 8 characters)",
    "repeatMaster": "Repeat new master password",
    "currentMaster": "Current master password",
    "masterMismatch": "The two master passwords do not match.",
    "confirmMaster": "Confirm with your master password",
    "savedPasswords": "{n} password(s) saved in Glass.",
    "noPasswords": "No saved passwords yet. Log in somewhere and Glass offers to save it, or add one manually.",
    "noMatches": "No matches.",
    "noDownloads": "No downloads yet.",
    "noHistory": "No history yet.",
    "fill": "Fill",
    "copyUser": "Copy username",
    "copyPass": "Copy password",
    "show": "Show",
    "hide": "Hide",
    "edit": "Edit",
    "delete": "Delete",
    "add": "Add",
    "site": "Site (URL)",
    "username": "Username / email",
    "password": "Password",
    "name": "Name",
    "loginSaved": "Login saved for {host}",
    "loginUpdated": "Login updated for {host}",
    "openSiteFirst": "Open a website first, then fill the login.",
    "noLoginFor": "No saved login for {host}.",
    "fillingLogin": "Filling login {user} for {host}…",
    "fillFailed": "Fill failed: {e}",
    "loginFilled": "Login filled. Check it, then press the site's login button.",
    "noLoginFields": "No login fields found on this page.",
    "copied": "Copied",
    "moveToNewWindow": "Move tab to new window",
    "tabMovedWindow": "Tab moved to a new Glass window",
    "tabReattached": "Tab reattached in this window",
    "moveToOtherWindow": "Move tab to other window",
    "tabMovedOtherWindow": "Tab moved to the other Glass window",
    "reattachNoTarget": "Tab not moved: no other Glass window under the cursor. Drop it on the other window, or right-click the tab and choose Move tab to other window.",
    "reattachNoOther": "Tab not moved: there is no other Glass window open.",
    "reloadTab": "Reload",
    "duplicateTab": "Duplicate tab",
    "openNewTab": "Open in new tab",
    "pinTab": "Pin tab",
    "unpinTab": "Unpin tab",
    "muteMedia": "Mute media",
    "unmuteMedia": "Unmute media",
    "copyUrl": "Copy URL",
    "closeTab": "Close tab",
    "closeOthers": "Close other tabs",
    "closeRight": "Close tabs to the right",
    "emptyFolder": "(empty folder)",
    "openAllTabs": "Open all in tabs",
    "newBookmarkFolder": "New bookmark in folder…",
    "newFolderFolder": "New folder in folder…",
    "renameFolder": "Rename folder…",
    "deleteFolder": "Delete folder",
    "open": "Open",
    "rename": "Rename…",
    "deleteBookmark": "Delete bookmark",
    "addCurrentBookmark": "Add current page as bookmark",
    "newBookmark": "New bookmark…",
    "newFolder": "New folder…",
    "folderName": "Folder name",
    "url": "URL",
    "bookmarkMoved": "Bookmark moved",
    "tabMoved": "Tab moved",
    "shortcutMoved": "Shortcut moved",
    "noBookmarksYet": "No bookmarks yet. Ctrl+D adds one.",
    "barEmpty": "Bookmarks bar: Ctrl+D adds the current page, right-click here for folders",
    "allBookmarks": "All bookmarks",
    "restoredTabs": "Restored {n} tab(s)",
    "couldNotOpen": "Could not open page: {e}",
    "mediaMuted": "Media muted in this tab (current page)",
    "mediaUnmuted": "Media unmuted in this tab",
    "zoomResetTitle": "Zoom {z} (click to reset, Ctrl+0)",
    "defaultZoomSet": "Default zoom {z}",
    "tabsTop": "Tabs on top",
    "tabsLeft": "Tabs on the left",
    "restoreOn": "Tabs will restore on startup",
    "restoreOff": "Restore off, saved session cleared",
    "acrylicOn": "Acrylic blur on (dragging may lag on Windows 10)",
    "acrylicOff": "Acrylic blur off, smooth dragging",
    "shortcutsReset": "Home shortcuts reset to the defaults",
    "historyCleared": "History cleared",
    "bookmarksCleared": "Bookmarks cleared",
    "typeDelete": "Type DELETE to confirm:",
    "clearHistoryConfirm": "All history and visit counts will be deleted.",
    "clearBookmarksConfirm": "All bookmarks and folders will be deleted.",
    "editShortcut": "Edit shortcut…",
    "removeShortcut": "Remove shortcut",
    "addShortcut": "Add a shortcut",
    "shortcutUpdated": "Shortcut updated: {name}",
    "shortcutAdded": "Shortcut added: {name}",
    "shortcutRemoved": "Shortcut removed: {name} (Settings can reset home shortcuts to the defaults)",
    "translateToEn": "Translate page to English",
    "translateToDe": "Translate page to German",
    "showOriginal": "Show original",
    "openSiteTranslate": "Open a website first, then translate it.",
    "translating": "Translating page (free MyMemory service)...",
    "translated": "Page translated. Free service, quality and daily quota vary.",
    "translateFailed": "Translation failed, page unchanged: {e}",
    "originalRestored": "Original page text restored",
    "loadingExtensions": "Loading extensions…",
    "extScanFailed": "Extension scan failed",
    "openExtSettings": "Open extension settings",
    "noExtEnabled": "No extensions enabled in Glass",
    "enableExtSettings": "Enable extensions in Settings…",
    "manageExt": "Manage extensions in Settings…",
    "openPanel": "Open panel",
    "details": "Details",
    "pause": "Pause",
    "resume": "Resume",
    "cancelDl": "Cancel",
    "showInFolder": "Show in folder",
    "openFile": "Open file",
    "downloading": "Downloading",
    "paused": "Paused",
    "done": "Done",
    "failed": "Failed",
    "cancelled": "Cancelled",
    "downloadedTo": "Downloaded {name} to {folder}",
    "removeFromHistory": "Remove from history",
    "exportPasswordsTitle": "Export passwords",
    "exportWarning": "WARNING: the exported CSV is PLAIN TEXT, anyone with the file has all your passwords. Delete it right after importing elsewhere. Type EXPORT to confirm:",
    "noPasswordsExport": "No saved passwords to export yet.",
    "couldNotVault": "Could not open password vault: {e}",
    "addPasswordTitle": "Add password",
    "editPasswordTitle": "Edit password",
    "deletePasswordQ": "Delete this saved login? Type DELETE to confirm:",
    "passwordDeleted": "Saved login deleted",
    "passwordSaved": "Password saved",
    "invalidSite": "Enter a valid website address.",
    "errorLog": "Error log",
    "errorLogDesc": "One log for every major function (tabs, downloads, updater, passwords, extensions and more), saved on this device. If anything goes wrong, open it, copy it and send it to Goybee. Passwords, tokens and email addresses are redacted, vault entries log hosts and counts only.",
    "openErrorLog": "Open error log",
    "copyLog": "Copy log",
    "logCopied": "Error log copied. Paste it to Goybee.",
    "logCleared": "Error log cleared",
    "refreshLog": "Refresh",
    "allCategories": "All categories",
    "logPrivacy": "Privacy: passwords and tokens never enter this log. URLs are logged without query strings, vault entries with host and count only. Your device name and Glass version are in the header so the right device can be identified.",
    "logEmpty": "No log entries match."
  },
  de: {
    "newTab": "+ Neuer Tab",
    "tabs": "Tabs",
    "bookmarks": "Lesezeichen",
    "settings": "Einstellungen",
    "searchAddress": "Suchen oder Adresse eingeben",
    "searchWeb": "Im Web suchen oder Adresse eingeben",
    "clean": "Sauber. Schnell. Deins.",
    "recent": "Zuletzt",
    "history": "Verlauf",
    "downloads": "Downloads",
    "translate": "Seite übersetzen",
    "clear": "Leeren",
    "search": "Suchen",
    "close": "Schließen",
    "hideSidebar": "Seitenleiste ausblenden",
    "showSidebar": "Seitenleiste anzeigen",
    "newTabTitle": "Neuer Tab (Strg+T)",
    "back": "Zurück",
    "forward": "Vorwärts",
    "reload": "Neu laden",
    "bookmarkPage": "Diese Seite als Lesezeichen (Strg+D)",
    "extensionsTitle": "Erweiterungen: Panel öffnen",
    "passwordsTitle": "Passwörter",
    "minimize": "Minimieren",
    "maximize": "Maximieren",
    "bookmarksBarTitle": "Lesezeichenleiste (Rechtsklick für Ordner)",
    "sidebarFoot": "Strg+T neu · Strg+W schließen · Strg+L Adresse<br />Strg+D Lesezeichen · Strg+Tab Tab wechseln<br />Strg+1 bis 9 zu Tab springen (9 = letzter)<br />Rechtsklick auf Tabs, Lesezeichen &amp; Kacheln für mehr",
    "closeSettings": "Einstellungen schließen",
    "updates": "Updates",
    "currentVersion": "Aktuelle Version:",
    "checkUpdates": "Nach Updates suchen",
    "installUpdate": "Update installieren",
    "language": "Sprache",
    "languageDesc": "Sprache der Glass-Oberfläche.",
    "defaultZoom": "Standard-Zoom",
    "defaultZoomDesc": "Zoomstufe, mit der neue Seiten starten. Der Zoom-Knopf in der Leiste setzt die aktuelle Seite auf 100% zurück.",
    "acrylic": "Acryl-Glas-Unschärfe",
    "acrylicDesc": "Durchscheinende Unschärfe hinter dem Fenster. Sieht gut aus, macht das Ziehen unter Windows 10 aber träge. Aus = flüssiges Ziehen.",
    "colourMatching": "Farbabgleich mit der Website",
    "colourMatchingDesc": "Der ganze Browser übernimmt einen dezenten Hauch der Website-Farbe, am stärksten beim offenen Tab. Dunkle Websites bleiben dunkel.",
    "tabsPosition": "Tab-Position",
    "tabsPositionDesc": "Linke Seitenleiste oder eine ästhetische Tableiste oben. Der Farbverlauf der Website folgt in beiden Fällen. Umschalten wirkt sofort, kein Neustart.",
    "left": "Links",
    "top": "Oben",
    "restoreTabs": "Tabs beim Start wiederherstellen",
    "restoreTabsDesc": "Öffnet die Tabs wieder, die beim Schließen offen waren, auch nach einem PC-Neustart. Der aktive Tab lädt zuerst, der Rest im Hintergrund. Ausschalten löscht die gespeicherte Sitzung.",
    "bookmarksBar": "Lesezeichenleiste",
    "bookmarksBarDesc": "Zeigt die kompakte Lesezeichenleiste unter der Adressleiste.",
    "homeShortcuts": "Startseiten-Verknüpfungen",
    "homeShortcutsDesc": "Die Kacheln auf der Startseite gehören dir: Rechtsklick zum Bearbeiten oder Entfernen, + Kachel zum Hinzufügen, Ziehen zum Sortieren. Sie bleiben auf diesem PC gespeichert und überleben Updates.",
    "resetShortcuts": "Verknüpfungen zurücksetzen",
    "sidebarWidth": "Breite der Seitenleiste",
    "searchEngine": "Suchmaschine",
    "searchEngineDesc": "Wird genutzt, wenn der Text in der Adressleiste keine Website ist.",
    "accent": "Akzentfarbe",
    "accentDesc": "Schwarz-Weiß ist der Standard. Farbvorlagen ändern nur Logo und Hervorhebungen.",
    "dataSection": "Daten: Chrome-Import & -Export",
    "bookmarksDesc": "Import aus Chrome: in Chrome chrome://bookmarks öffnen, Drei-Punkte-Menü, Lesezeichen exportieren. Oder die Profildatei Bookmarks (JSON) wählen. Der Export speichert eine Datei für Chrome in deinem Download-Ordner.",
    "importBookmarks": "Lesezeichen importieren",
    "exportBookmarks": "Lesezeichen exportieren",
    "passwords": "Passwörter",
    "passwordsDesc": "In Chrome: Google Passwortmanager, Einstellungen, Passwörter exportieren, CSV speichern und hier importieren. Gespeicherte Passwörter sind mit Windows DPAPI für dein Benutzerkonto verschlüsselt, nie als Klartext.",
    "importPasswords": "Passwörter importieren",
    "exportPasswords": "Passwörter exportieren",
    "fillLogin": "Login auf dieser Seite ausfüllen",
    "managePasswords": "Passwörter verwalten",
    "masterPassword": "Master-Passwort",
    "masterDesc": "Optionales zweites Schloss: Der Tresor wird zusätzlich mit Argon2id + AES-256-GCM aus deinem Master-Passwort verschlüsselt, über Windows DPAPI. Entsperren beim Start, automatisches Sperren nach Inaktivität. Anzeigen, Kopieren oder Exportieren fragt erneut danach. Ehrliche Grenze: Schadsoftware, die als du läuft, während der Tresor offen ist, kann Speicher lesen oder Tasten aufzeichnen. Das stoppt gestohlene Dateien und andere Windows-Nutzer, es ist nicht unbesiegbar. Windows Hello ist in Glass nicht verfügbar, also ist das Master-Passwort die Bestätigung.",
    "setMaster": "Master-Passwort setzen",
    "changeMaster": "Master-Passwort ändern",
    "removeMaster": "Master-Passwort entfernen",
    "lockNow": "Tresor jetzt sperren",
    "autoLock": "Automatisch sperren",
    "minutes": "Minuten",
    "never": "Nie",
    "downloadFolder": "Download-Ordner",
    "downloadFolderDesc": "Downloads werden gespeichert in:",
    "downloadFolderDesc2": "Über das Download-Symbol oben rechts siehst du Downloads, öffnest Dateien oder zeigst sie im Ordner. Das Abzeichen erscheint nur, wenn wirklich etwas herunterlädt.",
    "pastePath": "Oder Ordnerpfad einfügen, z. B. F:\Downloads",
    "changeFolder": "Ordner ändern",
    "applyPath": "Pfad übernehmen",
    "openFolder": "Ordner öffnen",
    "resetDownloads": "Auf Downloads zurücksetzen",
    "extensionsSection": "Erweiterungen (experimentell)",
    "extensionsName": "Chrome-Erweiterungen in Glass",
    "extensionsDesc": "Glass findet Erweiterungen in deinem Chrome-Profil. Einschalten kopiert sie nach Glass und lädt sie in neuen Tabs, starte Glass neu, wenn ein Tab sie nicht übernimmt. Das Bedienfeld einer Erweiterung öffnest du über das Puzzleteil oben rechts neben dem Lesezeichen-Stern: WebView2 hat keine Erweiterungsleiste, also öffnet Glass das Panel (Popup oder Seitenpanel) als normalen Tab. Muse, das so einen Tab steuert, ist experimentell: Zeigt der Panel-Tab einen Fehler, mache einen Screenshot inklusive Adressleiste und Statusmeldung unten links, dort steht genau, was versucht wurde. Leitet eine Erweiterung auf Chromes Neuer-Tab-Seite um, die es in Glass nicht gibt, wird der Tab zur Glass-Startseite und die Statusmeldung erklärt es, statt einen Edge-Fehler zu zeigen. Erweiterungen, die die Neuer-Tab-Seite ersetzen, werden dafür ignoriert; es gilt immer die Glass-Startseite.",
    "rescan": "Erneut suchen",
    "clearHistory": "Verlauf löschen",
    "clearHistoryDesc": "Löscht gespeicherten Verlauf und Besuchszähler für die Autovervollständigung.",
    "clearBookmarks": "Lesezeichen löschen",
    "clearBookmarksDesc": "Löscht alle Lesezeichen und Ordner.",
    "aboutLine": "Tauri + Rust · dein Browser, deine Regeln",
    "changelog": "Änderungsprotokoll",
    "clearHistoryTitle": "Download-Verlauf löschen (Dateien bleiben)",
    "clearHistoryBtn": "Verlauf löschen",
    "dlFoot": "Dateien landen in deinem Download-Ordner.",
    "cancel": "Abbrechen",
    "ok": "OK",
    "vaultSearch": "Passwörter suchen",
    "addPassword": "Passwort hinzufügen",
    "saveLoginQ": "Diesen Login speichern?",
    "save": "Speichern",
    "neverForSite": "Nie für diese Seite",
    "dismiss": "Verwerfen",
    "fillWith": "Login ausfüllen",
    "autofillUnlockTitle": "Gespeicherter Login für {host}",
    "autofillUnlockDesc": "Entsperre deinen Passwort-Tresor, um ihn auszufüllen.",
    "unlockAndFill": "Entsperren und ausfüllen",
    "upToDate": "Du bist auf dem neuesten Stand (Glass v{v}).",
    "updateAvailable": "Update verfügbar: v{v}. Ein Klick installiert es über diese Version, deine Tabs, Lesezeichen und Passwörter bleiben.",
    "checkingUpdates": "Suche in GitHub-Releases...",
    "updateCheckFailed": "Update-Prüfung fehlgeschlagen: {e}",
    "updateAvailableToast": "Glass v{v} ist verfügbar. Öffne die Einstellungen zum Aktualisieren.",
    "upToDateToast": "Glass ist auf dem neuesten Stand (v{v})",
    "downloadingUpdate": "Lade v{v} herunter, Glass startet neu...",
    "updateFailed": "Update fehlgeschlagen: {e}",
    "languageSet": "Sprache: Deutsch",
    "vaultLocked": "Der Passwort-Tresor ist gesperrt. Entsperre ihn mit deinem Master-Passwort.",
    "unlockVault": "Passwort-Tresor entsperren",
    "masterPrompt": "Master-Passwort",
    "wrongMaster": "Falsches Master-Passwort.",
    "vaultUnlocked": "Passwort-Tresor entsperrt",
    "vaultLockedToast": "Passwort-Tresor gesperrt",
    "noMaster": "Kein Master-Passwort gesetzt. Der Tresor ist nur durch Windows DPAPI geschützt.",
    "masterOn": "Master-Passwort ist an. Der Tresor braucht es nach dem Start und nach dem automatischen Sperren.",
    "masterSet": "Master-Passwort gesetzt. Vergiss es nicht, es gibt keine Wiederherstellung.",
    "masterRemoved": "Master-Passwort entfernt. DPAPI-Schutz bleibt.",
    "newMaster": "Neues Master-Passwort (mindestens 8 Zeichen)",
    "repeatMaster": "Neues Master-Passwort wiederholen",
    "currentMaster": "Aktuelles Master-Passwort",
    "masterMismatch": "Die beiden Master-Passwörter stimmen nicht überein.",
    "confirmMaster": "Mit deinem Master-Passwort bestätigen",
    "savedPasswords": "{n} Passwort/Passwörter in Glass gespeichert.",
    "noPasswords": "Noch keine Passwörter gespeichert. Melde dich irgendwo an und Glass bietet das Speichern an, oder füge eines manuell hinzu.",
    "noMatches": "Keine Treffer.",
    "noDownloads": "Noch keine Downloads.",
    "noHistory": "Noch kein Verlauf.",
    "fill": "Ausfüllen",
    "copyUser": "Benutzername kopieren",
    "copyPass": "Passwort kopieren",
    "show": "Anzeigen",
    "hide": "Verbergen",
    "edit": "Bearbeiten",
    "delete": "Löschen",
    "add": "Hinzufügen",
    "site": "Website (URL)",
    "username": "Benutzername / E-Mail",
    "password": "Passwort",
    "name": "Name",
    "loginSaved": "Login für {host} gespeichert",
    "loginUpdated": "Login für {host} aktualisiert",
    "openSiteFirst": "Öffne zuerst eine Website, dann fülle den Login aus.",
    "noLoginFor": "Kein gespeicherter Login für {host}.",
    "fillingLogin": "Fülle Login {user} für {host} aus…",
    "fillFailed": "Ausfüllen fehlgeschlagen: {e}",
    "loginFilled": "Login ausgefüllt. Prüfe ihn und drücke dann den Login-Knopf der Seite.",
    "noLoginFields": "Keine Login-Felder auf dieser Seite gefunden.",
    "copied": "Kopiert",
    "moveToNewWindow": "Tab in neues Fenster verschieben",
    "tabMovedWindow": "Tab in ein neues Glass-Fenster verschoben",
    "tabReattached": "Tab in diesem Fenster wieder angeheftet",
    "moveToOtherWindow": "Tab in anderes Fenster verschieben",
    "tabMovedOtherWindow": "Tab in das andere Glass-Fenster verschoben",
    "reattachNoTarget": "Tab nicht verschoben: kein anderes Glass-Fenster unter dem Cursor. Lass ihn auf dem anderen Fenster los oder waehle per Rechtsklick Tab in anderes Fenster verschieben.",
    "reattachNoOther": "Tab nicht verschoben: es ist kein anderes Glass-Fenster offen.",
    "reloadTab": "Neu laden",
    "duplicateTab": "Tab duplizieren",
    "openNewTab": "In neuem Tab öffnen",
    "pinTab": "Tab anheften",
    "unpinTab": "Tab lösen",
    "muteMedia": "Medien stumm schalten",
    "unmuteMedia": "Medien Ton an",
    "copyUrl": "URL kopieren",
    "closeTab": "Tab schließen",
    "closeOthers": "Andere Tabs schließen",
    "closeRight": "Tabs rechts schließen",
    "emptyFolder": "(leerer Ordner)",
    "openAllTabs": "Alle in Tabs öffnen",
    "newBookmarkFolder": "Neues Lesezeichen im Ordner…",
    "newFolderFolder": "Neuer Ordner im Ordner…",
    "renameFolder": "Ordner umbenennen…",
    "deleteFolder": "Ordner löschen",
    "open": "Öffnen",
    "rename": "Umbenennen…",
    "deleteBookmark": "Lesezeichen löschen",
    "addCurrentBookmark": "Aktuelle Seite als Lesezeichen",
    "newBookmark": "Neues Lesezeichen…",
    "newFolder": "Neuer Ordner…",
    "folderName": "Ordnername",
    "url": "URL",
    "bookmarkMoved": "Lesezeichen verschoben",
    "tabMoved": "Tab verschoben",
    "shortcutMoved": "Verknüpfung verschoben",
    "noBookmarksYet": "Noch keine Lesezeichen. Strg+D fügt eines hinzu.",
    "barEmpty": "Lesezeichenleiste: Strg+D fügt die aktuelle Seite hinzu, Rechtsklick hier für Ordner",
    "allBookmarks": "Alle Lesezeichen",
    "restoredTabs": "{n} Tab(s) wiederhergestellt",
    "couldNotOpen": "Seite konnte nicht geöffnet werden: {e}",
    "mediaMuted": "Medien in diesem Tab stumm (aktuelle Seite)",
    "mediaUnmuted": "Medien in diesem Tab wieder mit Ton",
    "zoomResetTitle": "Zoom {z} (Klick setzt zurück, Strg+0)",
    "defaultZoomSet": "Standard-Zoom {z}",
    "tabsTop": "Tabs oben",
    "tabsLeft": "Tabs links",
    "restoreOn": "Tabs werden beim Start wiederhergestellt",
    "restoreOff": "Wiederherstellen aus, gespeicherte Sitzung gelöscht",
    "acrylicOn": "Acryl-Unschärfe an (Ziehen kann unter Windows 10 träge sein)",
    "acrylicOff": "Acryl-Unschärfe aus, flüssiges Ziehen",
    "shortcutsReset": "Startseiten-Verknüpfungen zurückgesetzt",
    "historyCleared": "Verlauf gelöscht",
    "bookmarksCleared": "Lesezeichen gelöscht",
    "typeDelete": "Tippe DELETE zur Bestätigung:",
    "clearHistoryConfirm": "Gesamter Verlauf und Besuchszähler werden gelöscht.",
    "clearBookmarksConfirm": "Alle Lesezeichen und Ordner werden gelöscht.",
    "editShortcut": "Verknüpfung bearbeiten…",
    "removeShortcut": "Verknüpfung entfernen",
    "addShortcut": "Verknüpfung hinzufügen",
    "shortcutUpdated": "Verknüpfung aktualisiert: {name}",
    "shortcutAdded": "Verknüpfung hinzugefügt: {name}",
    "shortcutRemoved": "Verknüpfung entfernt: {name} (in den Einstellungen zurücksetzbar)",
    "translateToEn": "Seite auf Englisch übersetzen",
    "translateToDe": "Seite auf Deutsch übersetzen",
    "showOriginal": "Original anzeigen",
    "openSiteTranslate": "Öffne zuerst eine Website, dann übersetze sie.",
    "translating": "Übersetze Seite (kostenloser MyMemory-Dienst)...",
    "translated": "Seite übersetzt. Kostenloser Dienst, Qualität und Tageslimit schwanken.",
    "translateFailed": "Übersetzung fehlgeschlagen, Seite unverändert: {e}",
    "originalRestored": "Originaltext wiederhergestellt",
    "loadingExtensions": "Lade Erweiterungen…",
    "extScanFailed": "Erweiterungs-Suche fehlgeschlagen",
    "openExtSettings": "Erweiterungs-Einstellungen öffnen",
    "noExtEnabled": "Keine Erweiterungen in Glass aktiviert",
    "enableExtSettings": "Erweiterungen in den Einstellungen aktivieren…",
    "manageExt": "Erweiterungen in den Einstellungen verwalten…",
    "openPanel": "Panel öffnen",
    "details": "Details",
    "pause": "Pause",
    "resume": "Fortsetzen",
    "cancelDl": "Abbrechen",
    "showInFolder": "Im Ordner zeigen",
    "openFile": "Datei öffnen",
    "downloading": "Lädt herunter",
    "paused": "Pausiert",
    "done": "Fertig",
    "failed": "Fehlgeschlagen",
    "cancelled": "Abgebrochen",
    "downloadedTo": "{name} nach {folder} heruntergeladen",
    "removeFromHistory": "Aus Verlauf entfernen",
    "exportPasswordsTitle": "Passwörter exportieren",
    "exportWarning": "WARNUNG: Die exportierte CSV ist KLARTEXT, jeder mit der Datei hat alle deine Passwörter. Lösche sie direkt nach dem Import woanders. Tippe EXPORT zur Bestätigung:",
    "noPasswordsExport": "Noch keine Passwörter zum Exportieren.",
    "couldNotVault": "Passwort-Tresor konnte nicht geöffnet werden: {e}",
    "addPasswordTitle": "Passwort hinzufügen",
    "editPasswordTitle": "Passwort bearbeiten",
    "deletePasswordQ": "Diesen gespeicherten Login löschen? Tippe DELETE zur Bestätigung:",
    "passwordDeleted": "Gespeicherter Login gelöscht",
    "passwordSaved": "Passwort gespeichert",
    "invalidSite": "Gib eine gültige Website-Adresse ein.",
    "errorLog": "Fehlerprotokoll",
    "errorLogDesc": "Ein Protokoll für jede wichtige Funktion (Tabs, Downloads, Updater, Passwörter, Erweiterungen und mehr), gespeichert auf diesem Gerät. Wenn etwas schiefgeht, öffne es, kopiere es und schicke es an Goybee. Passwörter, Tokens und E-Mail-Adressen werden geschwärzt, Tresor-Einträge protokollieren nur Hosts und Anzahlen.",
    "openErrorLog": "Fehlerprotokoll öffnen",
    "copyLog": "Protokoll kopieren",
    "logCopied": "Fehlerprotokoll kopiert. Füge es bei Goybee ein.",
    "logCleared": "Fehlerprotokoll geleert",
    "refreshLog": "Aktualisieren",
    "allCategories": "Alle Kategorien",
    "logPrivacy": "Datenschutz: Passwörter und Tokens landen nie in diesem Protokoll. URLs werden ohne Query-Strings protokolliert, Tresor-Einträge nur mit Host und Anzahl. Gerätename und Glass-Version stehen im Kopf, damit das richtige Gerät erkennbar ist.",
    "logEmpty": "Keine Protokolleinträge passen."
  },
};
/* PURE-I18N-END */
function t(key, params) {
  let text = (I18N[settings.language] || I18N.en)[key] || I18N.en[key] || key;
  if (params) for (const [k, v] of Object.entries(params))
    text = text.split("{" + k + "}").join(String(v));
  return text;
}
function applyLanguage() {
  document.documentElement.lang = settings.language === "de" ? "de" : "en";
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  renderTabs(); renderBookmarks(); renderRecent(); renderTiles();
  if (typeof renderInternalPage === "function") renderInternalPage();
  if (typeof renderDownloads === "function") renderDownloads();
  if (typeof updatePwCount === "function") updatePwCount();
  if (typeof refreshMasterUI === "function") refreshMasterUI(false);
  if (updateInfo && typeof showUpdateInfo === "function") showUpdateInfo(updateInfo);
}
/* PURE-ZOOM-START */
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
function nextZoom(current, direction) {
  const cur = Number(current) || 1;
  if (direction > 0) return ZOOM_STEPS.find((z) => z > cur + 0.001) || ZOOM_STEPS[ZOOM_STEPS.length - 1];
  const below = ZOOM_STEPS.filter((z) => z < cur - 0.001);
  return below.length ? below[below.length - 1] : ZOOM_STEPS[0];
}
function zoomLabel(factor) { return Math.round((Number(factor) || 1) * 100) + "%"; }
/* PURE-ZOOM-END */
let zoomBySite = {};
try { zoomBySite = JSON.parse(localStorage.getItem("glass.zoomBySite")) || {}; } catch {}
function zoomForUrl(url) {
  const host = hostOf(url || "");
  return (host && zoomBySite[host]) || Number(settings.defaultZoom) || 1;
}
async function applyZoom(tab) {
  if (!tab || !tab.created || isHome(tab)) { updateZoomIndicator(); return; }
  tab.zoom = zoomForUrl(tab.url);
  try { await invoke("set_zoom", { id: tab.id, factor: tab.zoom }); } catch {}
  updateZoomIndicator();
}
function updateZoomIndicator() {
  const btn = $("zoom-btn"); if (!btn) return;
  const tab = activeTab();
  const zoom = tab && !isHome(tab) ? zoomForUrl(tab.url) : 1;
  btn.textContent = zoomLabel(zoom);
  btn.classList.toggle("hidden", Math.abs(zoom - 1) < 0.001);
  btn.title = t("zoomResetTitle", { z: zoomLabel(zoom) });
}
async function setZoomForActive(factor) {
  const tab = activeTab(); if (!tab || isHome(tab)) return;
  const host = hostOf(tab.url);
  const clamped = Math.min(5, Math.max(0.25, Number(factor) || 1));
  if (host) {
    if (Math.abs(clamped - (Number(settings.defaultZoom) || 1)) < 0.001) delete zoomBySite[host];
    else zoomBySite[host] = clamped;
    save("glass.zoomBySite", zoomBySite);
  }
  tab.zoom = clamped;
  if (tab.created) { try { await invoke("set_zoom", { id: tab.id, factor: clamped }); } catch {} }
  updateZoomIndicator();
  glog("zoom", "zoom " + zoomLabel(clamped) + " host=" + (host || "?"));
  setStatus("Zoom " + zoomLabel(clamped));
}
function applySettings() {
  document.body.classList.toggle("acrylic-on", !!settings.acrylic);
  document.documentElement.style.setProperty("--sidebar-w", settings.sidebarWidth + "px");
  const [a1, a2] = ACCENTS[settings.accent] || ACCENTS.mono;
  document.body.classList.toggle("mono", settings.accent === "mono");
  document.documentElement.style.setProperty("--accent1", a1);
  document.documentElement.style.setProperty("--accent2", a2);
  $("bookmarks-bar").style.display = settings.bookmarksBar ? "" : "none";
  document.body.classList.toggle("tabs-top", settings.tabsPosition === "top");
  if (settings.tabsPosition === "top") $("expand").classList.add("hidden");
  applyLanguage();
  invoke("set_acrylic", { enabled: !!settings.acrylic }).catch(() => {});
  scheduleBounds();
}

let tabs = [];           // {id, url, title, loading, created, pinned, muted}
let activeId = null;
let counter = 0;
let history = load("glass.history", []);
const expandedFolders = new Set();

/* ---------- bookmarks tree with migration from flat array ---------- */
let nodeCounter = Date.now();
function nodeId() { return "n" + (++nodeCounter).toString(36); }
function migrateBookmarks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((b) => {
    if (b && b.type === "folder") {
      return { id: b.id || nodeId(), type: "folder", title: b.title || "Folder",
               children: migrateBookmarks(b.children || []) };
    }
    if (b && b.url) {
      return { id: b.id || nodeId(), type: "bookmark", title: b.title || b.url, url: b.url };
    }
    return null;
  }).filter(Boolean);
}
let bookmarks = migrateBookmarks(load("glass.bookmarks", []));
saveBookmarks();
function saveBookmarks() { localStorage.setItem("glass.bookmarks", JSON.stringify(bookmarks)); }
function findNode(id, list) {
  for (const n of list || bookmarks) {
    if (n.id === id) return n;
    if (n.type === "folder") { const f = findNode(id, n.children); if (f) return f; }
  }
  return null;
}
function parentList(id, list) {
  const l = list || bookmarks;
  if (l.some((n) => n.id === id)) return l;
  for (const n of l) if (n.type === "folder") { const f = parentList(id, n.children); if (f) return f; }
  return null;
}
function flattenBookmarks(list, out) {
  out = out || [];
  for (const n of list || bookmarks) {
    if (n.type === "bookmark") out.push(n);
    else flattenBookmarks(n.children, out);
  }
  return out;
}
function folderUrls(node) { return flattenBookmarks(node.children).map((b) => b.url); }

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}
function save(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
function activeTab() { return tabs.find((t) => t.id === activeId) || null; }
/* A tab converted from an internal Chrome new-tab URL has url "" and
   shows Glass home. A normal site that navigates itself to about:blank
   is NOT home (notHome), only a panel/home-intent about:blank converts. */
function isHome(tab) { return !tab || !tab.url || (tab.url === "about:blank" && !tab.notHome); }
function isInternalPage(tab) { return !!(tab && tab.internal); }

/* ---------- session restore (v1.0.8) ----------
   Open tabs are saved continuously to localStorage (glass.session),
   so closing Glass, killing it, or restarting the PC all restore the
   same tabs on next launch. Saving is debounced and hooked into
   renderTabs(), which already runs on create/close/reorder/pin/
   navigate/title changes; structural changes also save immediately.
   The session is never cleared on normal close, only when the
   Settings toggle is turned off. */
/* PURE-SESSION-START (no DOM, unit-tested in node) */
const SESSION_MAX_TABS = 50;
function isSessionInternalUrl(url) {
  const u = String(url || "").trim().toLowerCase();
  if (/^chrome-search:/.test(u)) return true;
  if (/^(chrome|edge):\/\/(newtab|new-tab-page)(\/|\?|#|$)/.test(u)) return true;
  if (/^about:(newtab|new-tab-page|blank)(\?|#|$)/.test(u)) return true;
  if (/^(javascript|data|blob|glass):/.test(u)) return true;
  return false;
}
function normalizeSessionEntry(entry) {
  if (!entry || typeof entry.url !== "string") return null;
  const url = entry.url.trim();
  if (url && isSessionInternalUrl(url)) return null;
  const out = { url, title: typeof entry.title === "string" ? entry.title : "",
                pinned: !!entry.pinned && !!url };
  /* Extension panel identity survives restore, so a panel tab that
     redirects to Chrome's new-tab page still explains itself. */
  const panel = entry.extPanel;
  if (panel && typeof panel.name === "string" && typeof panel.url === "string" &&
      /^(chrome|edge)-extension:/i.test(url)) {
    out.extPanel = { name: panel.name,
                     kind: typeof panel.kind === "string" ? panel.kind : "panel",
                     url: panel.url };
  }
  return out;
}
function serializeSession(tabList, activeTabId) {
  const list = Array.isArray(tabList) ? tabList : [];
  const kept = []; // {entry, origIndex}
  list.forEach((tab, i) => {
    if (!tab) return;
    const entry = normalizeSessionEntry(tab);
    if (!entry) return;
    /* Blank home tabs are not restored, unless the blank tab is the
       only tab there is (then the session is just "home"). */
    if (!entry.url && list.length > 1) return;
    kept.push({ entry, origIndex: i, id: tab.id });
  });
  const capped = kept.slice(0, SESSION_MAX_TABS);
  let activeIndex = capped.findIndex((k) => k.id === activeTabId);
  if (activeIndex < 0 && capped.length) {
    /* Active tab was filtered out (e.g. a blank home tab): land on
       the nearest kept tab at or before it, else the first tab. */
    const origActive = list.findIndex((t) => t && t.id === activeTabId);
    activeIndex = 0;
    capped.forEach((k, i) => { if (k.origIndex <= origActive) activeIndex = i; });
  }
  return { tabs: capped.map((k) => k.entry),
           activeIndex: capped.length ? activeIndex : -1 };
}
function deserializeSession(raw) {
  if (!raw || !Array.isArray(raw.tabs)) return { tabs: [], activeIndex: -1 };
  const entries = raw.tabs.map(normalizeSessionEntry).filter(Boolean)
    .filter((e, i, all) => e.url || all.length === 1)
    .slice(0, SESSION_MAX_TABS);
  if (!entries.length) return { tabs: [], activeIndex: -1 };
  let activeIndex = Number.isInteger(raw.activeIndex) ? raw.activeIndex : 0;
  activeIndex = Math.min(Math.max(activeIndex, 0), entries.length - 1);
  return { tabs: entries, activeIndex };
}
/* PURE-SESSION-END */
let sessionReady = false;      // false until startup restore decided
let restoringSession = false;  // suppress saves mid-restore
let sessionSaveTimer = null;
function saveSessionNow() {
  if (!sessionReady || restoringSession) return;
  clearTimeout(sessionSaveTimer); sessionSaveTimer = null;
  if (settings.restoreTabs === false) {
    try { localStorage.removeItem(SESSION_KEY); } catch {}
    return;
  }
  try { save(SESSION_KEY, serializeSession(tabs, activeId)); } catch {}
}
function scheduleSaveSession() {
  if (!sessionReady || restoringSession || settings.restoreTabs === false) return;
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(saveSessionNow, 250);
}
/* Flush on the way out so the last navigation/title/close is in the
   saved session even inside the debounce window. Never clears. */
window.addEventListener("beforeunload", saveSessionNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveSessionNow();
});
/* Favicon fallback chain (v1.0.2). A single source fails in practice:
   Google s2 returns a generic globe for subdomains like
   kunde.comdirect.de, and comdirect itself 403s /favicon.ico, while
   DuckDuckGo has the real icon. Try in order: host /favicon.ico,
   registrable-domain /favicon.ico, DuckDuckGo, Google s2 (domain
   first, then host). img onerror walks the chain; the first source
   that loads is cached per host in localStorage. */
/* PURE-FAVICON-START */
function registrableDomain(host) {
  const parts = String(host || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const twoLevel = ["co.uk", "org.uk", "com.au", "co.jp", "com.br", "co.nz", "com.tr", "co.kr"];
  const last2 = parts.slice(-2).join(".");
  return twoLevel.includes(last2) ? parts.slice(-3).join(".") : last2;
}
function faviconCandidates(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return []; }
  if (!host || host === "localhost") return [];
  const domain = registrableDomain(host);
  const list = [
    "https://" + host + "/favicon.ico",
    "https://" + domain + "/favicon.ico",
    "https://icons.duckduckgo.com/ip3/" + domain + ".ico",
    "https://icons.duckduckgo.com/ip3/" + host + ".ico",
    "https://www.google.com/s2/favicons?domain=" + domain + "&sz=64",
    "https://www.google.com/s2/favicons?domain=" + host + "&sz=64",
  ];
  return [...new Set(list)];
}
/* PURE-FAVICON-END */
const faviconCache = load("glass.faviconCache", {});
function favicon(url) {
  if (/^(chrome|edge)-extension:/i.test(url || ""))
    return "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect x='2' y='2' width='12' height='12' rx='3' fill='none' stroke='%23ccc' stroke-width='1.6'/><circle cx='8' cy='8' r='2.4' fill='%23ccc'/></svg>";
  const c = faviconCandidates(url);
  return c[0] || "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6' fill='%23888'/></svg>";
}
/* Soft brand tint behind favicons, the only colour in the B/W UI.
   Known brands get their colour, everything else a muted hash colour. */
const BRAND_COLORS = [
  ["youtube.com", "#ff3b30"], ["youtu.be", "#ff3b30"], ["reddit.com", "#ff6a33"],
  ["twitch.tv", "#9146ff"], ["spotify.com", "#1db954"], ["tradingview.com", "#2962ff"],
  ["github.com", "#c9d1d9"], ["google.", "#4285f4"], ["amazon.", "#ff9900"],
  ["ebay.", "#3665f3"], ["kleinanzeigen.de", "#86b817"], ["oc-digital.de", "#2f6fed"],
  ["fom.de", "#2f6fed"], ["muse.ai", "#3b82f6"], ["netflix.com", "#e50914"],
  ["instagram.com", "#e1306c"], ["x.com", "#ffffff"], ["twitter.com", "#ffffff"],
  ["discord.com", "#5865f2"], ["steampowered.com", "#2a9fd8"], ["steamcommunity.com", "#2a9fd8"],
  ["whatsapp.com", "#25d366"], ["mail.google.com", "#ea4335"], ["gmail.com", "#ea4335"],
  ["duckduckgo.com", "#de5833"], ["bing.com", "#2f9e8f"], ["wikipedia.org", "#c8c8c8"],
  ["chatgpt.com", "#10a37f"], ["openai.com", "#10a37f"], ["paypal.com", "#0079c1"],
  ["ebay-kleinanzeigen.de", "#86b817"], ["soundcloud.com", "#ff5500"], ["tiktok.com", "#fe2c55"],
];
function knownBrandColor(url) {
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { return null; }
  for (const [needle, color] of BRAND_COLORS) {
    if (host === needle || host.endsWith("." + needle) || host.includes(needle)) return color;
  }
  return null;
}
function brandColor(url) {
  const known = knownBrandColor(url);
  if (known) return known;
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { return "#888888"; }
  let hash = 0;
  for (let i = 0; i < host.length; i++) hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  return `hsl(${hash % 360} 45% 62%)`;
}
function iconChip(url, size) {
  const chip = document.createElement("span");
  chip.className = "icon-chip" + (size ? " " + size : "");
  chip.style.setProperty("--tint", brandColor(url));
  const img = document.createElement("img"); img.alt = ""; img.draggable = false;
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const candidates = faviconCandidates(url);
  if (host && faviconCache[host]) candidates.unshift(faviconCache[host]);
  const chain = [...new Set(candidates)];
  let idx = 0;
  img.onerror = () => {
    idx++;
    if (idx < chain.length) { img.src = chain[idx]; return; }
    /* All sources failed: letter chip in brand tint. */
    img.remove();
    const letter = document.createElement("span");
    letter.className = "icon-letter";
    letter.textContent = (registrableDomain(host)[0] || "?").toUpperCase();
    chip.appendChild(letter);
    if (host && faviconCache[host]) { delete faviconCache[host]; save("glass.faviconCache", faviconCache); }
  };
  img.onload = () => {
    if (host && chain[idx] && faviconCache[host] !== chain[idx]) {
      faviconCache[host] = chain[idx]; save("glass.faviconCache", faviconCache);
    }
  };
  img.src = chain[0] || favicon(url);
  chip.appendChild(img);
  return chip;
}
function folderChip(size) {
  const chip = document.createElement("span");
  chip.className = "icon-chip folder" + (size ? " " + size : "");
  chip.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  return chip;
}
function normalizeInput(text) {
  const q = (text || "").trim();
  if (!q) return "";
  if (isInternalNewTabUrl(q, { includeBlank: true })) return q; // navigateActive converts to Glass home
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) return q;
  if (!/\s/.test(q) && /^[^\s]+\.[a-z]{2,}([/?#].*)?$/i.test(q)) return "https://" + q;
  if (!/\s/.test(q) && /^localhost(:\d+)?([/?#].*)?$/.test(q)) return "http://" + q;
  return (ENGINES[settings.searchEngine] || ENGINES.duckduckgo) + encodeURIComponent(q);
}
let statusTimer = null;
/* v1.1 toast: bottom-left box, about 10 seconds, quick fade (CSS).
   Replaces the old bottom status bar. Empty text hides immediately. */
function setStatus(text) {
  clearTimeout(statusTimer);
  statusEl.textContent = text || "";
  statusEl.classList.toggle("show", !!text);
  if (text) statusTimer = setTimeout(() => statusEl.classList.remove("show"), 10000);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); setStatus("Copied: " + text); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); setStatus("Copied: " + text); } catch { setStatus(text); }
    ta.remove();
  }
}

/* ---------- bounds sync: rAF-throttled, change-checked, debounced final ----------
   Old code invoked show_tab (looping every webview + set_focus) and
   set_tab_bounds on resize; combined with backdrop blur that made dragging
   feel seconds behind. Now resize only schedules a bounds update, invokes
   happen at most once per frame and only if the rect moved >= 1px, plus one
   final sync after resize ends so the page is never left misaligned. */
function contentRect() {
  const r = contentEl.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
}
let lastBounds = null, boundsRaf = 0, boundsTimer = null;
async function syncBounds(force) {
  const tab = activeTab();
  if (!tab || !tab.created || isHome(tab)) return;
  const r = contentRect();
  if (!force && lastBounds &&
      Math.abs(r.x - lastBounds.x) < 1 && Math.abs(r.y - lastBounds.y) < 1 &&
      Math.abs(r.width - lastBounds.width) < 1 && Math.abs(r.height - lastBounds.height) < 1) return;
  lastBounds = r;
  try { await invoke("set_tab_bounds", { id: tab.id, ...r }); } catch (e) { console.warn(e); }
}
function scheduleBounds() {
  if (!boundsRaf) boundsRaf = requestAnimationFrame(() => { boundsRaf = 0; syncBounds(false); });
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => syncBounds(true), 140); // final sync at drag/resize end
}
/* Overlays (menus, modal, settings, autocomplete) live in the UI webview,
   but tab pages are native child webviews layered ABOVE the UI, so any
   overlay extending over the content area would be hidden behind the page
   (the bookmark menu bug). While an overlay is open we hide the page
   webview and show a placeholder; every close path restores it. */
const overlays = { menu: false, modal: false, settings: false, autocomplete: false, downloads: false, vault: false, prompt: false };
function anyOverlay() { return Object.values(overlays).some(Boolean); }
function restoreAddressFocus(wasFocused, selStart, selEnd) {
  /* Only mid-edit: after Enter submits, dirty is cleared and focus must
     be allowed to move into the page instead of snapping back here. */
  if (!wasFocused || !addressDirty || document.activeElement === addressEl) return;
  addressEl.focus();
  try { addressEl.setSelectionRange(selStart, selEnd); } catch {}
}
let overlayWasOpen = false;
let lastSnapshot = "";
async function capturePageSnapshot() {
  const tab = activeTab();
  if (!tab || !tab.created || isHome(tab)) return "";
  try {
    const shot = await invoke("capture_snapshot", { id: tab.id });
    if (shot) lastSnapshot = shot;
    return shot || "";
  } catch { return ""; }
}
function showSnapshot(shot) {
  const img = $("page-snapshot"); if (!img) return;
  if (shot) { img.src = shot; img.classList.remove("hidden"); }
  else img.classList.add("hidden");
}
async function updateOverlayVisibility() {
  const open = anyOverlay();
  /* v1.1 menu background: snapshot the page before hiding its webview
     and show it dimmed behind the menu, instead of a black screen.
     Capture only on the closed-to-open transition, never per keystroke. */
  if (open && !overlayWasOpen && !overlays.settings) {
    const shot = await capturePageSnapshot();
    if (anyOverlay()) showSnapshot(shot || lastSnapshot);
  }
  if (!open) showSnapshot("");
  overlayWasOpen = open;
  const wasFocused = document.activeElement === addressEl;
  const selStart = addressEl.selectionStart, selEnd = addressEl.selectionEnd;
  $("overlay-dim").classList.toggle("hidden", !open || overlays.settings || isHome(activeTab()));
  if (open) {
    lastShownId = "__overlay__";
    try { await invoke("show_tab", { id: null, focus: false, windowLabel: WIN_LABEL }); } catch {}
  } else {
    await syncVisibility(true, false); // never steal focus back to the page here
  }
  restoreAddressFocus(wasFocused, selStart, selEnd);
}
function setOverlay(name, open) {
  if (overlays[name] === open) return;
  overlays[name] = open;
  updateOverlayVisibility();
}
let lastShownId = undefined;
async function syncVisibility(force, focusPage) {
  if (anyOverlay()) { updateOverlayVisibility(); return; }
  const tab = activeTab();
  const showInternal = isInternalPage(tab);
  const showHome = !showInternal && isHome(tab);
  homeEl.style.display = showHome ? "flex" : "none";
  const internalEl = $("internal-page");
  if (internalEl) internalEl.classList.toggle("hidden", !showInternal);
  if (showInternal) renderInternalPage();
  const showId = (showHome || showInternal) ? null : tab.id;
  /* Page focus is opt-in and never granted while the address bar is being
     edited: v0.6 show_tab always called set_focus() in Rust, so closing
     the autocomplete dropdown (or any overlay) yanked keyboard focus into
     the page mid-typing and the rest of the input went to the website. */
  const mayFocus = !!focusPage && !addressDirty && document.activeElement !== addressEl;
  if (force || showId !== lastShownId || mayFocus) {
    lastShownId = showId;
    try { await invoke("show_tab", { id: showId, focus: mayFocus, windowLabel: WIN_LABEL }); } catch (e) { console.warn(e); }
  }
  if (!showHome && !showInternal) scheduleBounds();
  updateZoomIndicator();
}

/* ---------- context menu ---------- */
function hideMenu() { menuEl.classList.add("hidden"); menuEl.innerHTML = ""; menuDropParentId = undefined; setOverlay("menu", false); }
function showMenu(x, y, items) {
  menuEl.innerHTML = "";
  for (const item of items) {
    if (item.sep) { const s = document.createElement("div"); s.className = "menu-sep"; menuEl.appendChild(s); continue; }
    const row = document.createElement("div");
    row.className = "menu-item" + (item.disabled ? " disabled" : "") + (item.danger ? " danger" : "") +
      (item.indent ? " indent" : "");
    if (item.iconData) {
      const chip = document.createElement("span"); chip.className = "icon-chip small";
      const img = document.createElement("img"); img.src = item.iconData; img.alt = ""; img.draggable = false;
      chip.appendChild(img); row.appendChild(chip);
    } else if (item.iconUrl) row.appendChild(iconChip(item.iconUrl, "small"));
    if (item.folderIcon) row.appendChild(folderChip("small"));
    const label = document.createElement("span"); label.className = "menu-label";
    label.textContent = item.label; row.appendChild(label);
    if (item.sub) { const s = document.createElement("span"); s.className = "menu-sub"; s.textContent = item.sub; row.appendChild(s); }
    if (item.arrow) { const a = document.createElement("span"); a.className = "arrow"; a.textContent = "›"; row.appendChild(a); }
    row.onclick = (e) => { e.stopPropagation(); if (!item.keepOpen) hideMenu(); if (item.action) item.action(); };
    if (item.node) makeBookmarkDraggable(row, item.node, {});
    menuEl.appendChild(row);
  }
  menuEl.classList.remove("hidden");
  setOverlay("menu", true);
  const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
  menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + "px";
  menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + "px";
}
document.addEventListener("click", (e) => {
  if (!menuEl.contains(e.target)) hideMenu();
  const panel = $("downloads-panel");
  if (panel && !panel.classList.contains("hidden") &&
      !panel.contains(e.target) && !$("dl-btn").contains(e.target)) closeDownloads();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { hideMenu(); closeDownloads(); closeModal(null); closeSettings(); hideAutocomplete(); } });

/* ---------- tiny modal (prompt() is unreliable in Tauri webviews) ---------- */
let modalResolve = null;
function askModal(title, label, value, label2, value2, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    modalResolve = resolve;
    $("modal-title").textContent = title;
    const fields = [
      ["modal-label", "modal-input", label, value],
      ["modal-label2", "modal-input2", label2, value2],
      ["modal-label3", "modal-input3", opts.label3, opts.value3],
    ];
    fields.forEach(([labelId, inputId, text, val], i) => {
      const has = text !== undefined;
      $(labelId).classList.toggle("hidden", !has);
      $(inputId).classList.toggle("hidden", !has);
      if (has) {
        $(labelId).textContent = text;
        $(inputId).value = val || "";
        $(inputId).type = (opts.types && opts.types[i]) || "text";
      }
    });
    $("modal-cancel").textContent = t("cancel");
    $("modal").classList.remove("hidden");
    setOverlay("modal", true);
    $("modal-input").focus(); $("modal-input").select();
  });
}
function closeModal(result) {
  if ($("modal").classList.contains("hidden")) return;
  $("modal").classList.add("hidden");
  setOverlay("modal", false);
  if (modalResolve) { modalResolve(result); modalResolve = null; }
}
$("modal-cancel").onclick = () => closeModal(null);
$("modal-ok").onclick = () => closeModal({ value: $("modal-input").value, extra: $("modal-input2").value, extra2: $("modal-input3").value });
$("modal").addEventListener("click", (e) => { if (e.target === $("modal")) closeModal(null); });
for (const id of ["modal-input", "modal-input2", "modal-input3"]) {
  $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") $("modal-ok").click(); });
}


/* ---------- active tab colour matching ---------- */
function parseColor(text) {
  if (!text || typeof text !== "string") return null;
  const t = text.trim().toLowerCase();
  let m = t.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  m = t.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  m = t.match(/^hsl\(\s*(\d{1,3})(?:deg)?[\s,]+(\d{1,3})%[\s,]+(\d{1,3})%\s*\)$/);
  if (m) {
    const h = Number(m[1]) / 360, sat = Number(m[2]) / 100, li = Number(m[3]) / 100;
    const f = (n) => { const k = (n + h * 12) % 12; return Math.round(255 * (li - sat * Math.min(li, 1 - li) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return [f(0), f(8), f(4)];
  }
  return null;
}
function colorStats(rgb) {
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return {
    lum: (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255,
    sat: max === 0 ? 0 : (max - min) / max,
  };
}
function isColoured(rgb) {
  if (!rgb) return false;
  const { lum, sat } = colorStats(rgb);
  return lum >= 0.10 && sat >= 0.25; // dark / grey sites stay monochrome
}
function originOf(url) { try { return new URL(url).origin; } catch { return ""; } }
/* The site colour that tints the UI, or null to stay monochrome.
   Priority: colour extracted from the page itself (theme-color / body
   background), stored per tab so it survives re-renders and SPA events.
   If the page itself is dark (YouTube #0f0f0f, Spotify near-black) the
   extracted value is not coloured, and v0.6 let it replace the brand
   fallback, so the gradient showed for ~2s while loading and then
   vanished. Now a dark extraction falls back to a KNOWN saturated brand
   colour; unknown dark sites get no tint and stay dark normal. */
function siteColorRgb(tab) {
  if (!settings.tabColor || !tab || isHome(tab)) return null;
  const extracted = parseColor(tab.color);
  if (isColoured(extracted)) return extracted;
  const brand = parseColor(knownBrandColor(tab.url));
  if (isColoured(brand)) return brand;
  return null;
}
/* Whole-browser tint: flat colour wash via CSS variable (see style.css),
   not a full-window gradient, so dragging over acrylic stays smooth.
   Only the small active tab keeps a real gradient. */
function applySiteTint() {
  const rgb = siteColorRgb(activeTab());
  if (rgb) {
    document.documentElement.style.setProperty("--site-rgb", `${rgb[0]} ${rgb[1]} ${rgb[2]}`);
    document.body.classList.add("site-tinted");
  } else {
    document.body.classList.remove("site-tinted");
    document.documentElement.style.setProperty("--site-rgb", "0 0 0");
  }
}
function tabGradient(tab) {
  const rgb = siteColorRgb(tab);
  if (!rgb) return null;
  const [r, g, b] = rgb;
  const a = colorStats(rgb).lum > 0.75 ? 0.32 : 0.42;
  return `linear-gradient(100deg, rgba(${r},${g},${b},${a}), rgba(${r},${g},${b},0.08) 75%)`;
}
const colorTimers = new Map();
function scheduleTabColor(tab, late) {
  if (!tab || !tab.created || isHome(tab) || !settings.tabColor) return;
  if (/^(chrome|edge)-extension:/i.test(tab.url || "")) return;
  for (const t of colorTimers.get(tab.id) || []) clearTimeout(t);
  const ask = () => invoke("get_tab_color", { id: tab.id }).catch(() => {});
  /* Ask shortly after load, and once more ~1.8s later for sites that set
     theme-color / paint their background late. A dark or empty answer
     never overwrites a good colour for the same origin (tab-color
     handler), so the tint now stays indefinitely. */
  const timers = [setTimeout(ask, 350)];
  if (late) timers.push(setTimeout(ask, 1800));
  colorTimers.set(tab.id, timers);
}

/* Select-all on first click/focus, Chrome style: first click highlights
   everything so typing replaces it, second click places the cursor. */
function selectAllOnFocus(input) {
  let justFocused = false;
  input.addEventListener("focus", () => { justFocused = true; input.select(); });
  input.addEventListener("mouseup", (e) => {
    if (justFocused) { e.preventDefault(); justFocused = false; }
  });
  input.addEventListener("blur", () => { justFocused = false; });
}

/* ---------- rendering ---------- */
function render() { renderTabs(); renderBookmarks(); renderAddress(); }
function renderAddress(force) {
  const tab = activeTab();
  /* Never overwrite while focused or dirty (typing), whatever page event
     triggered this render. force is only for user-initiated navigation. */
  if (force || (!addressDirty && document.activeElement !== addressEl))
    addressEl.value = isHome(tab) ? "" : tab.url;
  const marked = !!tab && flattenBookmarks().some((b) => b.url === tab.url);
  $("star").classList.toggle("on", marked);
  $("star").innerHTML = marked ? "★" : "☆";
}
function buildTabRow(tab, topMode) {
  const row = document.createElement("div");
  row.className = "tab" + (topMode ? " top-tab" : "") + (tab.id === activeId ? " active" : "") +
    (tab.loading ? " loading" : "") + (tab.pinned ? " pinned" : "") +
    (tab.justOpened && Date.now() - tab.justOpened < 200 ? " tab-enter" : "") +
    (tab.closing ? " tab-closing" : "");
  row.title = (tab.title ? tab.title + "\n" : "") + (tab.url || "New Tab");
  /* Same website-colour gradient on the active tab in both modes. */
  if (tab.id === activeId) { const grad = tabGradient(tab); if (grad) row.style.background = grad; }
  if (tab.pinned && !topMode) { const p = document.createElement("span"); p.className = "pin-mark"; p.textContent = "◆"; row.appendChild(p); }
  row.appendChild(iconChip(tab.url || "about:blank", topMode ? "small" : ""));
  if (!(topMode && tab.pinned)) {
    const label = document.createElement("span"); label.className = "t";
    label.textContent = (tab.muted ? "(muted) " : "") + (tab.title || (isHome(tab) ? "New Tab" : tab.url));
    row.appendChild(label);
    const x = document.createElement("button"); x.className = "x"; x.textContent = "×"; x.title = t("closeTab");
    x.onclick = (e) => { e.stopPropagation(); closeTab(tab.id); };
    row.appendChild(x);
  }
  /* Fast-click fix (v1.1): activate on pointerdown, not click.
     renderTabs() rebuilds rows on title/loading events, so a fast
     click could land on a node that was replaced before pointerup
     and the click never fired. Pointerdown always registers; drag
     reorder still starts after the 5px threshold. */
  row.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest && e.target.closest("button")) return;
    if (tab.id !== activeId) activateTab(tab.id);
  });
  row.onclick = () => { if (tab.id !== activeId) activateTab(tab.id); };
  row.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.id); } };
  row.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); tabMenu(tab, e.clientX, e.clientY); };
  /* Pointer drag to reorder tabs in both modes; pinned tabs stay in
     the pinned group, unpinned stay after it. HTML5 drag is unreliable
     in WebView2 (source greys out, drop never arrives), see the pointer
     drag engine below. */
  row.dataset.tabId = tab.id;
  attachPointerDrag(row, {
    kind: "tab",
    id: tab.id,
    title: tab.title || (isHome(tab) ? "New Tab" : tab.url),
    url: tab.url || "about:blank",
  });
  return row;
}
let lastTopScrollActiveId = null;
function renderTabs() {
  applySiteTint(); // whole-browser wash follows the active tab every render
  tabsEl.innerHTML = "";
  const topEl = $("top-tabs");
  topEl.innerHTML = "";
  for (const tab of tabs) {
    tabsEl.appendChild(buildTabRow(tab, false));
    topEl.appendChild(buildTabRow(tab, true));
  }
  /* Keep the active top tab visible, but only scroll when the active
     tab actually changed and is out of view. renderTabs runs on every
     title/loading event; scrolling then (scrollIntoView) shifted the
     whole strip under the mouse, moving every close X. Manual
     scrollLeft adjustment is the smallest shift that reveals it, and
     spam-closing tabs never scrolls because the next active tab is
     already where the mouse is. */
  if (settings.tabsPosition === "top" && activeId !== lastTopScrollActiveId) {
    lastTopScrollActiveId = activeId;
    const activeTop = topEl.querySelector(".tab.active");
    if (activeTop) {
      const left = activeTop.offsetLeft, right = left + activeTop.offsetWidth;
      if (left < topEl.scrollLeft) topEl.scrollLeft = left - 1;
      else if (right > topEl.scrollLeft + topEl.clientWidth)
        topEl.scrollLeft = right - topEl.clientWidth + 1;
    }
  }
  scheduleSaveSession();
}
function renderBookmarks() { renderBar(); renderSidebarBookmarks(); }
function renderBar() {
  barEl.innerHTML = "";
  if (!bookmarks.length) {
    const s = document.createElement("span"); s.className = "bar-empty";
    s.textContent = t("barEmpty");
    barEl.appendChild(s); return;
  }
  for (const node of bookmarks) barEl.appendChild(barItem(node));
  requestAnimationFrame(() => {
    if (barEl.scrollWidth > barEl.clientWidth + 4 && !$("bar-overflow")) {
      const btn = document.createElement("button");
      btn.id = "bar-overflow"; btn.textContent = "»"; btn.title = t("allBookmarks");
      btn.onclick = (e) => { e.stopPropagation(); folderMenu({ title: "Bookmarks", children: bookmarks }, e.clientX - 200, 96); };
      barEl.appendChild(btn);
    }
  });
}
function barItem(node) {
  const el = document.createElement("div");
  el.className = "bar-item"; el.title = node.type === "folder" ? node.title : node.url;
  el.appendChild(node.type === "folder" ? folderChip("small") : iconChip(node.url, "small"));
  const s = document.createElement("span"); s.textContent = node.title || node.url; el.appendChild(s);
  el.onclick = (e) => {
    e.stopPropagation();
    if (node.type === "folder") {
      const r = el.getBoundingClientRect();
      folderMenu(node, r.left, r.bottom + 4);
    } else navigateActive(node.url);
  };
  el.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); bookmarkMenu(node, e.clientX, e.clientY); };
  makeBookmarkDraggable(el, node, { horizontal: true, openOnHover: true });
  return el;
}
function renderSidebarBookmarks() {
  bookmarksEl.innerHTML = bookmarks.length ? "" : '<div class="empty">No bookmarks yet. Ctrl+D adds one.</div>';
  const walk = (list, depth) => {
    for (const node of list) {
      const row = document.createElement("div");
      row.className = "bookmark"; row.title = node.type === "folder" ? node.title : node.url;
      row.style.paddingLeft = (9 + depth * 16) + "px";
      row.appendChild(node.type === "folder" ? folderChip() : iconChip(node.url));
      const label = document.createElement("span"); label.className = "t"; label.textContent = node.title || node.url;
      const x = document.createElement("button"); x.className = "x"; x.textContent = "×"; x.title = t("delete");
      x.onclick = (e) => { e.stopPropagation(); deleteNode(node); };
      row.append(label, x);
      row.onclick = () => {
        if (node.type === "folder") {
          expandedFolders.has(node.id) ? expandedFolders.delete(node.id) : expandedFolders.add(node.id);
          renderSidebarBookmarks();
        } else navigateActive(node.url);
      };
      row.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); bookmarkMenu(node, e.clientX, e.clientY); };
      makeBookmarkDraggable(row, node, {});
      bookmarksEl.appendChild(row);
      if (node.type === "folder" && expandedFolders.has(node.id)) walk(node.children, depth + 1);
    }
  };
  walk(bookmarks, 0);
}
function renderRecent() {
  const el = $("recent"); el.innerHTML = "";
  for (const h of history.slice(0, 6)) {
    const row = document.createElement("div"); row.className = "recent-item"; row.title = h.url;
    const s = document.createElement("span"); s.textContent = h.title || h.url;
    const small = document.createElement("small");
    try { small.textContent = new URL(h.url).hostname; } catch { small.textContent = ""; }
    row.append(iconChip(h.url), s, small);
    row.onclick = () => navigateActive(h.url);
    el.appendChild(row);
  }
  $("recent-wrap").style.display = history.length ? "" : "none";
}

/* ---------- menus: tabs & bookmarks ---------- */
function tabMenu(tab, x, y) {
  const idx = tabs.indexOf(tab);
  showMenu(x, y, [
    { label: t("reloadTab"), disabled: !tab.created || isHome(tab), action: () => invoke("tab_action", { id: tab.id, action: "reload" }).catch(() => {}) },
    { label: t("duplicateTab"), disabled: isHome(tab), action: () => newTab(tab.url, true, tab.extPanel ? { extPanel: tab.extPanel, title: tab.title } : {}) },
    { label: t("openNewTab"), disabled: isHome(tab), action: () => newTab(tab.url, true, tab.extPanel ? { extPanel: tab.extPanel, title: tab.title } : {}) },
    { sep: true },
    { label: tab.pinned ? t("unpinTab") : t("pinTab"), action: () => togglePin(tab) },
    { label: tab.muted ? t("unmuteMedia") : t("muteMedia"), disabled: !tab.created, action: () => toggleMute(tab) },
    { label: t("copyUrl"), disabled: isHome(tab), action: () => copyText(tab.url) },
    { label: t("moveToNewWindow"), disabled: tabs.length < 2,
      action: () => moveTabToWindow(tab, "new") },
    { label: t("moveToOtherWindow"),
      action: () => moveTabToWindow(tab, "other") },
    { sep: true },
    { label: t("closeTab"), action: () => closeTab(tab.id) },
    { label: t("closeOthers"), disabled: tabs.length < 2, action: () => closeMany(tabs.filter((t) => t.id !== tab.id && !t.pinned).map((t) => t.id)) },
    { label: t("closeRight"), disabled: idx >= tabs.length - 1, action: () => closeMany(tabs.slice(idx + 1).filter((t) => !t.pinned).map((t) => t.id)) },
  ]);
}
function folderMenu(node, x, y) {
  menuDropParentId = node.id && findNode(node.id) ? node.id : null;
  const items = [];
  if (!node.children.length) items.push({ label: t("emptyFolder"), disabled: true });
  for (const child of node.children) {
    if (child.type === "folder") {
      items.push({ label: child.title, folderIcon: true, arrow: true, keepOpen: true, node: child,
                   action: () => folderMenu(child, x + 210, y) });
    } else {
      items.push({ label: child.title || child.url, iconUrl: child.url, node: child,
                   action: () => navigateActive(child.url) });
    }
  }
  items.push({ sep: true });
  items.push({ label: t("openAllTabs"), disabled: !folderUrls(node).length, action: () => openAll(node) });
  showMenu(x, y, items);
}
function bookmarkMenu(node, x, y) {
  if (node.type === "folder") {
    showMenu(x, y, [
      { label: t("openAllTabs"), disabled: !folderUrls(node).length, action: () => openAll(node) },
      { sep: true },
      { label: t("newBookmarkFolder"), action: () => addBookmark(node) },
      { label: t("newFolderFolder"), action: () => addFolder(node) },
      { sep: true },
      { label: t("renameFolder"), action: () => renameNode(node) },
      { label: t("deleteFolder"), danger: true, action: () => deleteNode(node) },
    ]);
  } else {
    showMenu(x, y, [
      { label: t("open"), action: () => navigateActive(node.url) },
      { label: t("openNewTab"), action: () => newTab(node.url) },
      { label: t("copyUrl"), action: () => copyText(node.url) },
      { sep: true },
      { label: t("rename"), action: () => renameNode(node) },
      { label: t("deleteBookmark"), danger: true, action: () => deleteNode(node) },
    ]);
  }
}
barEl.oncontextmenu = (e) => {
  if (e.target !== barEl && !e.target.classList.contains("bar-empty")) return;
  e.preventDefault();
  const tab = activeTab();
  showMenu(e.clientX, e.clientY, [
    { label: t("addCurrentBookmark"), disabled: !tab || isHome(tab), action: () => addCurrentBookmark(null) },
    { label: t("newBookmark"), action: () => addBookmark(null) },
    { label: t("newFolder"), action: () => addFolder(null) },
  ]);
};
bookmarksEl.oncontextmenu = (e) => {
  if (e.target !== bookmarksEl) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, [
    { label: t("newBookmark"), action: () => addBookmark(null) },
    { label: t("newFolder"), action: () => addFolder(null) },
  ]);
};

markBookmarkContainer(barEl, () => null);
markBookmarkContainer(bookmarksEl, () => null);
markBookmarkContainer(menuEl, () => menuDropParentId); // undefined = context menu, not a drop container

/* ---------- bookmark actions ---------- */
function targetList(parent) { return parent ? parent.children : bookmarks; }
async function addFolder(parent) {
  const r = await askModal(t("newFolder"), t("folderName"), t("newFolder").replace("…",""));
  if (!r || !r.value) return;
  const node = { id: nodeId(), type: "folder", title: r.value.trim(), children: [] };
  targetList(parent).push(node);
  if (parent) expandedFolders.add(parent.id);
  saveBookmarks(); renderBookmarks();
}
async function addBookmark(parent) {
  const tab = activeTab();
  const r = await askModal(t("newBookmark"), t("name"), tab && !isHome(tab) ? (tab.title || "") : "",
                           t("url"), tab && !isHome(tab) ? tab.url : "");
  if (!r || !r.extra) return;
  const url = normalizeInput(r.extra);
  targetList(parent).push({ id: nodeId(), type: "bookmark", title: r.value.trim() || url, url });
  if (parent) expandedFolders.add(parent.id);
  saveBookmarks(); renderBookmarks(); renderAddress();
}
function addCurrentBookmark(parent) {
  const tab = activeTab();
  if (!tab || isHome(tab)) return;
  targetList(parent).unshift({ id: nodeId(), type: "bookmark", title: tab.title || tab.url, url: tab.url });
  saveBookmarks(); renderBookmarks(); renderAddress();
}
async function renameNode(node) {
  const r = await askModal(t("rename"), t("name"), node.title || "");
  if (!r || !r.value) return;
  node.title = r.value.trim();
  saveBookmarks(); renderBookmarks();
}
function deleteNode(node) {
  const list = parentList(node.id);
  if (!list) return;
  const i = list.findIndex((n) => n.id === node.id);
  if (i >= 0) list.splice(i, 1);
  saveBookmarks(); renderBookmarks(); renderAddress();
}
async function openAll(folder) {
  const urls = folderUrls(folder);
  let first = null;
  for (const url of urls) {
    const t = await newTab(url, false);
    if (!first) first = t;
  }
  if (first) await activateTab(first.id);
}
function toggleBookmark() {
  const tab = activeTab();
  if (!tab || isHome(tab)) return;
  const existing = flattenBookmarks().find((b) => b.url === tab.url);
  if (existing) deleteNode(existing);
  else addCurrentBookmark(null);
}


/* ---------- bookmark drag and drop (v1.0, pointer engine v1.0.1) ----------
   Drag bookmarks/folders left/right in the bar, into folders, out of
   folder dropdowns back to the bar, reorder in dropdowns and the
   sidebar tree. Custom pointer events, not HTML5 drag (unreliable in
   WebView2); a normal click still opens because a drag only starts
   after ~5px of movement. Tree nodes carry stable ids (migration in
   migrateBookmarks) so source/target lookup is reliable after every
   re-render. */
/* PURE-DRAG-START (no DOM, unit-tested in node) */
function findNodeIn(list, id) {
  for (const n of list || []) {
    if (n.id === id) return n;
    if (n.type === "folder") { const f = findNodeIn(n.children, id); if (f) return f; }
  }
  return null;
}
function parentListIn(list, id) {
  if ((list || []).some((n) => n.id === id)) return list;
  for (const n of list || []) if (n.type === "folder") {
    const f = parentListIn(n.children, id); if (f) return f;
  }
  return null;
}
function isDescendant(node, id) {
  if (!node || node.type !== "folder") return false;
  return (node.children || []).some((c) => c.id === id || isDescendant(c, id));
}
/* Move node dragId relative to targetId: position "before" | "after" |
   "into" (target must be a folder), or targetId null + parentId to
   append into that folder (parentId null = root end). Mutates list.
   Returns true when the tree changed. A folder can never be dropped
   into itself or its own descendant. */
function moveBookmarkNode(list, dragId, targetId, position, parentId) {
  if (!dragId || dragId === targetId) return false;
  const dragNode = findNodeIn(list, dragId);
  if (!dragNode) return false;
  let destList, destIndex;
  if (targetId) {
    const target = findNodeIn(list, targetId);
    if (!target) return false;
    if (position === "into") {
      if (target.type !== "folder") return false;
      if (dragNode.type === "folder" && (target.id === dragId || isDescendant(dragNode, target.id))) return false;
      destList = target.children; destIndex = destList.length;
    } else {
      if (dragNode.type === "folder" && isDescendant(dragNode, targetId)) return false;
      destList = parentListIn(list, targetId);
      if (!destList) return false;
      destIndex = destList.findIndex((n) => n.id === targetId) + (position === "after" ? 1 : 0);
    }
  } else {
    if (parentId) {
      const parent = findNodeIn(list, parentId);
      if (!parent || parent.type !== "folder") return false;
      if (dragNode.type === "folder" && (parent.id === dragId || isDescendant(dragNode, parent.id))) return false;
      destList = parent.children;
    } else destList = list;
    destIndex = destList.length;
  }
  const srcList = parentListIn(list, dragId);
  const srcIndex = srcList.findIndex((n) => n.id === dragId);
  if (srcList === destList) {
    if (srcIndex === destIndex || srcIndex === destIndex - 1) return false; // no-op
    srcList.splice(srcIndex, 1);
    if (srcIndex < destIndex) destIndex -= 1;
    destList.splice(destIndex, 0, dragNode);
  } else {
    srcList.splice(srcIndex, 1);
    destList.splice(Math.min(destIndex, destList.length), 0, dragNode);
  }
  return true;
}
/* Tear-out / reattach intent (v1.2.2). The old test only fired when
   dragging DOWN out of the top strip (or right out of the sidebar),
   because pointermove stops at the source window edge: dragging up
   or sideways onto the other Glass window never crossed the old
   out-of-window coordinates, so reattach silently did nothing while
   tear-out (drag down, release) worked. Intent is now displacement
   from the drag start in the strip-crossing axis, any direction,
   plus leaving the strip rect. Dragging back into the strip clears
   it, so plain reordering never tears. rect is the tabstrip (top
   mode) or sidebar (left mode) bounding rect. */
function tabDragOutsideStrip(mode, startX, startY, x, y, rect, viewW, viewH) {
  if (mode === "top") {
    if (y >= rect.top && y <= rect.bottom + 8 && x >= -8 && x <= viewW + 8) return false;
    return y > rect.bottom + 32 || y < rect.top - 12 ||
      Math.abs(y - startY) > 40 || x < -8 || x > viewW + 8;
  }
  if (x >= rect.left && x <= rect.right + 8 && y >= -8 && y <= viewH + 8) return false;
  return x > rect.right + 16 || x < rect.left - 12 ||
    Math.abs(x - startX) > 48 || y < -8 || y > viewH + 8;
}
/* PURE-DRAG-END */

let menuDropParentId = undefined;
function clearDropMarks() {
  document.querySelectorAll(".drop-before,.drop-after,.drop-into")
    .forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-into"));
}
function dropPosition(e, el, node, horizontal) {
  const r = el.getBoundingClientRect();
  const frac = horizontal ? (e.clientX - r.left) / Math.max(r.width, 1)
                          : (e.clientY - r.top) / Math.max(r.height, 1);
  if (node.type === "folder" && frac > 0.28 && frac < 0.72) return "into";
  return frac < 0.5 ? "before" : "after";
}
function canDropBookmark(dragId, node, position) {
  if (!dragId || !node || dragId === node.id) return false;
  const dragNode = findNode(dragId);
  if (!dragNode) return false;
  if (dragNode.type === "folder" && isDescendant(dragNode, node.id)) return false;
  if (position === "into" && node.type !== "folder") return false;
  return true;
}
function canDropBookmarkContainer(dragId, parentId) {
  if (!dragId || parentId === undefined) return false;
  if (!parentId) return true; // root
  const dragNode = findNode(dragId), parent = findNode(parentId);
  if (!dragNode || !parent || parent.type !== "folder") return false;
  return !(dragNode.type === "folder" &&
    (parent.id === dragId || isDescendant(dragNode, parent.id)));
}

/* ---------- pointer drag engine (v1.0.1) ----------
   v1.0 used native HTML5 drag events. In Brian's WebView2 the source
   greyed out (.dragging opacity) and the drop never arrived, so nothing
   could be moved. This engine uses plain pointer events instead:
   pointerdown records a possible drag without touching the event (click
   and right-click keep working), movement past ~5px starts the drag
   with a floating ghost chip, elementFromPoint hit-tests drop targets,
   pointerup drops, Esc / pointercancel / window blur cancel. Every exit
   path removes the ghost, dimming and marks, so the UI can never be
   left greyed or stuck. Dragging over the native page webview stops
   pointer events at that boundary; re-entering the UI with the button
   released cancels cleanly (buttons === 0 check). */
let pointerDrag = null;
let suppressDragClickUntil = 0;
function attachPointerDrag(el, config) {
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || pointerDrag) return;
    if (e.target.closest && e.target.closest("button")) return; // close/delete buttons
    /* v1.2.2: capture tab drags on <body> so pointermove/up keep
       arriving after the cursor leaves this window or crosses the
       native page webview. Without capture, release over the other
       Glass window went to that window and this one only got blur,
       which is why reattach failed. Body, not the tab row: the
       activate-on-pointerdown render rebuilds rows, a captured row
       would be detached. Plain clicks still activate on pointerdown. */
    if (config.kind === "tab") {
      try { document.body.setPointerCapture(e.pointerId); } catch {}
    }
    pointerDrag = {
      ...config,
      sourceEl: el,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      target: null,
      ghost: null,
      hoverKey: null,
      hoverTimer: null,
    };
    /* No preventDefault here: a plain click must still open/activate,
       and right-click menus are untouched (button 2 never starts this). */
  });
}
function positionDragGhost(drag, e) {
  if (!drag.ghost) return;
  const x = Math.min(e.clientX + 14, window.innerWidth - 40);
  const y = Math.min(e.clientY + 14, window.innerHeight - 40);
  drag.ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}
function startPointerDrag(drag, e) {
  drag.active = true;
  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  ghost.appendChild(drag.folder ? folderChip("small") : iconChip(drag.url || "about:blank", "small"));
  const label = document.createElement("span");
  label.className = "drag-ghost-label";
  label.textContent = drag.title || drag.url || "Drag";
  ghost.appendChild(label);
  ghost.style.borderColor = drag.folder ? "#ffffff" : brandColor(drag.url || "about:blank");
  document.body.appendChild(ghost);
  drag.ghost = ghost;
  if (drag.sourceEl && drag.sourceEl.isConnected) drag.sourceEl.classList.add("dragging");
  document.body.classList.add("pointer-dragging");
  positionDragGhost(drag, e);
}
function cleanupPointerDrag(drag) {
  if (!drag) return;
  if (drag.kind === "tab") {
    try { document.body.releasePointerCapture(drag.pointerId); } catch {}
  }
  clearTimeout(drag.hoverTimer);
  if (drag.ghost) drag.ghost.remove();
  if (drag.sourceEl) drag.sourceEl.classList.remove("dragging");
  document.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
  clearDropMarks();
  document.body.classList.remove("pointer-dragging");
  if (pointerDrag === drag) pointerDrag = null;
}
function cancelPointerDrag(reason) {
  const drag = pointerDrag;
  if (!drag) return;
  const wasActive = drag.active;
  /* Escape cancels for real. Blur / lost release after dragging far
     out of the strip is a drop (release happened over the page or
     the other window and pointerup never reached us). */
  const tearTab = wasActive && reason !== "escape" &&
    drag.kind === "tab" && drag.outsideStrip
    ? tabs.find((tb) => tb.id === drag.id) : null;
  cleanupPointerDrag(drag);
  if (wasActive) suppressDragClickUntil = Date.now() + 250;
  /* Released over the page/other window after dragging the tab far
     out of its strip: that is a tear-out / reattach drop. */
  if (tearTab) moveTabToWindow(tearTab, "auto");
}
/* v1.2 tear-out: move a tab to a new Glass window, or reattach it
   in the Glass window under the cursor (Rust decides). The page
   reloads there; this window closes the tab locally. */
const moveInFlight = new Set();
function reattachLog(message) {
  try { invoke("log_reattach_debug", { message: WIN_LABEL + " " + message }).catch(() => {}); } catch {}
}
async function moveTabToWindow(tab, mode) {
  /* Home tabs tear out too (v1.2.1): payload url "" means Glass home
     in the receiving window. Reentrancy guard: a drag release can
     fire pointerup and blur-cancel back to back, and two concurrent
     moves of the same tab crashed the second tear-out. */
  if (!tab || moveInFlight.has(tab.id)) return;
  moveInFlight.add(tab.id);
  try { await moveTabToWindowInner(tab, mode || "auto"); }
  finally { moveInFlight.delete(tab.id); }
}
/* Pure source-cleanup decision (v1.2.6, unit-tested in node).
   Brian's log: glass2 reattach outcome tabs=2 on every pop-in and
   no close_glass_window line ever followed. allow_new=false in the
   same log proves glass2 held ONE tab when the move started, so a
   second copy of the moved tab appeared in the source window
   during the await (the tab-reattach event also landing back in
   the source), removal of the original left that copy behind,
   the count never reached zero and windows/tabs multiplied.
   Remove the moved tab plus any same-url tab that was not in the
   pre-move snapshot; pre-existing duplicate tabs are untouched. */
function movedTabCleanup(list, movedId, movedUrl, beforeIds) {
  const before = new Set(beforeIds || []);
  const keep = [], removed = [];
  for (const tb of list) {
    const isMoved = tb.id === movedId;
    const isSelfCopy = !isMoved && !before.has(tb.id)
      && (tb.url || "") === (movedUrl || "");
    (isMoved || isSelfCopy ? removed : keep).push(tb);
  }
  return { keep, removed };
}
async function moveTabToWindowInner(tab, mode) {
  const moveId = WIN_LABEL + ":" + tab.id + ":" + Date.now();
  const beforeIds = tabs.map((tb) => tb.id);
  const payload = JSON.stringify({ url: tab.url || "", home: isHome(tab),
    moveId, sourceLabel: WIN_LABEL,
    title: tab.title || "",
    pinned: !!tab.pinned && !isHome(tab), extPanel: tab.extPanel || null });
  let outcome = "";
  try {
    outcome = await invoke("move_tab_window", { tabJson: payload,
      sourceLabel: WIN_LABEL, forceNew: mode === "new",
      targetOther: mode === "other",
      allowNew: tabs.length >= 2 });
  } catch (e) { reattachLog("move error mode=" + mode + " " + e); setStatus(String(e)); return; }
  if (!outcome || outcome.startsWith("none")) {
    reattachLog("move outcome mode=" + mode + " outcome=" + outcome + " tabs=" + tabs.length);
    /* Diagnostic toast (v1.2.2): a failed reattach used to be silent. */
    setStatus(t(outcome === "none:no-other" ? "reattachNoOther" : "reattachNoTarget") + " (" + outcome + ")");
    return;
  }
  /* Successful move: the tab now lives in the other window, so it
     must leave this window's strip before anything else runs.
     Log AFTER removal so tabs= is the real remaining count. */
  const idx = tabs.findIndex((tb) => tb.id === tab.id);
  const cleanup = movedTabCleanup(tabs, tab.id, tab.url || "", beforeIds);
  tabs = cleanup.keep;
  reattachLog("move outcome mode=" + mode + " outcome=" + outcome
    + " removed=" + cleanup.removed.length + " tabs=" + tabs.length);
  for (const gone of cleanup.removed) {
    gone.closing = true;
    if (gone.created) { try { await invoke("close_tab", { id: gone.id }); } catch {} }
  }
  render();
  if (!tabs.length) {
    if (!IS_MAIN_WINDOW && appWindow) {
      /* Empty tear-out window closes itself, but delayed: closing
         synchronously inside the move crashed on repeat tear-out
         while Rust events for the moved tab were still in flight.
         Clear its session key so the tab is not resurrected as an
         orphan on next start (it lives in the other window now). */
      try { localStorage.removeItem(SESSION_KEY); } catch {}
      sessionReady = false;
      clearTimeout(sessionSaveTimer); sessionSaveTimer = null;
      /* v1.2.5: destroy the empty window from Rust via the window
         registry. JS appWindow.close() alone left empty windows
         behind (errors were swallowed). Keep the 350 ms delay so
         in-flight move events settle, log every step, and fall
         back to the JS close only if Rust cannot resolve it. */
      setTimeout(async () => {
        reattachLog("closing empty window label=" + WIN_LABEL);
        try {
          const closed = await invoke("close_glass_window", { label: WIN_LABEL });
          reattachLog("close_glass_window outcome=" + closed);
        } catch (e) {
          reattachLog("close_glass_window failed: " + e + ", falling back to appWindow.close()");
          try { await appWindow.close(); }
          catch (e2) { reattachLog("appWindow.close() failed: " + e2); }
        }
      }, 350);
      return;
    }
    await newTab("");
  } else if (activeId === tab.id) {
    activeId = tabs[Math.min(Math.max(idx, 0), tabs.length - 1)].id;
    lastBounds = null;
    render(); await syncVisibility(false, true);
  } else {
    render();
  }
  saveSessionNow();
  setStatus(t(outcome.startsWith("reattach:") ? "tabMovedOtherWindow" : "tabMovedWindow"));
}
function scheduleDragHover(drag, key, action) {
  if (drag.hoverKey === key) return;
  clearTimeout(drag.hoverTimer);
  drag.hoverKey = key;
  drag.hoverTimer = null;
  if (!key || !action) return;
  drag.hoverTimer = setTimeout(() => {
    drag.hoverTimer = null;
    if (pointerDrag === drag && drag.active && drag.hoverKey === key) action();
  }, 600);
}
function bookmarkTargetAt(drag, e) {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || !hit.closest) return null;
  const overflow = hit.closest("#bar-overflow");
  if (overflow) return { kind: "overflow", el: overflow, parentId: null };
  const el = hit.closest("[data-node-id]");
  if (el) {
    const node = findNode(el.dataset.nodeId);
    if (node) {
      const pos = dropPosition(e, el, node, el.classList.contains("bar-item"));
      if (!canDropBookmark(drag.id, node, pos)) return { kind: "invalid", el, node, pos };
      return { kind: "node", el, node, pos };
    }
  }
  const container = hit.closest("[data-bookmark-container]");
  if (container && container._bookmarkParentIdFn) {
    const parentId = container._bookmarkParentIdFn();
    if (canDropBookmarkContainer(drag.id, parentId))
      return { kind: "container", el: container, parentId };
    return { kind: "invalid", el: container };
  }
  return null;
}
function tabTargetAt(drag, e) {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || !hit.closest) return null;
  const el = hit.closest("[data-tab-id]");
  if (!el || el.dataset.tabId === drag.id) return null;
  const dragTab = tabs.find((t) => t.id === drag.id);
  const targetTab = tabs.find((t) => t.id === el.dataset.tabId);
  if (!dragTab || !targetTab || !!dragTab.pinned !== !!targetTab.pinned) return null;
  const r = el.getBoundingClientRect();
  const horizontal = el.classList.contains("top-tab");
  const frac = horizontal ? (e.clientX - r.left) / Math.max(r.width, 1)
                          : (e.clientY - r.top) / Math.max(r.height, 1);
  return { kind: "tab", el, tab: targetTab, pos: frac < 0.5 ? "before" : "after" };
}
function shortcutTargetAt(drag, e) {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || !hit.closest) return null;
  const el = hit.closest("[data-shortcut-index]");
  if (!el) return null;
  const index = Number(el.dataset.shortcutIndex);
  if (!Number.isInteger(index) || index === drag.index) return null;
  const r = el.getBoundingClientRect();
  const frac = (e.clientX - r.left) / Math.max(r.width, 1);
  return { kind: "shortcut", el, index, pos: frac < 0.5 ? "before" : "after" };
}
function updatePointerDragTarget(drag, e) {
  const target = drag.kind === "bookmark" ? bookmarkTargetAt(drag, e)
    : drag.kind === "shortcut" ? shortcutTargetAt(drag, e)
    : tabTargetAt(drag, e);
  drag.target = target;
  clearDropMarks();
  if (!target || target.kind === "invalid") {
    scheduleDragHover(drag, null, null);
    return;
  }
  if (target.kind === "node") {
    target.el.classList.add(target.pos === "into" ? "drop-into" : "drop-" + target.pos);
    if (target.node.type === "folder" && target.pos === "into") {
      const el = target.el, node = target.node;
      if (el.classList.contains("bar-item") || el.classList.contains("menu-item")) {
        /* Hovering a folder opens it so subfolders are reachable; the
           menu stays open during the drag (overlay keeps page hidden),
           and dropping on the opened menu's empty area lands inside. */
        scheduleDragHover(drag, "folder:" + node.id, () => {
          const r = el.getBoundingClientRect();
          if (el.classList.contains("menu-item")) folderMenu(node, r.right - 12, r.top);
          else folderMenu(node, r.left, r.bottom + 4);
        });
      } else if (el.classList.contains("bookmark") && !expandedFolders.has(node.id)) {
        scheduleDragHover(drag, "expand:" + node.id, () => {
          expandedFolders.add(node.id);
          renderSidebarBookmarks();
        });
      } else scheduleDragHover(drag, null, null);
    } else scheduleDragHover(drag, null, null);
  } else if (target.kind === "overflow") {
    target.el.classList.add("drop-into");
    scheduleDragHover(drag, "overflow", () => {
      const r = target.el.getBoundingClientRect();
      folderMenu({ title: "Bookmarks", children: bookmarks }, r.right - 220, r.bottom + 4);
    });
  } else if (target.kind === "container") {
    target.el.classList.add("drop-into");
    scheduleDragHover(drag, null, null);
  } else if (target.kind === "tab" || target.kind === "shortcut") {
    target.el.classList.add("drop-" + target.pos);
    scheduleDragHover(drag, null, null);
  }
}
function performPointerDrop(drag) {
  const target = drag.target;
  if (!target || target.kind === "invalid") return;
  if (drag.kind === "bookmark") {
    let moved = false, intoId = null;
    if (target.kind === "node") {
      moved = canDropBookmark(drag.id, target.node, target.pos) &&
        moveBookmarkNode(bookmarks, drag.id, target.node.id, target.pos, null);
      if (moved && target.pos === "into") intoId = target.node.id;
    } else if (target.kind === "container" || target.kind === "overflow") {
      moved = canDropBookmarkContainer(drag.id, target.parentId) &&
        moveBookmarkNode(bookmarks, drag.id, null, "into", target.parentId);
      if (moved) intoId = target.parentId;
    }
    if (moved) {
      if (intoId) expandedFolders.add(intoId);
      saveBookmarks(); renderBookmarks(); renderAddress();
      hideMenu();
      setStatus(t("bookmarkMoved"));
    }
  } else if (drag.kind === "tab" && target.kind === "tab") {
    const from = tabs.findIndex((t) => t.id === drag.id);
    const dragTab = tabs[from];
    if (dragTab && !!dragTab.pinned === !!target.tab.pinned) {
      tabs.splice(from, 1);
      const to = tabs.findIndex((t) => t.id === target.tab.id) + (target.pos === "after" ? 1 : 0);
      tabs.splice(to, 0, dragTab);
      renderTabs(); saveSessionNow();
      setStatus(t("tabMoved"));
    }
  } else if (drag.kind === "shortcut" && target.kind === "shortcut") {
    const next = moveShortcut(shortcuts, drag.index, target.index, target.pos === "after");
    if (next.some((item, i) => item !== shortcuts[i])) {
      shortcuts = next;
      saveShortcuts(); renderTiles();
      setStatus(t("shortcutMoved"));
    }
  }
}
window.addEventListener("pointermove", (e) => {
  clearTimeout(dragBlurTimer);
  const drag = pointerDrag;
  if (!drag || e.pointerId !== drag.pointerId) return;
  /* Released over the native page webview or outside the window: the
     pointerup never reached us. Cancel instead of staying greyed. */
  if (e.pointerType === "mouse" && e.buttons === 0) { cancelPointerDrag(); return; }
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) return;
    startPointerDrag(drag, e);
  }
  e.preventDefault();
  positionDragGhost(drag, e);
  if (drag.kind === "tab") {
    /* Tear-out / reattach intent, any direction (see
       tabDragOutsideStrip). With pointer capture these coordinates
       keep arriving outside the window, negative included. */
    const rect = (settings.tabsPosition === "top"
      ? $("tabstrip") : $("sidebar")).getBoundingClientRect();
    drag.outsideStrip = tabDragOutsideStrip(settings.tabsPosition,
      drag.startX, drag.startY, e.clientX, e.clientY,
      rect, window.innerWidth, window.innerHeight);
  }
  updatePointerDragTarget(drag, e);
}, { passive: false });
window.addEventListener("pointerup", (e) => {
  clearTimeout(dragBlurTimer);
  const drag = pointerDrag;
  if (drag && drag.kind === "tab") reattachLog("pointerup x=" + e.clientX + " y=" + e.clientY + " outsideStrip=" + !!drag.outsideStrip + " active=" + drag.active);
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.active) { cleanupPointerDrag(drag); return; } // plain click, let it through
  e.preventDefault();
  updatePointerDragTarget(drag, e); // final hit test at release point
  const target = drag.target;
  /* outsideStrip wins over a same-window hit test: with capture the
     coordinates can map onto this window's strip while the cursor is
     physically over the other Glass window on top of it. */
  const tearTab = drag.kind === "tab" && drag.outsideStrip
    ? tabs.find((tb) => tb.id === drag.id) : null;
  cleanupPointerDrag(drag);
  suppressDragClickUntil = Date.now() + 250;
  drag.target = target;
  if (tearTab) moveTabToWindow(tearTab, "auto");
  else performPointerDrop(drag);
});
window.addEventListener("pointercancel", (e) => {
  if (pointerDrag && e.pointerId === pointerDrag.pointerId) cancelPointerDrag();
});
let dragBlurTimer = null;
window.addEventListener("blur", () => {
  /* v1.2.3: a focus steal (the old visible CMD window, or crossing
     to the other Glass window) fired blur mid-drag and the drag
     was treated as dropped/cancelled. Give pointermove/up 300 ms
     to prove the drag is still alive before acting on blur. */
  if (!pointerDrag || !pointerDrag.active) { cancelPointerDrag("blur"); return; }
  reattachLog("blur during drag outsideStrip=" + !!pointerDrag.outsideStrip);
  clearTimeout(dragBlurTimer);
  dragBlurTimer = setTimeout(() => cancelPointerDrag("blur"), 300);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pointerDrag) {
    e.preventDefault(); e.stopPropagation();
    cancelPointerDrag("escape");
  }
}, true);
/* Swallow the click that follows a completed/cancelled drag so the
   bookmark does not open and the tab does not activate after dropping. */
document.addEventListener("click", (e) => {
  if (Date.now() < suppressDragClickUntil) {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
  }
}, true);

/* Make an element a bookmark pointer-drag source. Drop targets are
   found by hit testing (data-node-id), so every rendered copy of a node
   (bar, dropdown, sidebar, overflow) works as both source and target.
   opts.openOnHover is kept for call-site compatibility; folder hover
   opening is handled in updatePointerDragTarget. */
function makeBookmarkDraggable(el, node, opts) {
  el.dataset.nodeId = node.id;
  attachPointerDrag(el, {
    kind: "bookmark",
    id: node.id,
    title: node.title || node.url,
    url: node.url || "",
    folder: node.type === "folder",
  });
}
/* Mark a container whose empty area is a drop target: append to that
   list (parentId null = root, undefined = not a drop container). */
function markBookmarkContainer(el, parentIdFn) {
  el.dataset.bookmarkContainer = "1";
  el._bookmarkParentIdFn = parentIdFn;
}

/* ---------- tabs ---------- */
/* An extension panel (or a link) tried to open Chrome's internal
   new-tab page, e.g. chrome-search://local-ntp/local-ntp.html, which
   does not exist in WebView2 and used to land on the Edge
   ERR_INVALID_URL page. Convert the tab to Glass home instead, keep
   the panel title, and keep the explanation in the status line until
   the next genuine navigation. The hidden webview is reused when the
   user navigates this tab somewhere real. */
async function convertTabToHome(tab, attemptedUrl, opts) {
  if (!tab) return;
  const panel = tab.extPanel;
  tab.url = ""; tab.loading = false; tab.notHome = false;
  tab.color = null; tab.colorOrigin = null;
  if (panel && !(opts && opts.fromUser)) {
    tab.title = panel.name + " (" + panel.kind + ")";
    tab.internalRedirect = true;
    tab.statusNote = panel.name + " tried to open Chrome's new tab page, " +
      "which does not exist in Glass/WebView2. Panel: " + panel.url +
      "; tried: " + attemptedUrl;
  } else {
    tab.title = ""; tab.extPanel = null; tab.internalRedirect = true;
    tab.statusNote = "Chrome's new tab page does not exist in " +
      "Glass/WebView2, showing Glass home instead. Tried: " + attemptedUrl;
  }
  tab.statusNoteUrl = null;
  render();
  if (tab.id === activeId) {
    setStatus(tab.statusNote);
    await syncVisibility(true, false); // hide page webview, show Glass home
    render(); renderAddress();
  }
}
async function newTab(url, activate, opts) {
  if (activate === undefined) activate = true;
  opts = opts || {};
  counter += 1;
  /* Panel identity is set BEFORE the webview is created, so a redirect
     event during load already knows which extension it belongs to. */
  const tab = { id: WIN_LABEL + "_" + String(counter), url: url || "", title: opts.title || "",
    internal: opts.internal || null, justOpened: Date.now(), closing: false,
    loading: false, created: false, pinned: !!opts.pinned && !!url, muted: false,
    pendingRestore: false,
    extPanel: opts.extPanel || null, statusNote: opts.statusNote || null,
    statusNoteUrl: opts.statusNoteUrl || null, internalRedirect: false,
    notHome: false, createError: null };
  tabs.push(tab); // pinned tabs stay at top because togglePin reorders
  glog("tabs", "new tab internal=" + (tab.internal || "-") + " host=" + (hostOf(url || "") || "-"));
  if (activate) activeId = tab.id;
  render();
  const internal = !!url && isInternalNewTabUrl(url, { includeBlank: !!tab.extPanel });
  const blankHome = url === "about:blank" && !tab.extPanel;
  if (internal) {
    /* Never create a webview for an internal new-tab URL. A caller may
       supply its own status note (extension-opened window). */
    const note = opts.statusNote;
    await convertTabToHome(tab, url);
    if (note && !tab.extPanel) {
      tab.statusNote = note;
      if (activate) setStatus(note);
    }
  } else if (blankHome) {
    tab.url = ""; // window.open("about:blank") is a home tab in Glass
  } else if (opts.internal) {
    tab.url = "glass://" + opts.internal;
    tab.title = opts.internal === "history" ? t("history") : opts.internal === "log" ? t("errorLog") : t("downloads");
  } else if (url && opts.deferLoad) {
    /* Session restore shell: title/favicon/address show immediately,
       the webview is created by loadRestoredTab() (active tab first,
       the rest staggered) so startup does not load 20 pages at once. */
    tab.pendingRestore = true;
  } else if (url) {
    try { await ensureWebview(tab, url); }
    catch (e) {
      tab.createError = String(e);
      if (isInternalNewTabUrl(url, { includeBlank: !!tab.extPanel })) {
        await convertTabToHome(tab, url);
      } else if (tab.extPanel) {
        /* Exact attempted panel URL stays visible with the error; no
           silent fallback to any default page. */
        tab.statusNote = "Could not open " + tab.extPanel.name + " " +
          tab.extPanel.kind + ": " + url + " (" + e + ")";
        tab.statusNoteUrl = url;
        if (activate) setStatus(tab.statusNote);
      } else if (activate) setStatus(t("couldNotOpen", { e }));
    }
  }
  await syncVisibility(!activate, activate && !!tab.url); // background tabs stay hidden
  render();
  if (activate && tab.statusNote) setStatus(tab.statusNote);
  if (activate && !tab.url) { clearHomeSearch(); addressDirty = false; addressEl.value = ""; $("home-search").focus(); }
  return tab;
}
async function ensureWebview(tab, url) {
  if (isInternalNewTabUrl(url, { includeBlank: !!tab.extPanel }))
    throw new Error("internal new-tab URL does not exist in Glass/WebView2: " + url);
  const r = contentRect();
  await invoke("create_tab", { id: tab.id, windowLabel: WIN_LABEL, url, ...r });
  tab.created = true;
  lastBounds = r;
  applyZoom(tab);
  /* Startup overlap fix: a freshly created background webview must
     never paint over the active tab. Re-assert visibility so only
     the active tab is shown, however many restored tabs load. */
  if (tab.id !== activeId) { try { await invoke("show_tab", { id: activeId && !isHome(activeTab()) && !isInternalPage(activeTab()) ? activeId : null, focus: false, windowLabel: WIN_LABEL }); } catch {} }
}
async function loadRestoredTab(tab) {
  if (!tab || tab.created || !tab.pendingRestore) return;
  if (!tabs.includes(tab)) return; // closed before its stagger slot
  tab.pendingRestore = false;
  tab.loading = true; renderTabs();
  try {
    await ensureWebview(tab, tab.url);
  } catch (e) {
    tab.createError = String(e); tab.loading = false;
    if (isInternalNewTabUrl(tab.url, { includeBlank: !!tab.extPanel })) {
      await convertTabToHome(tab, tab.url);
      return;
    }
    if (tab.extPanel) {
      tab.statusNote = "Could not restore " + tab.extPanel.name + " " +
        tab.extPanel.kind + ": " + tab.url + " (" + e + ")";
      tab.statusNoteUrl = tab.url;
    } else {
      tab.statusNote = "Could not restore page: " + tab.url + " (" + e + ")";
      tab.statusNoteUrl = tab.url;
    }
    if (tab.id === activeId) setStatus(tab.statusNote);
  }
  render();
  await syncVisibility(true, false); // only active tab visible, always
}
/* Startup: restore the saved session (default on) or open one home
   tab. Shells for every tab appear at once in saved order with saved
   titles/pinned state; the previously active tab loads first and is
   shown, the rest reload staggered 150 ms apart in the background.
   Activating a still-pending tab loads it immediately. */
async function restoreSessionOrHome() {
  restoringSession = true;
  /* Tear-out window: start with exactly the handed-off tab. */
  if (!IS_MAIN_WINDOW) {
    let handed = null;
    try {
      const raw = await invoke("take_window_handoff", { label: WIN_LABEL });
      if (raw) handed = JSON.parse(raw);
    } catch {}
    restoringSession = false;
    if (handed && (handed.url || handed.home)) {
      await newTab(handed.url || "", true, { title: handed.title || "",
        pinned: !!handed.pinned, extPanel: handed.extPanel || null });
    } else {
      await newTab("");
    }
    sessionReady = true;
    saveSessionNow();
    return;
  }
  let session = { tabs: [], activeIndex: -1 };
  if (settings.restoreTabs === false) {
    try { localStorage.removeItem(SESSION_KEY); } catch {}
  } else {
    session = deserializeSession(load(SESSION_KEY, null));
    /* Tabs from tear-out windows of the last run come back here,
       so closing Glass with several windows loses nothing. */
    try {
      const orphanKeys = Object.keys(localStorage)
        .filter((k) => k.startsWith("glass.session.glass"));
      for (const key of orphanKeys) {
        const extra = deserializeSession(load(key, null));
        for (const entry of extra.tabs) if (entry.url) session.tabs.push(entry);
        localStorage.removeItem(key);
      }
      session.tabs = session.tabs.slice(0, SESSION_MAX_TABS);
    } catch {}
  }
  const realTabs = session.tabs.filter((t) => t.url);
  if (!realTabs.length) {
    restoringSession = false;
    await newTab("");
    sessionReady = true;
    saveSessionNow();
    return;
  }
  const shells = [];
  for (const entry of session.tabs) {
    if (!entry.url) continue;
    shells.push(await newTab(entry.url, false, {
      title: entry.title, pinned: entry.pinned,
      extPanel: entry.extPanel || null, deferLoad: true,
    }));
  }
  /* activeIndex counts saved entries; shells skip blank entries, and
     blanks only exist as a sole entry, so map via the real-tab list. */
  const savedActive = session.tabs[session.activeIndex];
  let activeShell = shells[realTabs.indexOf(savedActive)] || shells[0];
  if (!activeShell) activeShell = shells[0];
  activeId = activeShell.id;
  lastBounds = null;
  restoringSession = false;
  sessionReady = true;
  render(); renderAddress(true);
  await syncVisibility(true, false);
  saveSessionNow();
  setStatus(t("restoredTabs", { n: shells.length }));
  glog("session", "restored " + shells.length + " tab(s)");
  await loadRestoredTab(activeShell);
  let slot = 0;
  for (const shell of shells) {
    if (shell === activeShell || !shell.pendingRestore) continue;
    slot += 1;
    setTimeout(() => loadRestoredTab(shell), 150 * slot);
  }
}
async function navigateActive(raw) {
  const typed = String(raw || "").trim();
  if (isInternalNewTabUrl(typed, { includeBlank: true })) {
    /* User typed chrome://newtab / about:blank etc: Glass home, never
       the Edge error page. */
    clearHomeSearch();
    addressDirty = false;
    addressEl.blur();
    let tab = activeTab();
    if (!tab) tab = await newTab("");
    await convertTabToHome(tab, typed, { fromUser: true });
    return;
  }
  const typedInternal = String(raw || "").trim().toLowerCase()
    .match(/^glass:\/\/(log|history|downloads)\/?$/);
  if (typedInternal) { await openInternalPage(typedInternal[1]); return; }
  const url = normalizeInput(raw);
  if (!url) return;
  clearHomeSearch(); // submitted query must not linger on the next new tab
  addressDirty = false; // submit ends the edit; bar may sync to the real URL
  addressEl.blur(); // keyboard goes to the page, like Chrome after Enter
  let tab = activeTab();
  if (!tab) tab = await newTab("");
  /* User navigation ends any panel/redirect state on this tab. */
  tab.internal = null;
  tab.extPanel = null; tab.statusNote = null; tab.statusNoteUrl = null;
  tab.internalRedirect = false; tab.notHome = false; tab.createError = null;
  tab.pendingRestore = false; // user navigation supersedes restore load
  /* Keep the extracted colour on same-origin navigation (SPA/reload);
     only a genuinely different site clears it, and even then the known
     brand colour tints immediately so there is no colourless gap. */
  if (originOf(url) !== tab.colorOrigin) { tab.color = null; tab.colorOrigin = null; }
  tab.url = url; tab.loading = true; render(); renderAddress(true);
  try {
    if (!tab.created) await ensureWebview(tab, url);
    else await invoke("navigate_tab", { id: tab.id, url });
  } catch (e) {
    if (isInternalNewTabUrl(url, { includeBlank: true })) await convertTabToHome(tab, url);
    else setStatus(t("couldNotOpen", { e }));
  }
  await syncVisibility(false, document.activeElement !== addressEl); render(); renderAddress(true);
}
async function activateTab(id) {
  hideMenu(); hideAutocomplete(); closeSettings();
  addressDirty = false; // explicit tab switch ends any address edit
  activeId = id; lastBounds = null; render();
  const pending = activeTab();
  if (pending && pending.pendingRestore) await loadRestoredTab(pending);
  await syncVisibility(false, true); scheduleTabColor(activeTab());
  saveSessionNow(); // active tab is part of the session
  setStatus(activeTab() && activeTab().statusNote ? activeTab().statusNote : "");
}
async function closeTab(id) {
  let idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0 || tabs[idx].closing) return;
  /* Quick 120ms close animation, transform/opacity only so fixed
     tab sizes and the close X position never move. */
  tabs[idx].closing = true;
  renderTabs();
  await new Promise((r) => setTimeout(r, 120));
  idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const [tab] = tabs.splice(idx, 1);
  if (tab.created) { try { await invoke("close_tab", { id }); } catch {} }
  if (activeId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)];
    activeId = next ? next.id : null;
    lastBounds = null;
    if (!next) { await newTab(""); saveSessionNow(); return; }
    setStatus(next.statusNote || "");
  }
  render(); await syncVisibility(false, true);
  saveSessionNow(); // a closed tab must stay closed after restart
}
async function closeMany(ids) {
  for (const id of ids) await closeTab(id);
}
function togglePin(tab) {
  tab.pinned = !tab.pinned;
  tabs = tabs.filter((t) => t.id !== tab.id);
  if (tab.pinned) {
    const lastPinned = tabs.map((t) => t.pinned).lastIndexOf(true);
    tabs.splice(lastPinned + 1, 0, tab);
  } else {
    const firstUnpinned = tabs.findIndex((t) => !t.pinned);
    if (firstUnpinned < 0) tabs.push(tab); else tabs.splice(firstUnpinned, 0, tab);
  }
  renderTabs(); saveSessionNow();
}
async function toggleMute(tab) {
  tab.muted = !tab.muted;
  try { await invoke("tab_action", { id: tab.id, action: tab.muted ? "mute" : "unmute" }); } catch {}
  renderTabs();
  setStatus(tab.muted ? t("mediaMuted") : t("mediaUnmuted"));
}
function pushHistory(tab, countVisit) {
  if (!tab.url || tab.url === "about:blank") return;
  if (isInternalNewTabUrl(tab.url, { includeBlank: true })) return;
  if (/^(chrome|edge)-extension:/i.test(tab.url)) return; // panels are not history
  if (/^glass:/i.test(tab.url)) return;
  const prev = history.find((h) => h.url === tab.url);
  const count = (prev ? (prev.count || 1) : 0) + (countVisit ? 1 : (prev ? 0 : 1));
  history = history.filter((h) => h.url !== tab.url);
  history.unshift({ url: tab.url, title: tab.title || (prev && prev.title) || tab.url, at: Date.now(), count });
  history = history.slice(0, 200);
  save("glass.history", history);
  renderRecent();
}

/* ---------- events from Rust ---------- */
async function wireEvents() {
  await listen("tab-internal-newtab", (e) => {
    /* Rust denied a Chrome/Edge internal new-tab navigation. Convert
       the tab to Glass home; panel tabs keep their title and get the
       explanation in the status line. */
    const tab = tabs.find((t) => t.id === e.payload.id); if (!tab) return;
    convertTabToHome(tab, e.payload.url);
  });
  await listen("tab-url", (e) => {
    const tab = tabs.find((t) => t.id === e.payload.id); if (!tab) return;
    const url = e.payload.url || "";
    /* Internal new-tab URL (about:blank only counts for panel tabs):
       convert to Glass home instead of showing the Edge error page. */
    if (isInternalNewTabUrl(url, { includeBlank: !!tab.extPanel })) {
      convertTabToHome(tab, url);
      return;
    }
    const wasHome = isHome(tab);
    tab.notHome = url === "about:blank";
    /* A status note (exact panel URL, redirect explanation) persists
       until the next genuine navigation away from its URL. */
    if (tab.statusNote && !(tab.statusNoteUrl &&
        (url === tab.statusNoteUrl || url.startsWith(tab.statusNoteUrl)))) {
      tab.statusNote = null; tab.statusNoteUrl = null;
      tab.internalRedirect = false;
      if (!isExtensionUrl(url)) tab.extPanel = null;
    }
    /* Same-origin SPA navigation keeps the stored colour; a cross-origin
       jump clears it so the old site's tint cannot linger. */
    if (originOf(url) !== tab.colorOrigin) { tab.color = null; tab.colorOrigin = null; }
    tab.url = url; tab.loading = true;
    if (tab.id === activeId) setStatus(tab.statusNote || tab.url);
    renderTabs(); renderAddress(); // guarded: never touches a dirty address bar
    /* A converted home tab whose hidden page navigated somewhere real
       on its own must show the page again, not stay on Glass home. */
    if (wasHome && !isHome(tab) && tab.id === activeId) syncVisibility(true, false);
  });
  await listen("tab-loading", (e) => {
    const tab = tabs.find((t) => t.id === e.payload.id); if (!tab) return;
    if (e.payload.url &&
        isInternalNewTabUrl(e.payload.url, { includeBlank: !!tab.extPanel })) {
      convertTabToHome(tab, e.payload.url);
      return;
    }
    const wasHome = isHome(tab);
    tab.loading = !!e.payload.loading;
    if (e.payload.url) {
      tab.url = e.payload.url;
      tab.notHome = tab.url === "about:blank";
    }
    if (!tab.loading) {
      pushHistory(tab, true);
      if (tab.id === activeId) {
        /* A status note (exact attempted panel URL / redirect reason)
           is never cleared by page-load events, only by navigating
           somewhere else. */
        if (tab.statusNote) setStatus(tab.statusNote);
        else if (/^(chrome|edge)-extension:/i.test(tab.url || ""))
          setStatus("Extension page: " + tab.url + " (error here? screenshot incl. address bar)");
        else setStatus("");
      }
      if (tab.id === activeId) scheduleTabColor(tab, true);
      applyZoom(tab);
    }
    renderTabs(); renderAddress();
    if (wasHome && !isHome(tab) && tab.id === activeId) syncVisibility(true, false);
  });
  await listen("tab-title", (e) => {
    const tab = tabs.find((t) => t.id === e.payload.id); if (!tab) return;
    /* After an internal redirect the panel title stays, so Brian can
       see which extension redirected; an error-page title must not
       overwrite it. */
    if (tab.internalRedirect && isHome(tab)) return;
    tab.title = e.payload.title || tab.title; pushHistory(tab); renderTabs();
  });
  await listen("tab-color", (e) => {
    const tab = tabs.find((t) => t.id === e.payload.id); if (!tab) return;
    const origin = originOf(e.payload.url || tab.url);
    if (origin && origin !== originOf(tab.url)) return; // stale answer, tab moved on
    const rgb = parseColor(e.payload.title);
    if (isColoured(rgb)) {
      tab.color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
      tab.colorOrigin = origin;
    } else if (tab.color && tab.colorOrigin === origin) {
      /* Dark/transparent answer for the same site: keep the good colour.
         This was the 2-second gradient bug. */
      return;
    } else {
      tab.color = null; tab.colorOrigin = null; // brand fallback may still tint
    }
    renderTabs();
  });
  await listen("fill-result", (e) => {
    setStatus(e.payload.title === "filled" ? t("loginFilled") : t("noLoginFields"));
  });
  await listen("tab-new-window", (e) => {
    /* Extension-opened windows (onboarding, options, control panels)
       arrive here too and open as normal tabs, chrome-extension:// and
       edge-extension:// included, instead of an Edge error page.
       An internal Chrome/Edge new-tab URL becomes a Glass home tab. */
    const url = e.payload || "";
    if (isInternalNewTabUrl(url)) {
      newTab(url, true, { statusNote:
        "An extension tried to open Chrome's new tab page, which does " +
        "not exist in Glass/WebView2, showing Glass home instead. Tried: " + url });
    } else if (/^(chrome|edge)-extension:/i.test(url)) {
      newTab(url, true, { statusNote: "Extension opened a page: " + url,
                          statusNoteUrl: url });
    } else {
      newTab(url);
    }
  });
  await listen("download-event", (e) => onDownloadEvent(e.payload));
  const seenReattach = new Set();
  const recentReattach = new Map();
  await listen("tab-reattach", async (e) => {
    /* A tab dragged from another Glass window landed here. */
    let handed = null;
    try { handed = JSON.parse(e.payload || "null"); } catch {}
    if (!handed || (!handed.url && !handed.home)) return;
    /* v1.2.6: never accept our own move back. The event landing
       in the source window re-added the tab there during the move,
       so the source count never reached zero and empty windows
       multiplied (Brian's log: reattach tabs=2 every time). */
    if (handed.sourceLabel === WIN_LABEL
        || (handed.moveId && handed.moveId.startsWith(WIN_LABEL + ":"))) {
      reattachLog("ignored own tab-reattach moveId=" + (handed.moveId || ""));
      return;
    }
    if (handed.moveId) {
      if (seenReattach.has(handed.moveId)) return;
      seenReattach.add(handed.moveId);
    }
    /* Same source + url re-delivered within 10 s is a duplicate
       delivery, not a second tab Brian asked for. */
    const dupeKey = (handed.sourceLabel || "") + "|" + (handed.url || "");
    const now = Date.now();
    if (now - (recentReattach.get(dupeKey) || 0) < 10000) {
      reattachLog("ignored duplicate tab-reattach url=" + (handed.url || ""));
      return;
    }
    recentReattach.set(dupeKey, now);
    await newTab(handed.url || "", true, { title: handed.title || "",
      pinned: !!handed.pinned, extPanel: handed.extPanel || null });
    setStatus(t("tabReattached"));
    saveSessionNow();
  });
  await listen("tab-fullscreen", async (e) => {
    const on = e.payload && e.payload.title === "1";
    glog("fullscreen", "fullscreen " + (on ? "on" : "off"));
    document.body.classList.toggle("fullscreen", !!on);
    if (appWindow) { try { await appWindow.setFullscreen(!!on); } catch {} }
    lastBounds = null;
    setTimeout(() => { syncBounds(true); scheduleBounds(); }, 60);
  });
  /* Page-focused hotkeys from Rust (AcceleratorKeyPressed whitelist
     in lib.rs). Payload is one fixed identifier string; executeHotkey
     re-checks it against the same whitelist. */
  await listen("glass-hotkey", (e) => executeHotkey(e.payload));
}

/* ---------- UI wiring ---------- */
$("new-tab").onclick = () => newTab("");
$("new-tab-top").onclick = () => newTab(""); // always Glass home, extension new-tab overrides are ignored
/* Back/forward/reload only on a real page: on a home tab (including one
   converted from an internal redirect) the hidden webview must not be
   driven back to the page that redirected. */
function activeTabAction(action) {
  const tab = activeTab();
  if (tab && tab.created && !isHome(tab))
    invoke("tab_action", { id: tab.id, action }).catch(() => {});
}
$("back").onclick = () => activeTabAction("back");
$("forward").onclick = () => activeTabAction("forward");
$("reload").onclick = () => {
  const b = $("reload");
  b.classList.remove("spin-once"); void b.offsetWidth; b.classList.add("spin-once");
  activeTabAction("reload");
};
$("star").onclick = toggleBookmark;

$("collapse").onclick = () => {
  $("sidebar").classList.add("collapsed"); document.body.classList.add("sidebar-collapsed"); $("expand").classList.remove("hidden");
  scheduleBounds();
};
$("expand").onclick = () => {
  $("sidebar").classList.remove("collapsed"); document.body.classList.remove("sidebar-collapsed"); $("expand").classList.add("hidden");
  scheduleBounds();
};

if (appWindow) {
  $("win-min").onclick = async () => { await capturePageSnapshot(); appWindow.minimize(); };
  $("win-max").onclick = () => appWindow.toggleMaximize();
  $("win-close").onclick = () => appWindow.close();
  $("topbar").addEventListener("dblclick", (e) => { if (e.target === $("topbar")) appWindow.toggleMaximize(); });
}

/* ---------- hotkeys (v1.0.10) ----------
   One action table for both focus states. When the Glass UI has
   focus, the keydown handler below runs it. When a page has focus,
   Rust's WebView2 AcceleratorKeyPressed handler (lib.rs, exact
   whitelist, page JS cannot trigger it) emits "glass-hotkey" with
   one of these fixed identifiers and wireEvents() runs the same
   table. The two paths cannot both fire for one press: focus is in
   exactly one webview. Anything not in the table is ignored. */
function cycleTab(direction) {
  if (tabs.length < 2) return;
  const idx = tabs.findIndex((t) => t.id === activeId);
  const next = tabs[(idx + direction + tabs.length) % tabs.length];
  if (next) activateTab(next.id);
}
function selectTabNumber(n) {
  /* Ctrl+1..8 = that tab, Ctrl+9 = last tab, Chrome style. */
  const tab = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
  if (tab) activateTab(tab.id);
}
function executeHotkey(action) {
  glog("hotkeys", "hotkey " + action);
  switch (action) {
    case "new-tab": newTab(""); break;
    case "close-tab": if (activeId) closeTab(activeId); break;
    case "focus-address":
      hideMenu(); hideAutocomplete(); closeSettings(); closeDownloads();
      addressEl.focus(); addressEl.select();
      break;
    case "reload": $("reload").click(); break;
    case "history": openInternalPage("history"); break;
    case "downloads": openInternalPage("downloads"); break;
    case "zoom-in": { const tb = activeTab(); if (tb) setZoomForActive(nextZoom(zoomForUrl(tb.url), 1)); break; }
    case "zoom-out": { const tb = activeTab(); if (tb) setZoomForActive(nextZoom(zoomForUrl(tb.url), -1)); break; }
    case "zoom-reset": setZoomForActive(Number(settings.defaultZoom) || 1); break;
    case "bookmark": toggleBookmark(); break;
    case "next-tab": cycleTab(1); break;
    case "prev-tab": cycleTab(-1); break;
    case "tab-1": case "tab-2": case "tab-3": case "tab-4": case "tab-5":
    case "tab-6": case "tab-7": case "tab-8": case "tab-9":
      selectTabNumber(Number(action.slice(4)));
      break;
    default: break; // not whitelisted: ignore
  }
}
document.addEventListener("keydown", (e) => {
  if (e.isComposing) return; // never break IME composition
  if ((!e.ctrlKey && !e.metaKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === "tab") {
    e.preventDefault();
    executeHotkey(e.shiftKey ? "prev-tab" : "next-tab");
    return;
  }
  if (e.shiftKey) return; // Ctrl+Shift+T etc. are not Glass hotkeys
  if (/^[1-9]$/.test(k)) { e.preventDefault(); executeHotkey("tab-" + k); return; }
  const action = { t: "new-tab", w: "close-tab", l: "focus-address",
                   r: "reload", d: "bookmark", h: "history", j: "downloads",
                   "+": "zoom-in", "=": "zoom-in", "-": "zoom-out", "0": "zoom-reset" }[k];
  if (!action) return;
  e.preventDefault();
  if (action === "bookmark" && e.repeat) return; // held Ctrl+D must not flap
  executeHotkey(action);
});

/* File/folder drops onto the Glass UI itself do nothing (v1.0.10).
   With Tauri's drag-drop handler off, an OS file dropped on the
   sidebar/home would otherwise navigate this UI webview to the file
   and break Glass. This guard is UI-only: tab pages are separate
   webviews and get normal HTML5 drops (GitHub upload folders). */
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

/* Resize/drag: only schedule bounds, never show_tab/set_focus spam. */
window.addEventListener("resize", scheduleBounds);
document.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  executeHotkey(e.deltaY < 0 ? "zoom-in" : "zoom-out");
}, { passive: false });

/* ---------- home shortcut tiles (v1.0.10) ---------- */
let shortcuts = deserializeShortcuts(load("glass.shortcuts", null));
function saveShortcuts() { save("glass.shortcuts", serializeShortcuts(shortcuts)); }
function renderTiles() {
  const tilesEl = $("tiles");
  tilesEl.innerHTML = "";
  shortcuts.forEach((shortcut, index) => {
    const tile = document.createElement("div");
    tile.className = "tile";
    tile.title = shortcut.url + "\nRight-click to edit or remove, drag to reorder";
    tile.dataset.shortcutIndex = String(index);
    const label = document.createElement("div");
    label.className = "tile-label";
    label.textContent = shortcut.name;
    /* Same favicon chain + brand colour grading as tabs/bookmarks. */
    tile.append(iconChip(shortcut.url, "large"), label);
    tile.onclick = () => navigateActive(shortcut.url);
    tile.oncontextmenu = (e) => {
      e.preventDefault(); e.stopPropagation();
      showMenu(e.clientX, e.clientY, [
        { label: t("editShortcut"), iconUrl: shortcut.url, action: () => editShortcut(index) },
        { label: t("removeShortcut"), danger: true, action: () => removeShortcut(index) },
      ]);
    };
    /* Pointer drag to reorder, same engine as bookmarks/tabs: ghost
       chip, insertion line, Esc cancels, the click after a drag is
       swallowed so the tile does not open after dropping. */
    attachPointerDrag(tile, {
      kind: "shortcut",
      id: String(index),
      index,
      title: shortcut.name,
      url: shortcut.url,
    });
    tilesEl.appendChild(tile);
  });
  if (shortcuts.length < SHORTCUT_MAX) {
    const add = document.createElement("div");
    add.className = "tile tile-add";
    add.title = t("addShortcut");
    const plus = document.createElement("div");
    plus.className = "tile-plus";
    plus.textContent = "+";
    const label = document.createElement("div");
    label.className = "tile-label";
    label.textContent = t("add");
    add.append(plus, label);
    add.onclick = () => editShortcut(-1);
    add.oncontextmenu = (e) => { e.preventDefault(); editShortcut(-1); };
    tilesEl.appendChild(add);
  }
}
async function editShortcut(index) {
  const existing = index >= 0 ? shortcuts[index] : null;
  if (!existing && shortcuts.length >= SHORTCUT_MAX) {
    setStatus("Home is full (" + SHORTCUT_MAX + " shortcuts). Remove one first.");
    return;
  }
  let name = existing ? existing.name : "";
  let url = existing ? existing.url : "";
  let invalid = false;
  for (;;) {
    const r = await askModal(
      (existing ? "Edit shortcut" : "Add shortcut") +
        (invalid ? " (that address is not valid)" : ""),
      "Name", name, "URL", url);
    if (!r) return; // cancelled
    name = r.value.trim(); url = r.extra.trim();
    const cleanUrl = normalizeShortcutUrl(url);
    if (!cleanUrl) {
      invalid = true;
      setStatus("Shortcut not saved: enter a web address like youtube.com " +
        "(javascript:, data: and file: addresses are not allowed).");
      continue; // reopen with the typed values so nothing is lost
    }
    const entry = normalizeShortcut({ name, url: cleanUrl });
    if (existing) shortcuts[index] = entry;
    else shortcuts.push(entry);
    saveShortcuts(); renderTiles();
    setStatus(t(existing ? "shortcutUpdated" : "shortcutAdded", { name: entry.name }));
    return;
  }
}
function removeShortcut(index) {
  const removed = shortcuts[index];
  if (!removed) return;
  shortcuts.splice(index, 1);
  saveShortcuts(); renderTiles();
  setStatus("Shortcut removed: " + removed.name +
    " (Settings can reset home shortcuts to the defaults)");
}
renderTiles();

/* ---------- settings page (logo click) ---------- */
contentEl.appendChild($("settings")); // overlay inside content area
function openSettings() {
  syncSettingsUI();
  refreshDataSection();
  refreshDownloadsPath();
  $("settings").classList.remove("hidden");
  setOverlay("settings", true);
}
function closeSettings() {
  if ($("settings").classList.contains("hidden")) return;
  $("settings").classList.add("hidden");
  setOverlay("settings", false);
}
function syncSettingsUI() {
  $("set-acrylic").classList.toggle("on", !!settings.acrylic);
  $("set-acrylic").setAttribute("aria-checked", String(!!settings.acrylic));
  $("set-tabcolor").classList.toggle("on", !!settings.tabColor);
  $("set-tabcolor").setAttribute("aria-checked", String(!!settings.tabColor));
  $("set-bar").classList.toggle("on", !!settings.bookmarksBar);
  $("set-bar").setAttribute("aria-checked", String(!!settings.bookmarksBar));
  $("set-sidebar").value = settings.sidebarWidth;
  $("set-sidebar-val").textContent = settings.sidebarWidth;
  $("set-engine").value = settings.searchEngine;
  $("set-tabs-position").value = settings.tabsPosition || "left";
  $("set-restore-tabs").classList.toggle("on", settings.restoreTabs !== false);
  $("set-restore-tabs").setAttribute("aria-checked", String(settings.restoreTabs !== false));
  if ($("set-language")) $("set-language").value = settings.language || "en";
  if ($("set-default-zoom")) $("set-default-zoom").value = String(Number(settings.defaultZoom) || 1);
  document.querySelectorAll("#set-accent .swatch").forEach((el) =>
    el.classList.toggle("on", el.dataset.accent === settings.accent));
}
$("logo-btn").onclick = () => overlays.settings ? closeSettings() : openSettings();
$("logo-btn-top").onclick = () => overlays.settings ? closeSettings() : openSettings();
$("settings-close").onclick = closeSettings;
$("set-acrylic").onclick = () => { settings.acrylic = !settings.acrylic; saveSettings(); applySettings(); syncSettingsUI();
  setStatus(settings.acrylic ? t("acrylicOn") : t("acrylicOff")); };
$("set-tabcolor").onclick = () => { settings.tabColor = !settings.tabColor; saveSettings(); syncSettingsUI(); renderTabs(); applySiteTint();
  if (settings.tabColor) scheduleTabColor(activeTab()); };
$("set-bar").onclick = () => { settings.bookmarksBar = !settings.bookmarksBar; saveSettings(); applySettings(); syncSettingsUI(); };
$("set-sidebar").addEventListener("input", (e) => {
  settings.sidebarWidth = Number(e.target.value);
  $("set-sidebar-val").textContent = settings.sidebarWidth;
  saveSettings(); applySettings();
});
$("set-engine").onchange = (e) => { settings.searchEngine = e.target.value; saveSettings(); };
$("set-tabs-position").onchange = (e) => {
  settings.tabsPosition = e.target.value === "top" ? "top" : "left";
  saveSettings(); applySettings(); renderTabs(); scheduleBounds();
  setStatus(settings.tabsPosition === "top" ? t("tabsTop") : t("tabsLeft"));
};
$("set-restore-tabs").onclick = () => {
  settings.restoreTabs = settings.restoreTabs === false;
  saveSettings(); syncSettingsUI();
  if (settings.restoreTabs) {
    saveSessionNow();
    setStatus(t("restoreOn"));
  } else {
    try { localStorage.removeItem(SESSION_KEY); } catch {}
    setStatus(t("restoreOff"));
  }
};
const langSel = $("set-language");
if (langSel) langSel.onchange = (e) => {
  settings.language = e.target.value === "de" ? "de" : "en";
  saveSettings(); applyLanguage(); renderTabs(); renderInternalPage();
  setStatus(t("languageSet"));
};
const zoomSel = $("set-default-zoom");
if (zoomSel) zoomSel.onchange = (e) => {
  settings.defaultZoom = Number(e.target.value) || 1;
  saveSettings();
  for (const tb of tabs) applyZoom(tb);
  setStatus(t("defaultZoomSet", { z: zoomLabel(settings.defaultZoom) }));
};
for (const [name, [a1, a2]] of Object.entries(ACCENTS)) {
  const b = document.createElement("button");
  b.className = "swatch"; b.dataset.accent = name; b.title = name;
  b.style.background = a1;
  b.onclick = () => { settings.accent = name; saveSettings(); applySettings(); syncSettingsUI(); };
  $("set-accent").appendChild(b);
}
async function confirmAction(title, text) {
  const r = await askModal(title, text + " " + t("typeDelete"), "");
  return !!r && r.value.trim().toUpperCase() === "DELETE";
}
$("set-reset-shortcuts").onclick = () => {
  shortcuts = deserializeShortcuts(null); // the six defaults
  saveShortcuts(); renderTiles();
  setStatus(t("shortcutsReset"));
};
$("set-clear-history").onclick = async () => {
  if (!(await confirmAction(t("clearHistory"), t("clearHistoryConfirm")))) return;
  history = []; save("glass.history", history); renderRecent(); setStatus(t("historyCleared"));
};
$("set-clear-bookmarks").onclick = async () => {
  if (!(await confirmAction(t("clearBookmarks"), t("clearBookmarksConfirm")))) return;
  bookmarks = []; saveBookmarks(); renderBookmarks(); renderAddress(); setStatus(t("bookmarksCleared"));
};

/* ---------- shared autocomplete (address bar + new-tab search) ----------
   v0.3 bug: only the address bar had autocomplete wired; the home/new-tab
   search box had a plain Enter handler, so typing "you" there completed
   nothing. Both inputs now share this one implementation.
   Ranked by visit count, bookmarks and built-in shortcuts. Typing "you"
   surfaces youtube.com first; Tab / Right-arrow accepts the ghost text. */
const BUILTIN_SITES = [
  ["YouTube", "https://www.youtube.com"], ["TradingView", "https://www.tradingview.com"],
  ["GitHub", "https://github.com"], ["Reddit", "https://www.reddit.com"],
  ["Google", "https://www.google.com"], ["Twitch", "https://www.twitch.tv"],
  ["Amazon", "https://www.amazon.de"], ["eBay", "https://www.ebay.de"],
  ["Kleinanzeigen", "https://www.kleinanzeigen.de"], ["Spotify", "https://open.spotify.com"],
  ["FOM Online Campus", "https://oc-digital.de"], ["Muse", "https://muse.ai"],
];
function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } }
function suggestionsFor(query) {
  const q = query.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "");
  if (!q) return [];
  const byUrl = new Map();
  const add = (title, url, score, source) => {
    if (!url || isInternalNewTabUrl(url, { includeBlank: true })) return;
    const host = hostOf(url);
    const titleLc = (title || "").toLowerCase();
    let s = score;
    if (host.startsWith(q)) s += 100;
    else if (host.includes(q)) s += 55;
    else if (titleLc.startsWith(q)) s += 45;
    else if (titleLc.includes(q) || url.toLowerCase().includes(q)) s += 25;
    else return;
    const prev = byUrl.get(url);
    if (!prev || s > prev.score) byUrl.set(url, { title: title || host, url, host, score: s, source });
  };
  for (const h of history) add(h.title, h.url, Math.min(h.count || 1, 50) * 4, "history");
  for (const b of flattenBookmarks()) add(b.title, b.url, 60, "bookmark");
  for (const [name, url] of BUILTIN_SITES) add(name, url, 30, "site");
  for (const s of shortcuts) add(s.name, s.url, 35, "shortcut");
  return [...byUrl.values()].sort((a, b) => b.score - a.score).slice(0, 7);
}

/* One autocomplete instance per input. `overlay: true` (address bar) hides
   the page webview while the dropdown is open, because native child
   webviews render above the UI. The home search needs no overlay: on a
   new tab the page webview is already hidden behind the home page, and
   its dropdown sits above the tiles via z-index. */
const acInstances = [];
function attachAutocomplete(input, ghost, box, opts) {
  const st = { items: [], index: -1, ghostHost: "" };
  function hide() {
    box.classList.add("hidden");
    ghost.value = ""; st.items = []; st.index = -1; st.ghostHost = "";
    if (opts.overlay) setOverlay("autocomplete", false);
  }
  function setIndex(i) {
    st.index = i;
    [...box.children].forEach((el, j) => el.classList.toggle("sel", j === i));
  }
  function pick(i) {
    const item = st.items[i]; if (!item) return;
    hide();
    input.value = item.url;
    navigateActive(item.url);
  }
  function update() {
    const q = input.value;
    const tab = activeTab();
    /* Address bar only: freshly focused with the current URL showing is
       not typing yet. A fresh new tab has an empty address bar, so this
       never blocks completion there. */
    if (opts.skipCurrentUrl && tab && q && q === tab.url) { hide(); return; }
    st.items = suggestionsFor(q);
    st.index = -1;
    box.innerHTML = "";
    const qLc = q.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "");
    const best = st.items.find((i) => i.host.startsWith(qLc) && qLc.length >= 2);
    st.ghostHost = best ? best.host : "";
    ghost.value = st.ghostHost && q === q.trim() && !q.includes(" ")
      ? q + st.ghostHost.slice(qLc.length) : "";
    if (!st.items.length || document.activeElement !== input) { hide(); return; }
    st.items.forEach((item, i) => {
      const row = document.createElement("div");
      row.className = "ac-item";
      const main = document.createElement("span"); main.className = "ac-main";
      main.textContent = item.host;
      const sub = document.createElement("span"); sub.className = "ac-sub";
      sub.textContent = item.title !== item.host ? item.title : item.source;
      row.append(iconChip(item.url, "small"), main, sub);
      row.addEventListener("mousedown", (e) => { e.preventDefault(); pick(i); });
      row.addEventListener("mouseenter", () => setIndex(i));
      box.appendChild(row);
    });
    box.classList.remove("hidden");
    if (opts.overlay) setOverlay("autocomplete", true);
  }
  function acceptGhost() {
    if (!st.ghostHost) return false;
    input.value = st.ghostHost;
    update();
    return true;
  }
  input.addEventListener("keydown", (e) => {
    const open = !box.classList.contains("hidden");
    if (e.key === "ArrowDown" && open) { e.preventDefault(); setIndex(Math.min(st.index + 1, st.items.length - 1)); }
    else if (e.key === "ArrowUp" && open) { e.preventDefault(); setIndex(Math.max(st.index - 1, -1)); }
    else if (e.key === "Tab" && st.ghostHost) { e.preventDefault(); acceptGhost(); }
    else if (e.key === "ArrowRight" && st.ghostHost && input.selectionStart === input.value.length) { e.preventDefault(); acceptGhost(); }
    else if (e.key === "Enter") {
      /* Chrome omnibox behaviour: Enter takes the top suggestion when it
         is a strong URL match, so "you" + Enter goes straight to
         youtube.com. A typed phrase with spaces and no highlighted
         suggestion still searches, as before. */
      const q = input.value.trim();
      const qLc = q.toLowerCase().replace(/^https?:\/\/(www\.)?/, "");
      const top = st.items[0];
      if (open && st.index >= 0) pick(st.index);
      else if (top && !/\s/.test(q) && qLc.length >= 2 &&
               (top.host.startsWith(qLc) || top.score >= 100)) pick(0);
      else { hide(); navigateActive(input.value); }
    }
    else if (e.key === "Escape") hide();
  });
  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  input.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== input) hide(); // focus may have been restored
  }, 120));
  const inst = { hide, update, clear: () => { input.value = ""; hide(); } };
  acInstances.push(inst);
  return inst;
}
function hideAutocomplete() { for (const inst of acInstances) inst.hide(); }
const addressAc = attachAutocomplete(addressEl, $("address-ghost"), $("autocomplete"),
                   { overlay: true, skipCurrentUrl: true });
selectAllOnFocus(addressEl);
selectAllOnFocus($("home-search"));
/* Address edit lifecycle: typing marks dirty, Esc reverts to the current
   URL, blur reverts after a short delay (only if focus really left, so a
   temporary focus steal by the page webview cannot cancel the edit). */
addressEl.addEventListener("input", () => { addressDirty = true; });
addressEl.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    addressDirty = false;
    renderAddress(true);
    addressEl.select();
  }
});
addressEl.addEventListener("blur", () => setTimeout(() => {
  if (document.activeElement !== addressEl && addressDirty) {
    addressDirty = false;
    renderAddress(true);
  }
}, 160));
const homeAc = attachAutocomplete($("home-search"), $("home-ghost"), $("home-autocomplete"),
                   { overlay: false, skipCurrentUrl: false });
/* The home search is one shared input for every new tab, so text typed
   on one new tab showed up on the next. Clear it (plus ghost/suggestions)
   whenever a fresh new tab opens and after any submit. Switching away
   from and back to the same new tab keeps a half-typed query. */
function clearHomeSearch() { if (typeof homeAc !== "undefined") homeAc.clear(); }


/* ---------- v0.8: Chrome import/export, password vault, extensions ---------- */
/* PURE-PARSERS-START (no DOM, unit-tested in node) */
let impCounter = 0;
function impId() { return "imp" + (++impCounter).toString(36); }
function escapeHtml(text) {
  return String(text || "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function decodeEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}
function countBookmarks(list) {
  let n = 0;
  for (const node of list || []) {
    if (node.type === "bookmark") n += 1;
    else n += countBookmarks(node.children);
  }
  return n;
}
/* Netscape bookmark HTML, the format Chrome exports and imports. */
function bookmarksToHtml(list) {
  const walk = (nodes, depth) => {
    const pad = "    ".repeat(depth);
    let out = pad + "<DL><p>\n";
    for (const node of nodes) {
      if (node.type === "folder") {
        out += pad + "    <DT><H3>" + escapeHtml(node.title) + "</H3>\n";
        out += walk(node.children || [], depth + 1);
      } else {
        out += pad + '    <DT><A HREF="' + escapeHtml(node.url) + '">' +
               escapeHtml(node.title || node.url) + "</A>\n";
      }
    }
    return out + pad + "</DL><p>\n";
  };
  return "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n" +
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n' +
    "<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n" + walk(list || [], 0);
}
/* Tokenizer parser for Chrome's exported HTML (no DOM needed). */
function parseBookmarksHtml(html) {
  const root = { type: "folder", title: "", children: [] };
  const stack = [root];
  let pendingFolder = null, capture = null, captureHref = "";
  const tokenRe = /<(\/?)(DL|DT|H3|A)\b([^>]*)>|([^<]+)/gi;
  let m;
  while ((m = tokenRe.exec(String(html || ""))) !== null) {
    if (m[4] !== undefined) {
      if (capture) capture.text += m[4];
      continue;
    }
    const closing = m[1] === "/", tag = m[2].toUpperCase(), attrs = m[3] || "";
    if (tag === "DL" && !closing) {
      if (pendingFolder) {
        const folder = { id: impId(), type: "folder", title: pendingFolder, children: [] };
        stack[stack.length - 1].children.push(folder);
        stack.push(folder);
        pendingFolder = null;
      } else {
        stack.push(stack[stack.length - 1]); // plain list, same level
      }
    } else if (tag === "DL" && closing) {
      if (stack.length > 1) stack.pop();
    } else if (tag === "H3" && !closing) {
      capture = { kind: "folder", text: "" };
    } else if (tag === "H3" && closing) {
      if (capture && capture.kind === "folder")
        pendingFolder = decodeEntities(capture.text).trim() || "Folder";
      capture = null;
    } else if (tag === "A" && !closing) {
      const href = attrs.match(/href\s*=\s*"([^"]*)"|href\s*=\s*'([^']*)'/i);
      captureHref = decodeEntities(href ? (href[1] || href[2] || "") : "");
      capture = { kind: "bookmark", text: "" };
    } else if (tag === "A" && closing) {
      if (capture && capture.kind === "bookmark" && captureHref &&
          !/^(javascript|data):/i.test(captureHref)) {
        stack[stack.length - 1].children.push({
          id: impId(), type: "bookmark",
          title: decodeEntities(capture.text).trim() || captureHref, url: captureHref,
        });
      }
      capture = null; captureHref = "";
    }
  }
  return root.children;
}
/* Chrome profile "Bookmarks" JSON: roots.bookmark_bar / other / synced. */
function parseChromeBookmarksJson(data) {
  const convert = (node) => {
    if (!node || typeof node !== "object") return null;
    if (node.type === "url" && node.url && !/^(javascript|data):/i.test(node.url))
      return { id: impId(), type: "bookmark", title: node.name || node.url, url: node.url };
    if (Array.isArray(node.children)) {
      return { id: impId(), type: "folder", title: node.name || "Folder",
               children: node.children.map(convert).filter(Boolean) };
    }
    return null;
  };
  const roots = (data && data.roots) || {};
  const out = [];
  const names = { bookmark_bar: "Bookmarks bar", other: "Other bookmarks", synced: "Mobile bookmarks" };
  for (const key of Object.keys(names)) {
    const node = convert(roots[key]);
    if (node && node.children && node.children.length) {
      node.title = names[key];
      out.push(node);
    }
  }
  return out;
}
/* RFC 4180 CSV: quoted fields, doubled quotes, CRLF. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== "") rows.push(row);
  return rows;
}
/* Chrome password CSV: name,url,username,password (any column order). */
function passwordsFromCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = {
    name: header.indexOf("name"), url: header.indexOf("url"),
    username: header.indexOf("username"), password: header.indexOf("password"),
  };
  if (idx.url < 0 || idx.password < 0) return [];
  const out = [];
  for (const row of rows.slice(1)) {
    const entry = {
      name: idx.name >= 0 ? (row[idx.name] || "") : "",
      url: row[idx.url] || "",
      username: idx.username >= 0 ? (row[idx.username] || "") : "",
      password: row[idx.password] || "",
    };
    if (entry.url && (entry.username || entry.password)) out.push(entry);
  }
  return out;
}
function csvField(value) {
  const v = String(value || "");
  return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function passwordsToCsv(entries) {
  let out = "name,url,username,password\n";
  for (const e of entries || [])
    out += [e.name, e.url, e.username, e.password].map(csvField).join(",") + "\n";
  return out;
}
/* PURE-PARSERS-END */

/* Merge imported bookmark nodes into the tree, deduping exact URL+name.
   A lone "Bookmarks bar" wrapper is unwrapped so imports land on the bar. */
function mergeImportedBookmarks(imported) {
  let nodes = imported;
  if (nodes.length === 1 && nodes[0].type === "folder" &&
      /bookmarks bar/i.test(nodes[0].title)) nodes = nodes[0].children;
  const seen = new Set(flattenBookmarks().map((b) => b.url + "\n" + b.title));
  const filter = (list) => {
    const out = [];
    for (const node of list) {
      if (node.type === "bookmark") {
        const key = node.url + "\n" + node.title;
        if (!seen.has(key)) { seen.add(key); node.id = nodeId(); out.push(node); }
      } else {
        node.id = nodeId();
        node.children = filter(node.children || []);
        if (node.children.length) out.push(node);
      }
    }
    return out;
  };
  const fresh = filter(nodes);
  const added = countBookmarks(fresh);
  for (const node of fresh) {
    const existing = node.type === "folder"
      ? bookmarks.find((b) => b.type === "folder" && b.title === node.title) : null;
    if (existing) existing.children.push(...node.children);
    else bookmarks.push(node);
  }
  saveBookmarks(); renderBookmarks(); renderAddress();
  return added;
}

/* ---------- v1.2 password manager ----------
   Vault lives in memory only after DPAPI (+ optional master
   password) decrypt; never localStorage. Key button opens the
   manager panel. Login forms are detected by a submit hook polled
   from Rust (poll_login_capture); saving is always offered, never
   silent. Autofill is a picker, never automatic. */
let vault = null;
let vaultMasterEnabled = false;
let vaultAutoLockTimer = null;
/* PURE-VAULT-START (no DOM, unit-tested in node) */
function vaultHostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, "").toLowerCase(); }
  catch { return ""; }
}
function vaultMatches(entries, url) {
  const host = vaultHostOf(url);
  if (!host || !Array.isArray(entries)) return [];
  return entries.filter((e) => {
    const h = vaultHostOf(e && e.url);
    return h && (h === host || host.endsWith("." + h) || h.endsWith("." + host));
  });
}
function vaultUpsert(entries, entry) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const host = vaultHostOf(entry.url);
  const idx = list.findIndex((e) => vaultHostOf(e.url) === host &&
    String(e.username || "") === String(entry.username || ""));
  if (idx >= 0) { list[idx] = { ...list[idx], ...entry }; return { list, updated: true }; }
  list.push(entry);
  return { list, updated: false };
}
function vaultFilter(entries, query) {
  const q = String(query || "").trim().toLowerCase();
  const list = Array.isArray(entries) ? entries : [];
  if (!q) return list.slice();
  return list.filter((e) => [e.name, e.url, e.username]
    .some((v) => String(v || "").toLowerCase().includes(q)));
}
function autofillOfferKey(tabId, url) { return String(tabId || "") + "|" + String(url || ""); }
function shouldOfferAutofill(offered, tabId, url, hasPassword) {
  return !!hasPassword && !!url && !offered.has(autofillOfferKey(tabId, url));
}
function compareVersions(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(/[.\-+]/).slice(0, 3);
  const pb = String(b || "").replace(/^v/i, "").split(/[.\-+]/).slice(0, 3);
  for (let i = 0; i < 3; i++) {
    const na = parseInt(pa[i], 10) || 0, nb = parseInt(pb[i], 10) || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}
/* PURE-VAULT-END */
function vaultTouch() {
  invoke("vault_touch").catch(() => {});
  clearTimeout(vaultAutoLockTimer);
  const secs = Number(settings.autoLockSecs);
  if (vaultMasterEnabled && secs > 0) {
    vaultAutoLockTimer = setTimeout(() => lockVault(true), secs * 1000);
  }
}
async function lockVault(auto) {
  glog("vault", "vault locked auto=" + !!auto);
  vault = null;
  clearTimeout(vaultAutoLockTimer);
  try { await invoke("vault_lock"); } catch {}
  closeVaultPanel();
  hideFillPicker();
  updatePwCount();
  refreshMasterUI(false);
  if (auto) setStatus(t("vaultLockedToast"));
}
async function refreshVaultStatus() {
  try {
    const st = await invoke("vault_status");
    vaultMasterEnabled = !!st.master_enabled;
    return st;
  } catch { return { exists: false, master_enabled: false, locked: false }; }
}
async function ensureVaultUnlocked() {
  const st = await refreshVaultStatus();
  if (!st.locked) return true;
  const r = await askModal(t("unlockVault"), t("masterPrompt"), "",
    undefined, undefined, { types: ["password"] });
  if (!r || !r.value) return false;
  try {
    await invoke("vault_unlock", { password: r.value });
    vaultTouch();
    setStatus(t("vaultUnlocked"));
    refreshMasterUI(false);
    return true;
  } catch {
    setStatus(t("wrongMaster"));
    return false;
  }
}
async function loadVault() {
  if (vault) { vaultTouch(); return vault; }
  let data;
  try {
    data = await invoke("vault_load");
  } catch (e) {
    if (String(e).includes("VAULT_LOCKED")) {
      if (!(await ensureVaultUnlocked())) throw new Error(t("vaultLocked"));
      data = await invoke("vault_load");
    } else throw e;
  }
  vault = data ? JSON.parse(data) : [];
  if (!Array.isArray(vault)) vault = [];
  glog("vault", "vault loaded entries=" + vault.length);
  vaultTouch();
  return vault;
}
async function saveVault() {
  glog("vault", "vault saving entries=" + (vault || []).length);
  await invoke("vault_save", { data: JSON.stringify(vault || []) });
  vaultTouch();
}
function updatePwCount() {
  const el = $("pw-count"); if (!el) return;
  el.textContent = vault ? t("savedPasswords", { n: vault.length }) : "";
}
/* Confirm master password before show/copy/export. No master
   password = no confirm (documented in Settings/README). */
async function confirmMaster() {
  await refreshVaultStatus();
  if (!vaultMasterEnabled) return true;
  const r = await askModal(t("confirmMaster"), t("masterPrompt"), "",
    undefined, undefined, { types: ["password"] });
  if (!r || !r.value) return false;
  try {
    await invoke("vault_confirm", { password: r.value });
    vaultTouch();
    return true;
  } catch {
    setStatus(t("wrongMaster"));
    return false;
  }
}
async function fillWithEntry(tab, entry) {
  try {
    await invoke("fill_login", { id: tab.id, username: entry.username, password: entry.password });
    setStatus(t("fillingLogin", { user: entry.username || "-", host: hostOf(tab.url) }));
  } catch (e) { setStatus(t("fillFailed", { e })); }
}
async function fillLoginOnPage() {
  const tab = activeTab();
  if (!tab || isHome(tab) || !tab.created) { setStatus(t("openSiteFirst")); return; }
  let entries;
  try { entries = await loadVault(); }
  catch (e) { setStatus(t("couldNotVault", { e })); return; }
  const matches = vaultMatches(entries, tab.url);
  if (!matches.length) { setStatus(t("noLoginFor", { host: hostOf(tab.url) })); return; }
  if (matches.length === 1) { fillWithEntry(tab, matches[0]); return; }
  showFillPicker(tab, matches);
}
let fillPickerTimer = null;
function hideFillPicker() {
  clearTimeout(fillPickerTimer);
  $("fill-picker").classList.add("hidden");
  if ($("save-login-prompt").classList.contains("hidden")) setOverlay("prompt", false);
}
function showFillPicker(tab, matches) {
  const picker = $("fill-picker");
  picker.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = t("fillWith") + " \u00b7 " + hostOf(tab.url);
  head.style.fontWeight = "700";
  head.style.marginBottom = "6px";
  picker.appendChild(head);
  for (const entry of matches) {
    const row = document.createElement("button");
    row.className = "fill-picker-row";
    row.appendChild(iconChip(entry.url, "small"));
    const label = document.createElement("span");
    label.textContent = entry.username || entry.name || hostOf(entry.url);
    row.appendChild(label);
    row.onclick = () => { hideFillPicker(); setTimeout(() => fillWithEntry(tab, entry), 60); };
    picker.appendChild(row);
  }
  const dismiss = document.createElement("button");
  dismiss.className = "fill-picker-row";
  dismiss.textContent = t("dismiss");
  dismiss.onclick = hideFillPicker;
  picker.appendChild(dismiss);
  picker.classList.remove("hidden");
  /* Native page webview layers above the UI, so without the overlay
     dance the popup is hidden behind the page (why it never popped
     out automatically). Overlay hides the page, snapshot behind. */
  setOverlay("prompt", true);
  clearTimeout(fillPickerTimer);
  fillPickerTimer = setTimeout(hideFillPicker, 20000);
}
function showAutofillUnlock(tab) {
  const picker = $("fill-picker");
  picker.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = t("autofillUnlockTitle", { host: hostOf(tab.url) });
  head.style.fontWeight = "700";
  head.style.marginBottom = "6px";
  const desc = document.createElement("div");
  desc.textContent = t("autofillUnlockDesc");
  desc.style.marginBottom = "6px";
  picker.append(head, desc);
  const unlock = document.createElement("button");
  unlock.className = "fill-picker-row";
  unlock.textContent = t("unlockAndFill");
  unlock.onclick = async () => {
    hideFillPicker();
    try {
      const entries = await loadVault(); // prompts for master password
      const matches = vaultMatches(entries, tab.url);
      if (matches.length) showFillPicker(tab, matches);
      else setStatus(t("noLoginFor", { host: hostOf(tab.url) }));
    } catch (e) { setStatus(t("couldNotVault", { e })); }
  };
  const dismiss = document.createElement("button");
  dismiss.className = "fill-picker-row";
  dismiss.textContent = t("dismiss");
  dismiss.onclick = hideFillPicker;
  picker.append(unlock, dismiss);
  picker.classList.remove("hidden");
  setOverlay("prompt", true);
  clearTimeout(fillPickerTimer);
  fillPickerTimer = setTimeout(hideFillPicker, 20000);
}
/* Manager panel (key button) */
function closeVaultPanel() {
  const panel = $("vault-panel");
  if (panel) panel.classList.add("hidden");
  setOverlay("vault", false);
}
async function openVaultPanel() {
  closeDownloads(); hideMenu();
  let entries;
  try { entries = await loadVault(); }
  catch (e) { setStatus(t("couldNotVault", { e })); return; }
  $("vault-panel").classList.remove("hidden");
  setOverlay("vault", true);
  renderVaultList();
  $("vault-search").focus();
}
function renderVaultList() {
  const listEl = $("vault-list");
  if (!listEl) return;
  listEl.innerHTML = "";
  const entries = vaultFilter(vault || [], $("vault-search").value);
  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "dl-empty";
    empty.textContent = (vault && vault.length) ? t("noMatches") : t("noPasswords");
    listEl.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "vault-row";
    const main = document.createElement("div");
    main.className = "vault-main";
    main.appendChild(iconChip(entry.url, "small"));
    const info = document.createElement("div");
    info.className = "vault-info";
    const site = document.createElement("div");
    site.className = "vault-site";
    site.textContent = entry.name || hostOf(entry.url) || entry.url;
    const user = document.createElement("div");
    user.className = "vault-user";
    user.textContent = (entry.username || "-") + " · " + hostOf(entry.url);
    info.append(site, user);
    main.appendChild(info);
    row.appendChild(main);
    const passEl = document.createElement("div");
    passEl.className = "vault-pass hidden";
    row.appendChild(passEl);
    const actions = document.createElement("div");
    actions.className = "vault-actions";
    const mk = (label, fn) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.onclick = fn;
      actions.appendChild(b);
      return b;
    };
    mk(t("fill"), async () => {
      const tab = activeTab();
      closeVaultPanel();
      if (tab && tab.created && !isHome(tab)) fillWithEntry(tab, entry);
      else setStatus(t("openSiteFirst"));
    });
    mk(t("copyUser"), async () => {
      if (!(await confirmMaster())) return;
      copyTextQuiet(entry.username || "");
    });
    mk(t("copyPass"), async () => {
      if (!(await confirmMaster())) return;
      copyTextQuiet(entry.password || "");
    });
    const showBtn = mk(t("show"), async () => {
      if (!passEl.classList.contains("hidden")) {
        passEl.classList.add("hidden");
        passEl.textContent = "";
        showBtn.textContent = t("show");
        return;
      }
      if (!(await confirmMaster())) return;
      passEl.textContent = entry.password || "";
      passEl.classList.remove("hidden");
      showBtn.textContent = t("hide");
    });
    mk(t("edit"), () => editVaultEntry(entry));
    mk(t("delete"), async () => {
      const r = await askModal(t("delete"), t("deletePasswordQ"), "");
      if (!r || r.value.trim().toUpperCase() !== "DELETE") return;
      vault = (vault || []).filter((e) => e !== entry);
      await saveVault();
      updatePwCount();
      renderVaultList();
      setStatus(t("passwordDeleted"));
    });
    row.appendChild(actions);
    listEl.appendChild(row);
  }
}
async function copyTextQuiet(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch {}
    ta.remove();
  }
  setStatus(t("copied"));
}
async function editVaultEntry(entry) {
  const isNew = !entry;
  const r = await askModal(isNew ? t("addPasswordTitle") : t("editPasswordTitle"),
    t("site"), entry ? entry.url : (activeTab() && !isHome(activeTab()) ? activeTab().url : ""),
    t("username"), entry ? entry.username : "",
    { label3: t("password"), value3: entry ? entry.password : "",
      types: ["text", "text", "password"] });
  if (!r) return;
  const url = normalizeShortcutUrl(r.value.trim()) || r.value.trim();
  if (!vaultHostOf(url) || !r.extra2) { setStatus(t("invalidSite")); return; }
  const next = { name: entry ? entry.name : hostOf(url), url,
                 username: r.extra.trim(), password: r.extra2 };
  if (entry) Object.assign(entry, next);
  else vault = vaultUpsert(vault || [], next).list;
  await saveVault();
  updatePwCount();
  renderVaultList();
  setStatus(t("passwordSaved"));
}
$("fill-login").onclick = (e) => { e.stopPropagation(); openVaultPanel(); };
if ($("data-fill-login")) $("data-fill-login").onclick = fillLoginOnPage;
if ($("data-manage-passwords")) $("data-manage-passwords").onclick = () => { closeSettings(); openVaultPanel(); };
if ($("vault-add")) $("vault-add").onclick = () => editVaultEntry(null);
if ($("vault-search")) $("vault-search").addEventListener("input", renderVaultList);
document.addEventListener("click", (e) => {
  const panel = $("vault-panel");
  if (panel && !panel.classList.contains("hidden") &&
      !panel.contains(e.target) && !$("fill-login").contains(e.target)) closeVaultPanel();
});
/* Save-login offer + autofill picker detection. Polls the active
   tab's submit hook; a capture offers saving (unless already saved
   identically or the site is on the never list). A password field
   with saved matches offers the picker once per URL. */
let pendingCapture = null;
const pickerOffered = new Set();
let autofillChecking = "";
async function pollLoginCapture() {
  const tab = activeTab();
  if (!tab || !tab.created || isHome(tab) || isInternalPage(tab)) return;
  if (/^(chrome|edge)-extension:/i.test(tab.url || "")) return;
  let result;
  try {
    result = JSON.parse(await invoke("poll_login_capture", { id: tab.id }));
  } catch { return; }
  if (result.capture && result.capture.password) {
    pendingCapture = result.capture;
    offerSaveLogin(result.capture);
    return;
  }
  /* Automatic autofill popup (v1.2.1): a login form on a site with a
     saved password pops the picker out by itself, no key button.
     The vault is loaded proactively (DPAPI only = silent; master
     locked = unlock popup, never a surprise modal). One offer per
     tab+URL, dismiss or timeout means no nagging on this page.
     Filling still needs Brian's click, never silent. */
  if (!shouldOfferAutofill(pickerOffered, tab.id, tab.url, result.hasPassword)) return;
  const key = autofillOfferKey(tab.id, tab.url);
  if (autofillChecking === key) return;
  autofillChecking = key;
  try {
    if (!vault) {
      const st = await refreshVaultStatus();
      if (!st.exists) { pickerOffered.add(key); return; }
      if (st.locked) {
        pickerOffered.add(key);
        showAutofillUnlock(tab);
        return;
      }
      try { await loadVault(); } catch { pickerOffered.add(key); return; }
    }
    pickerOffered.add(key);
    if (activeTab() !== tab) return;
    const matches = vaultMatches(vault, tab.url);
    if (matches.length) showFillPicker(tab, matches);
  } finally {
    if (autofillChecking === key) autofillChecking = "";
  }
}
setInterval(pollLoginCapture, 1500);
function hideSaveLoginPrompt() {
  $("save-login-prompt").classList.add("hidden");
  if ($("fill-picker").classList.contains("hidden")) setOverlay("prompt", false);
}
function offerSaveLogin(capture) {
  const host = vaultHostOf(capture.url);
  if (!host) return;
  const never = load("glass.pwNever", []);
  if (Array.isArray(never) && never.includes(host)) return;
  if (vault && vault.some((e) => vaultHostOf(e.url) === host &&
      String(e.username || "") === String(capture.username || "") &&
      e.password === capture.password)) return; // already saved
  $("save-login-text").textContent =
    t("saveLoginQ") + " " + host + (capture.username ? " · " + capture.username : "");
  $("save-login-prompt").classList.remove("hidden");
  setOverlay("prompt", true);
  clearTimeout(offerSaveLogin.timer);
  offerSaveLogin.timer = setTimeout(hideSaveLoginPrompt, 30000);
}
if ($("save-login-yes")) $("save-login-yes").onclick = async () => {
  hideSaveLoginPrompt();
  if (!pendingCapture) return;
  const capture = pendingCapture;
  pendingCapture = null;
  try {
    const entries = await loadVault();
    const { list, updated } = vaultUpsert(entries, {
      name: vaultHostOf(capture.url), url: capture.url,
      username: capture.username || "", password: capture.password,
    });
    vault = list;
    pickerOffered.clear(); // freshly saved login may offer autofill again
    await saveVault();
    updatePwCount();
    setStatus(t(updated ? "loginUpdated" : "loginSaved",
      { host: vaultHostOf(capture.url) }));
  } catch (e) { setStatus(t("couldNotVault", { e })); }
};
if ($("save-login-no")) $("save-login-no").onclick = () => {
  hideSaveLoginPrompt();
  pendingCapture = null;
};
if ($("save-login-never")) $("save-login-never").onclick = () => {
  hideSaveLoginPrompt();
  if (pendingCapture) {
    const never = load("glass.pwNever", []);
    const host = vaultHostOf(pendingCapture.url);
    if (host && !never.includes(host)) { never.push(host); save("glass.pwNever", never); }
  }
  pendingCapture = null;
};
/* Master password settings */
async function refreshMasterUI(fetchStatus) {
  const statusEl = $("master-status");
  if (!statusEl) return;
  if (fetchStatus !== false) await refreshVaultStatus();
  statusEl.textContent = vaultMasterEnabled ? t("masterOn") : t("noMaster");
  $("master-set").textContent = vaultMasterEnabled ? t("changeMaster") : t("setMaster");
  $("master-remove").classList.toggle("hidden", !vaultMasterEnabled);
  $("master-lock").classList.toggle("hidden", !vaultMasterEnabled);
  const sel = $("master-autolock");
  if (sel) sel.value = String(Number(settings.autoLockSecs) || 900);
}
if ($("master-set")) $("master-set").onclick = async () => {
  await refreshVaultStatus();
  const fields = vaultMasterEnabled
    ? [t("currentMaster"), t("newMaster"), t("repeatMaster")]
    : [t("newMaster"), t("repeatMaster"), undefined];
  const r = await askModal(t("masterPassword"), fields[0], "", fields[1], "",
    { label3: fields[2], types: ["password", "password", "password"] });
  if (!r) return;
  const current = vaultMasterEnabled ? r.value : null;
  const next = vaultMasterEnabled ? r.extra : r.value;
  const repeat = vaultMasterEnabled ? r.extra2 : r.extra;
  if (next !== repeat) { setStatus(t("masterMismatch")); return; }
  try {
    await invoke("vault_set_master",
      { newPassword: next, currentPassword: current });
    vault = null; // re-read under the new envelope
    await loadVault();
    updatePwCount();
    refreshMasterUI(true);
    setStatus(t("masterSet"));
  } catch (e) { setStatus(String(e)); }
};
if ($("master-remove")) $("master-remove").onclick = async () => {
  const r = await askModal(t("removeMaster"), t("currentMaster"), "",
    undefined, undefined, { types: ["password"] });
  if (!r || !r.value) return;
  try {
    await invoke("vault_set_master",
      { newPassword: null, currentPassword: r.value });
    vault = null;
    await loadVault();
    updatePwCount();
    refreshMasterUI(true);
    setStatus(t("masterRemoved"));
  } catch (e) { setStatus(String(e)); }
};
if ($("master-lock")) $("master-lock").onclick = () => lockVault(false);
if ($("master-autolock")) $("master-autolock").onchange = (e) => {
  settings.autoLockSecs = Number(e.target.value);
  saveSettings();
  invoke("vault_set_autolock", { secs: settings.autoLockSecs }).catch(() => {});
  vaultTouch();
};


$("data-export-bookmarks").onclick = async () => {
  try {
    const path = await invoke("write_export_file",
      { name: "glass-bookmarks.html", contents: bookmarksToHtml(bookmarks) });
    $("bm-status").textContent = "Exported " + countBookmarks(bookmarks) +
      " bookmarks to " + path + ". In Chrome: chrome://bookmarks, three-dot menu, Import bookmarks.";
  } catch (e) { $("bm-status").textContent = "Export failed: " + e; }
};
$("data-import-bookmarks").onclick = () => $("file-bookmarks").click();
$("file-bookmarks").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    let imported;
    const trimmed = text.trimStart();
    if (trimmed.startsWith("{")) imported = parseChromeBookmarksJson(JSON.parse(text));
    else imported = parseBookmarksHtml(text);
    if (!countBookmarks(imported)) {
      $("bm-status").textContent = "No bookmarks found in that file. Use Chrome's exported HTML or the profile Bookmarks JSON.";
      return;
    }
    const added = mergeImportedBookmarks(imported);
    $("bm-status").textContent = "Imported " + added + " new bookmarks from " + file.name +
      " (duplicates skipped). They are on the bookmarks bar and in the sidebar.";
  } catch (err) { $("bm-status").textContent = "Import failed: " + err; }
});

$("data-import-passwords").onclick = () => $("file-passwords").click();
$("file-passwords").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const entries = passwordsFromCsv(await file.text());
    if (!entries.length) {
      $("pw-status").textContent = "No passwords found. The file must be Chrome's CSV with name,url,username,password columns.";
      return;
    }
    const current = await loadVault();
    let added = 0, updated = 0;
    for (const entry of entries) {
      const existing = current.find((x) => x.url === entry.url && x.username === entry.username);
      if (existing) { existing.password = entry.password; existing.name = entry.name; updated++; }
      else { current.push(entry); added++; }
    }
    await saveVault();
    updatePwCount();
    $("pw-status").textContent = "Imported " + added + " new, updated " + updated +
      " passwords. Encrypted with Windows DPAPI. Delete the CSV file now, it is plain text.";
  } catch (err) { $("pw-status").textContent = "Import failed: " + err; }
});
$("data-export-passwords").onclick = async () => {
  let entries;
  try { entries = await loadVault(); }
  catch (e) { $("pw-status").textContent = t("couldNotVault", { e }); return; }
  if (!entries.length) { $("pw-status").textContent = t("noPasswordsExport"); return; }
  await refreshVaultStatus();
  /* Export requires typed EXPORT, plus the master password when
     one is set (verified in Rust before anything is written). */
  const r = vaultMasterEnabled
    ? await askModal(t("exportPasswordsTitle"), t("exportWarning"), "",
        t("masterPrompt"), "", { types: ["text", "password"] })
    : await askModal(t("exportPasswordsTitle"), t("exportWarning"), "");
  if (!r || r.value.trim().toUpperCase() !== "EXPORT") return;
  if (vaultMasterEnabled) {
    try { await invoke("vault_confirm", { password: r.extra }); }
    catch { setStatus(t("wrongMaster")); return; }
  }
  try {
    const path = await invoke("write_export_file",
      { name: "glass-passwords.csv", contents: passwordsToCsv(entries) });
    $("pw-status").textContent = "Exported " + entries.length + " passwords to " + path +
      ". Plain text file: delete it after use.";
  } catch (e) { $("pw-status").textContent = "Export failed: " + e; }
};

/* ---------- v0.9: extension panels via puzzle-piece menu ----------
   WebView2 loads unpacked extensions but has NO toolbar, popup or
   side-panel UI, so an extension like Muse could be "on" with no way
   to open its control panel. Glass opens the extension's own pages
   (manifest action.default_popup / side_panel.default_path /
   options) directly as tabs: chrome-extension://<id>/<path>.
   ID assumption: the Chrome profile folder name is the extension ID,
   and WebView2 derives the same ID when the manifest carries the
   store "key". If an unpacked copy gets a different ID in the
   WebView2 profile, the panel tab shows an error and the address bar
   shows the exact URL that failed, which is the diagnosable part. */
/* PURE-EXT-START (no DOM, unit-tested in node) */
function isExtensionUrl(url) { return /^(chrome|edge)-extension:/i.test(url || ""); }
/* Chrome/Edge internal new-tab pages do not exist in WebView2. An
   extension panel redirecting to chrome-search://local-ntp/... landed
   on the Edge ERR_INVALID_URL page; Glass intercepts these everywhere
   (Rust on_navigation, tab-url, tab-new-window, typed input) and
   converts the tab to Glass home. about:blank only counts with
   includeBlank, i.e. panel tabs and explicit user input, because a
   normal site may legitimately navigate itself to about:blank. */
function isInternalNewTabUrl(url, opts) {
  const u = String(url || "").trim().toLowerCase();
  if (/^chrome-search:/.test(u)) return true;
  if (/^(chrome|edge):\/\/(newtab|new-tab-page)(\/|\?|#|$)/.test(u)) return true;
  if (/^about:(newtab|new-tab-page)(\?|#|$)/.test(u)) return true;
  if (opts && opts.includeBlank && /^about:blank(\?|#|$)/.test(u)) return true;
  return false;
}
function extensionPageUrl(ext, path) {
  const clean = String(path || "").replace(/^\/+/, "");
  return "chrome-extension://" + ext.id + "/" + clean;
}
/* Actions for one extension, side panel first (Muse-style control
   panels live there), then popup, then options. Both panel kinds are
   offered when the manifest declares both. */
function extActions(ext) {
  const actions = [];
  if (ext.side_panel) actions.push({ kind: "side panel", label: "Open side panel", path: ext.side_panel });
  if (ext.popup) actions.push({ kind: "popup", label: "Open popup", path: ext.popup });
  if (ext.options) actions.push({ kind: "options", label: "Options", path: ext.options });
  return actions;
}
function extPanelSummary(ext) {
  const parts = [];
  if (ext.side_panel) parts.push("side panel");
  if (ext.popup) parts.push("popup");
  if (ext.options) parts.push("options");
  return parts.length ? "panel: " + parts.join(" + ") : "no panel page in manifest";
}
/* PURE-EXT-END */

let lastExtScan = null;
async function openExtensionPage(ext, action) {
  closeSettings(); // panel tab must not open underneath the settings overlay
  /* Exactly chrome-extension://<id>/<manifest path>, nothing in Glass
     rewrites this. The tab is marked as this extension's panel before
     its webview exists, and the exact URL stays in the status line
     until the next genuine navigation, so a redirect to Chrome's
     new-tab page is diagnosable from one screenshot. */
  const url = extensionPageUrl(ext, action.path);
  glog("extensions", "open panel name=" + ext.name + " kind=" + action.kind);
  const note = "Opening " + ext.name + " " + action.kind + ": " + url +
    " (error page? screenshot incl. address bar)";
  setStatus(note);
  const tab = await newTab(url, true, {
    extPanel: { name: ext.name, kind: action.kind, url },
    title: ext.name + " (" + action.kind + ")",
    statusNote: note, statusNoteUrl: url,
  });
  renderTabs(); renderAddress(true);
  /* If the panel already redirected to an internal new-tab page, the
     tab converted to Glass home and its status note explains it; do
     not overwrite that with the opening note. */
  if (tab.id === activeId && tab.statusNote) setStatus(tab.statusNote);
}

async function openExtensionMenu() {
  const btn = $("ext-btn");
  const r = btn.getBoundingClientRect();
  const x = Math.max(4, r.right - 320), y = r.bottom + 6;
  showMenu(x, y, [{ label: t("loadingExtensions"), disabled: true }]);
  let scan;
  try {
    scan = await invoke("scan_chrome_extensions");
    lastExtScan = scan;
  } catch (e) {
    showMenu(x, y, [
      { label: t("extScanFailed"), disabled: true, sub: String(e) },
      { label: t("openExtSettings"), action: openSettings },
    ]);
    return;
  }
  const enabled = scan.extensions.filter((e) => e.enabled);
  if (!enabled.length) {
    showMenu(x, y, [
      { label: t("noExtEnabled"), disabled: true },
      { label: t("enableExtSettings"), action: openSettings },
    ]);
    return;
  }
  const items = [];
  for (const ext of enabled) {
    const actions = extActions(ext);
    if (!actions.length) {
      items.push({ label: ext.name, iconData: ext.icon || null, disabled: true,
                   sub: ext.newtab_override
                     ? "overrides new tab page (ignored in Glass)"
                     : "no panel page" });
      continue;
    }
    /* First action is the main row (icon + name), the rest indented. */
    const [first, ...rest] = actions;
    items.push({
      label: ext.name, iconData: ext.icon || null, sub: first.kind,
      action: () => openExtensionPage(ext, first),
    });
    for (const action of rest) {
      items.push({ label: "↳ " + action.label, indent: true,
                   action: () => openExtensionPage(ext, action) });
    }
  }
  items.push({ sep: true });
  items.push({ label: t("manageExt"), action: openSettings });
  showMenu(x, y, items);
}
$("ext-btn").onclick = (e) => { e.stopPropagation(); openExtensionMenu(); };

/* ---------- download manager (v1.0.5, popup rule + folder v1.0.6) ----------
   Files save to the folder chosen in Settings (default: Windows
   Downloads; Rust sets the destination and dedupes the name). Rust
   reports started/progress(bytes so far)/done/failed; history persists
   here, capped at 50, files untouched.
   Popup rule: the badge and status toast appear ONLY in response to a
   real download-event in this session. Nothing on startup, page load
   or navigation may show them; persisted history (including an old
   unseen flag) never lights the badge after a restart. The panel
   itself only opens when Brian clicks the download icon. */
let downloads = load("glass.downloads", []);
if (!Array.isArray(downloads)) downloads = [];
let downloadActivityThisSession = false;
for (const d of downloads) {
  if (d.status === "downloading" || d.status === "paused") d.status = "failed"; // interrupted by restart
  d.unseen = false; // last session's unseen must not badge this session
}
function saveDownloads() { downloads = downloads.slice(0, 50); save("glass.downloads", downloads); }
function formatBytes(n) {
  if (n == null || !isFinite(n)) return "";
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? Math.round(v) : v.toFixed(1)) + " " + units[i];
}
function updateDlBadge() {
  const badge = $("dl-badge");
  const active = downloadActivityThisSession &&
    downloads.some((d) => d.status === "downloading" || d.status === "paused");
  const unseen = downloadActivityThisSession &&
    downloads.some((d) => d.unseen);
  badge.classList.toggle("hidden", !active && !unseen);
  badge.classList.toggle("active", active);
  $("dl-btn").title = active ? "Downloading… click for downloads"
    : unseen ? "Download finished, click to see it" : "Downloads";
}
function downloadMetaText(d) {
  const when = d.time ? new Date(d.time).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  let status;
  if (d.status === "downloading" || d.status === "paused") {
    const pct = d.total ? Math.min(100, Math.round((d.size || 0) / d.total * 100)) : null;
    status = (d.status === "paused" ? t("paused") : t("downloading")) +
      (pct != null ? " " + pct + "%" : "") +
      (d.size != null ? " \u00b7 " + formatBytes(d.size) + (d.total ? " / " + formatBytes(d.total) : "") : "") +
      (d.speed ? " \u00b7 " + formatBytes(d.speed) + "/s" : "") +
      (d.total && d.speed && d.status === "downloading"
        ? " \u00b7 " + Math.max(1, Math.round((d.total - (d.size || 0)) / d.speed)) + "s left" : "");
  } else if (d.status === "done") status = t("done") + (d.size != null ? " \u00b7 " + formatBytes(d.size) : "");
  else if (d.status === "cancelled") status = t("cancelled");
  else status = t("failed");
  return [status, when].filter(Boolean).join(" \u00b7 ");
}
function buildDownloadRow(d) {
  const row = document.createElement("div"); row.className = "dl-row";
  const name = document.createElement("div"); name.className = "dl-name";
  name.textContent = d.filename; name.title = d.path || d.filename;
  const meta = document.createElement("div"); meta.className = "dl-meta";
  meta.textContent = downloadMetaText(d);
  row.append(name, meta);
  if (d.status === "downloading" || d.status === "paused") {
    const bar = document.createElement("div"); bar.className = "dl-bar";
    const fill = document.createElement("div"); fill.className = "dl-fill";
    fill.style.width = (d.total ? Math.min(100, (d.size || 0) / d.total * 100) : 12) + "%";
    if (!d.total) fill.classList.add("indeterminate");
    bar.appendChild(fill); row.appendChild(bar);
  }
  const actions = document.createElement("div"); actions.className = "dl-actions";
  const mk = (label, fn, disabled) => {
    const b = document.createElement("button"); b.textContent = label;
    b.disabled = !!disabled; b.onclick = fn; actions.appendChild(b); return b;
  };
  if (d.status === "downloading") mk(t("pause"), () => controlDownload(d, "pause"));
  if (d.status === "paused") mk(t("resume"), () => controlDownload(d, "resume"));
  if (d.status === "downloading" || d.status === "paused")
    mk(t("cancelDl"), () => controlDownload(d, "cancel"));
  const usable = d.status === "done" && !!d.path;
  mk(t("openFile"), () => openDownload(d, false), !usable);
  mk(t("showInFolder"), () => openDownload(d, true), !usable);
  row.appendChild(actions);
  return row;
}
async function controlDownload(d, action) {
  try {
    await invoke("download_control", { id: d.id, action });
    if (action === "pause") d.status = "paused";
    if (action === "resume") d.status = "downloading";
    if (action === "cancel") d.status = "cancelled";
    saveDownloads(); updateDlBadge(); renderDownloads(); renderInternalPage();
  } catch (e) { setStatus("Download " + action + " failed: " + e); }
}
function renderDownloads() {
  const list = $("dl-list");
  list.innerHTML = "";
  if (!downloads.length) {
    const empty = document.createElement("div");
    empty.className = "dl-empty";
    empty.textContent = t("noDownloads");
    list.appendChild(empty);
    return;
  }
  for (const d of downloads) list.appendChild(buildDownloadRow(d));
}
async function openDownload(d, reveal) {
  try { await invoke("open_download", { path: d.path, reveal }); }
  catch (e) { setStatus("Could not open " + d.filename + ": " + e); }
}
function closeDownloads() {
  const panel = $("downloads-panel");
  if (panel.classList.contains("hidden")) return;
  panel.classList.add("hidden");
  setOverlay("downloads", false);
}
function toggleDownloads() {
  const panel = $("downloads-panel");
  if (!panel.classList.contains("hidden")) { closeDownloads(); return; }
  hideMenu();
  for (const d of downloads) d.unseen = false;
  saveDownloads(); updateDlBadge(); renderDownloads();
  panel.classList.remove("hidden");
  setOverlay("downloads", true);
  const r = $("dl-btn").getBoundingClientRect();
  panel.style.left = Math.max(4, Math.min(r.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 4)) + "px";
  panel.style.top = (r.bottom + 6) + "px";
}
$("dl-btn").onclick = (e) => { e.stopPropagation(); toggleDownloads(); };
$("dl-clear").onclick = () => {
  downloads = downloads.filter((d) => d.status === "downloading" || d.status === "paused");
  saveDownloads(); updateDlBadge(); renderDownloads();
  setStatus(t("clearHistoryBtn"));
};
function onDownloadEvent(p) {
  if (!p || !p.id) return;
  downloadActivityThisSession = true; // only a real download may badge/toast
  let entry = downloads.find((d) => d.id === p.id);
  if (!entry) {
    entry = { id: p.id, filename: p.filename || "download", path: p.path || "",
              url: p.url || "", time: Date.now(), status: "downloading", size: null, unseen: false };
    downloads.unshift(entry);
  }
  if (p.filename) entry.filename = p.filename;
  if (p.path) entry.path = p.path;
  if (p.size != null) {
    const now = Date.now();
    if (entry._lastAt && p.size > (entry._lastSize || 0) && now > entry._lastAt)
      entry.speed = (p.size - entry._lastSize) / ((now - entry._lastAt) / 1000);
    entry._lastSize = p.size; entry._lastAt = now;
    entry.size = p.size;
  }
  if (p.total != null) entry.total = p.total;
  if (p.status !== "progress")
    glog("downloads", "download " + p.status + " file=" + entry.filename,
      p.status === "failed" ? "error" : "info");
  if (p.status === "started") {
    entry.status = "downloading"; entry.time = Date.now();
    setStatus("Downloading " + entry.filename + (p.folder ? " to " + p.folder : "") + "…");
    saveDownloads();
  } else if (p.status === "progress") {
    if (entry.status !== "paused") entry.status = "downloading";
  } else if (p.status === "paused" || p.status === "cancelled") {
    entry.status = p.status; entry.speed = 0; saveDownloads();
  } else if (p.status === "done" || p.status === "failed") {
    entry.status = p.status;
    entry.unseen = $("downloads-panel").classList.contains("hidden");
    setStatus(p.status === "done"
      ? t("downloadedTo", { name: entry.filename, folder: p.folder || "" })
      : t("failed") + ": " + entry.filename);
    saveDownloads();
  }
  updateDlBadge();
  if (!$("downloads-panel").classList.contains("hidden")) renderDownloads();
  if (isInternalPage(activeTab()) && activeTab().internal === "downloads") renderInternalPage();
}
updateDlBadge();

/* Settings downloads row: effective folder, change/reset/open.
   Rust owns the persisted folder (app state + config file); the
   localStorage copy in settings.downloadDir is only a mirror. */
let downloadDirInfo = null;
function showDownloadDirInfo(info) {
  downloadDirInfo = info;
  settings.downloadDir = info.custom_path || "";
  saveSettings();
  $("downloads-path").textContent = info.path;
  $("downloads-path-input").value = info.path;
  $("downloads-status").textContent = info.message ||
    (info.custom ? "Custom folder. Applies to the next download; existing files are not moved."
                 : "Windows Downloads folder. Applies to the next download; existing files are not moved.");
  $("dl-foot").textContent = "Files save to " + info.path;
}
async function refreshDownloadsPath() {
  try { showDownloadDirInfo(await invoke("downloads_dir")); }
  catch (e) {
    $("downloads-path").textContent = "unknown, Glass could not read it";
    $("downloads-status").textContent = "Could not read download folder: " + e;
  }
}
$("data-open-downloads").onclick = async () => {
  try {
    const info = downloadDirInfo || await invoke("downloads_dir");
    await invoke("open_download", { path: info.path, reveal: false });
  } catch (e) {
    $("downloads-status").textContent = "Could not open download folder: " + e;
    setStatus("Could not open download folder: " + e);
  }
};
$("data-apply-downloads").onclick = async () => {
  const path = $("downloads-path-input").value.trim();
  if (!path) { $("downloads-status").textContent = "Type or paste a folder path first, e.g. F:\\Downloads"; return; }
  try {
    const info = await invoke("set_download_dir", { path });
    showDownloadDirInfo(info);
    setStatus("Downloads will save to " + info.path);
  } catch (e) {
    $("downloads-status").textContent = "Could not set download folder: " + e;
    setStatus("Could not set download folder: " + e);
  }
};
$("data-change-downloads").onclick = async () => {
  try {
    const info = await invoke("pick_and_set_download_dir");
    if (!info) return; // cancelled: change nothing, show nothing
    showDownloadDirInfo(info);
    setStatus("Downloads will save to " + info.path);
  } catch (e) {
    $("downloads-status").textContent = "Could not set download folder: " + e;
    setStatus("Could not set download folder: " + e);
  }
};
$("data-reset-downloads").onclick = async () => {
  try {
    const info = await invoke("set_download_dir", { path: null });
    showDownloadDirInfo(info);
    setStatus("Downloads will save to " + info.path);
  } catch (e) {
    $("downloads-status").textContent = "Could not reset download folder: " + e;
    setStatus("Could not reset download folder: " + e);
  }
};
refreshDownloadsPath();

/* Extensions list in Settings */
async function loadExtensions() {
  const listEl = $("ext-list");
  try {
    const scan = await invoke("scan_chrome_extensions");
    lastExtScan = scan;
    listEl.innerHTML = "";
    if (!scan.extensions.length) {
      $("ext-status").textContent = "No Chrome extensions found. Checked: " + scan.path +
        ". Install the extension in Chrome first, then Rescan.";
      return;
    }
    $("ext-status").textContent = "Found " + scan.extensions.length +
      " in Chrome. Changes apply to new tabs; restart Glass if a tab does not pick an extension up. " +
      "Open a control panel with the puzzle-piece icon top right, next to the bookmark star.";
    for (const ext of scan.extensions) {
      const row = document.createElement("div"); row.className = "ext-row";
      const info = document.createElement("div"); info.className = "ext-info";
      const name = document.createElement("div"); name.className = "ext-name"; name.textContent = ext.name;
      const meta = document.createElement("div"); meta.className = "ext-meta";
      meta.textContent = "v" + (ext.version || "?") +
        (ext.manifest_version ? " \u00b7 MV" + ext.manifest_version : "") +
        " \u00b7 " + extPanelSummary(ext) +
        (ext.newtab_override ? " \u00b7 overrides new tab page (ignored in Glass)" : "");
      info.append(name, meta);
      const details = document.createElement("details"); details.className = "ext-details";
      const summary = document.createElement("summary"); summary.textContent = t("details");
      const detailBody = document.createElement("div"); detailBody.className = "ext-meta";
      detailBody.textContent = ext.id +
        (ext.permissions && ext.permissions.length
          ? " \u00b7 permissions: " + ext.permissions.join(", ") : "");
      details.append(summary, detailBody);
      info.appendChild(details);
      const icon = document.createElement("span"); icon.className = "icon-chip ext-icon";
      if (ext.icon) {
        const img = document.createElement("img"); img.src = ext.icon; img.alt = ""; img.draggable = false;
        icon.appendChild(img);
      } else {
        const letter = document.createElement("span"); letter.className = "icon-letter";
        letter.textContent = (ext.name || "?")[0].toUpperCase(); icon.appendChild(letter);
      }
      const toggle = document.createElement("button");
      toggle.className = "toggle" + (ext.enabled ? " on" : "");
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", String(!!ext.enabled));
      toggle.title = "Enable " + ext.name + " in Glass";
      toggle.innerHTML = "<span></span>";
      toggle.onclick = async () => {
        const next = !toggle.classList.contains("on");
        toggle.disabled = true;
        try {
          await invoke("set_extension_enabled", { id: ext.id, enabled: next });
          toggle.classList.toggle("on", next);
          toggle.setAttribute("aria-checked", String(next));
          $("ext-status").textContent = ext.name + (next
            ? " enabled in Glass. Open its panel with the puzzle-piece icon top right (new tab); restart Glass if it does not appear."
            : " disabled in Glass. Restart Glass to fully unload it.");
          loadExtensions(); // refresh Open panel buttons
        } catch (err) { $("ext-status").textContent = "Could not change " + ext.name + ": " + err; }
        toggle.disabled = false;
      };
      const controls = document.createElement("div"); controls.className = "ext-controls";
      const actions = extActions(ext);
      if (ext.enabled && actions.length) {
        const open = document.createElement("button");
        open.className = "data-btn ext-open-btn";
        open.textContent = t("openPanel");
        open.title = "Open " + ext.name + " " + actions[0].kind + " as a tab";
        open.onclick = () => { closeSettings(); openExtensionPage(ext, actions[0]); };
        controls.appendChild(open);
      }
      controls.appendChild(toggle);
      row.append(icon, info, controls);
      listEl.appendChild(row);
    }
  } catch (e) {
    $("ext-status").textContent = "Extension scan failed: " + e;
  }
}
$("ext-rescan").onclick = loadExtensions;

async function refreshDataSection() {
  refreshMasterUI(true);
  const st = await refreshVaultStatus();
  if (st.locked) {
    $("pw-status").textContent = t("vaultLocked");
  } else {
    try { await loadVault(); updatePwCount(); }
    catch (e) { $("pw-status").textContent = t("couldNotVault", { e }); }
  }
  loadExtensions();
}



/* ---------- v1.1 internal pages: History (Ctrl+H), Downloads (Ctrl+J) ---------- */
/* PURE-HISTORY-START */
function filterHistory(list, query) {
  const q = String(query || "").trim().toLowerCase();
  const items = Array.isArray(list) ? list : [];
  if (!q) return items.slice();
  return items.filter((h) => (h.title || "").toLowerCase().includes(q) ||
    (h.url || "").toLowerCase().includes(q));
}
/* PURE-HISTORY-END */
async function openInternalPage(kind) {
  hideMenu(); hideAutocomplete(); closeSettings(); closeDownloads();
  const existing = tabs.find((tb) => tb.internal === kind);
  if (existing) { await activateTab(existing.id); renderInternalPage(); return existing; }
  const tab = await newTab("", true, { internal: kind });
  render(); await syncVisibility(true, false);
  const search = $("internal-search"); if (search) search.focus();
  return tab;
}
function renderInternalPage() {
  const tab = activeTab();
  const wrap = $("internal-page");
  if (!wrap || !isInternalPage(tab)) return;
  const kind = tab.internal;
  $("internal-title").textContent = kind === "history" ? t("history")
    : kind === "log" ? t("errorLog") : t("downloads");
  const search = $("internal-search");
  search.placeholder = t("search");
  search.style.display = kind === "downloads" ? "none" : "";
  $("internal-clear").textContent = t("clear");
  const list = $("internal-list");
  list.innerHTML = "";
  if (kind === "log") { renderErrorLog(list, search.value); return; }
  if (kind === "downloads") {
    if (!downloads.length) {
      const empty = document.createElement("div"); empty.className = "dl-empty";
      empty.textContent = t("noDownloads");
      list.appendChild(empty); return;
    }
    for (const d of downloads) list.appendChild(buildDownloadRow(d));
    return;
  }
  const items = filterHistory(history, search.value);
  if (!items.length) {
    const empty = document.createElement("div"); empty.className = "dl-empty";
    empty.textContent = history.length ? t("noMatches") : t("noHistory");
    list.appendChild(empty); return;
  }
  for (const h of items) {
    const row = document.createElement("div"); row.className = "internal-row";
    row.appendChild(iconChip(h.url, "small"));
    const main = document.createElement("div"); main.className = "internal-info";
    const title = document.createElement("div"); title.className = "internal-title";
    title.textContent = h.title || h.url;
    const sub = document.createElement("div"); sub.className = "internal-url";
    sub.textContent = h.url + (h.at ? " \u00b7 " + new Date(h.at).toLocaleString() : "");
    main.append(title, sub);
    main.onclick = () => navigateActive(h.url);
    const del = document.createElement("button"); del.className = "internal-delete";
    del.textContent = "\u00d7"; del.title = t("removeFromHistory");
    del.onclick = (e) => {
      e.stopPropagation();
      history = history.filter((x) => x.url !== h.url);
      save("glass.history", history); renderRecent(); renderInternalPage();
    };
    row.append(main, del);
    list.appendChild(row);
  }
}
if ($("internal-search")) $("internal-search").addEventListener("input", renderInternalPage);
if ($("internal-clear")) $("internal-clear").onclick = () => {
  const tab = activeTab(); if (!isInternalPage(tab)) return;
  if (tab.internal === "log") {
    invoke("clear_error_log").then(() => {
      setStatus(t("logCleared")); renderInternalPage();
    }).catch((e) => setStatus(String(e)));
    return;
  } else if (tab.internal === "history") {
    history = []; save("glass.history", history); renderRecent();
    setStatus(t("historyCleared"));
  } else {
    downloads = downloads.filter((d) => d.status === "downloading" || d.status === "paused");
    saveDownloads(); updateDlBadge(); renderDownloads();
    setStatus(t("clearHistoryBtn"));
  }
  renderInternalPage();
};
if ($("internal-close")) $("internal-close").onclick = () => { if (activeId) closeTab(activeId); };
if ($("zoom-btn")) $("zoom-btn").onclick = () => executeHotkey("zoom-reset");


/* ---------- v1.3 error log page (glass://log) ---------- */
let errorLogText = "";
let errorLogCategory = "all";
let errorLogTimer = null;
async function refreshErrorLog() {
  try {
    errorLogText = await rawInvoke("read_error_log");
  } catch (e) {
    errorLogText = "Could not read error log: " + e;
  }
  const tab = activeTab();
  if (tab && tab.internal === "log") renderInternalPage();
}
function renderErrorLog(list, query) {
  const bar = document.createElement("div"); bar.className = "log-bar";
  const select = document.createElement("select"); select.className = "log-filter";
  for (const cat of ["all", ...LOG_CATEGORIES]) {
    const opt = document.createElement("option");
    opt.value = cat;
    opt.textContent = cat === "all" ? t("allCategories") : cat;
    if (cat === errorLogCategory) opt.selected = true;
    select.appendChild(opt);
  }
  select.onchange = () => { errorLogCategory = select.value; renderInternalPage(); };
  const copyBtn = document.createElement("button"); copyBtn.className = "data-btn";
  copyBtn.textContent = t("copyLog");
  copyBtn.onclick = async () => {
    await refreshErrorLog();
    const header = "Glass error log copy\nCopied: " + new Date().toISOString() +
      "\nWindow: " + WIN_LABEL + "\nUser agent: " + navigator.userAgent +
      "\nLanguage: " + settings.language + "\n---\n";
    try { await navigator.clipboard.writeText(header + errorLogText); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = header + errorLogText;
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); } catch {}
      ta.remove();
    }
    glog("startup", "error log copied chars=" + errorLogText.length);
    setStatus(t("logCopied"));
  };
  const refreshBtn = document.createElement("button"); refreshBtn.className = "data-btn";
  refreshBtn.textContent = t("refreshLog");
  refreshBtn.onclick = () => refreshErrorLog();
  bar.append(select, copyBtn, refreshBtn);
  const note = document.createElement("div"); note.className = "log-note";
  note.textContent = t("logPrivacy");
  const pre = document.createElement("pre"); pre.className = "log-pre";
  const shown = filterLogText(errorLogText, errorLogCategory, query);
  pre.textContent = shown || t("logEmpty");
  list.append(bar, note, pre);
  /* Auto-refresh while the log tab is open, so Brian can reproduce
     a bug in another tab/window and watch entries land. */
  clearTimeout(errorLogTimer);
  errorLogTimer = setTimeout(() => {
    const tab = activeTab();
    if (tab && tab.internal === "log") refreshErrorLog();
  }, 3000);
  if (!errorLogText) refreshErrorLog();
}
if ($("open-error-log")) $("open-error-log").onclick = () => openInternalPage("log");

/* ---------- v1.1 page translation ----------
   Free route: MyMemory translation API (api.mymemory.translated.net),
   no key, no paid service. The injected script batches visible text
   nodes, translates them, and keeps originals so Show original can
   restore without reload. Limits: free quota per day, long pages are
   capped, failure leaves the page untouched and says so in a toast
   via document title marker checked by Glass. */
function translateScript(target) {
  return `(async () => {
    const target = ${JSON.stringify(target)};
    if (window.__glassOriginals) {
      for (const [node, text] of window.__glassOriginals) node.nodeValue = text;
      window.__glassOriginals = null;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|INPUT)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        return n.nodeValue.trim().length > 1 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const nodes = [];
    while (walker.nextNode() && nodes.length < 400) nodes.push(walker.currentNode);
    window.__glassOriginals = nodes.map((n) => [n, n.nodeValue]);
    const batches = [];
    let batch = [], len = 0;
    for (const n of nodes) {
      const text = n.nodeValue.trim();
      if (len + text.length > 420 && batch.length) { batches.push(batch); batch = []; len = 0; }
      batch.push(n); len += text.length + 4;
    }
    if (batch.length) batches.push(batch);
    let done = 0;
    for (const group of batches) {
      const joined = group.map((n) => n.nodeValue.trim()).join("\\n@@@\\n");
      try {
        const res = await fetch("https://api.mymemory.translated.net/get?q=" +
          encodeURIComponent(joined) + "&langpair=autodetect|" + target);
        const data = await res.json();
        const out = data && data.responseData && data.responseData.translatedText;
        if (!out) continue;
        const parts = out.split(/\\s*@@@\\s*/);
        group.forEach((n, i) => { if (parts[i]) { n.nodeValue = n.nodeValue.replace(n.nodeValue.trim(), parts[i].trim()); done++; } });
      } catch (e) { /* leave this batch as is */ }
    }
    document.documentElement.lang = target;
    return done;
  })()`;
}
async function translateActivePage(target) {
  const tab = activeTab();
  if (!tab || !tab.created || isHome(tab) || isInternalPage(tab)) {
    setStatus(t("openSiteTranslate")); return;
  }
  setStatus(t("translating"));
  glog("translate", "translate to " + target + " host=" + hostOf(tab.url));
  try {
    await invoke("eval_tab", { id: tab.id, script: translateScript(target) });
    setStatus(t("translated"));
  } catch (e) {
    setStatus(t("translateFailed", { e }));
  }
}
async function restoreOriginalPage() {
  const tab = activeTab();
  if (!tab || !tab.created) return;
  try {
    await invoke("eval_tab", { id: tab.id, script:
      "if (window.__glassOriginals) { for (const [n,t] of window.__glassOriginals) n.nodeValue = t; window.__glassOriginals = null; }" });
    setStatus(t("originalRestored"));
  } catch { activeTabAction("reload"); }
}
if ($("translate-btn")) $("translate-btn").onclick = (e) => {
  e.stopPropagation();
  const r = $("translate-btn").getBoundingClientRect();
  showMenu(r.right - 280, r.bottom + 6, [
    { label: t("translateToEn"), action: () => translateActivePage("en") },
    { label: t("translateToDe"), action: () => translateActivePage("de") },
    { label: t("showOriginal"), action: restoreOriginalPage },
    { sep: true },
    { label: "UI language: " + (settings.language === "de" ? "Deutsch" : "English") + " (Settings)",
      action: openSettings },
  ]);
};

/* ---------- v1.1 updater (top of Settings) ---------- */
let updateInfo = null;
function showUpdateInfo(info) {
  updateInfo = info;
  const cur = $("update-current"), st = $("update-status"), inst = $("update-install");
  if (cur) cur.textContent = "Glass v" + info.current;
  /* Item 21: when the installed version is same or newer than the
     newest GitHub release, say up to date with the CURRENT version.
     Never print an older release number as "latest". */
  const available = !!info.available &&
    compareVersions(info.latest, info.current) > 0;
  if (st) st.textContent = available
    ? t("updateAvailable", { v: info.latest })
    : t("upToDate", { v: info.current });
  if (inst) inst.classList.toggle("hidden", !available);
}
async function checkForUpdates(manual) {
  if (!manual && pointerDrag) { setTimeout(() => checkForUpdates(false), 15000); return null; }
  const st = $("update-status");
  if (manual && st) st.textContent = t("checkingUpdates");
  try {
    const info = await invoke("check_update");
    glog("updater", "check current=" + info.current + " latest=" + info.latest +
      " available=" + !!info.available + " manual=" + !!manual);
    showUpdateInfo(info);
    if (info.available && !manual)
      setStatus(t("updateAvailableToast", { v: info.latest }));
    if (manual && !info.available) setStatus(t("upToDateToast", { v: info.current }));
    return info;
  } catch (e) {
    if (st) st.textContent = t("updateCheckFailed", { e });
    if (manual) setStatus(t("updateCheckFailed", { e }));
    return null;
  }
}
if ($("update-check")) $("update-check").onclick = () => checkForUpdates(true);
if ($("update-install")) $("update-install").onclick = async () => {
  if (!updateInfo || !updateInfo.asset_url) { await checkForUpdates(true); return; }
  const st = $("update-status");
  if (st) st.textContent = t("downloadingUpdate", { v: updateInfo.latest });
  saveSessionNow();
  try {
    glog("updater", "installing v" + updateInfo.latest);
    await invoke("install_update", { url: updateInfo.asset_url, name: updateInfo.asset_name || "Glass-setup.exe" });
  } catch (e) {
    if (st) st.textContent = t("updateFailed", { e });
    setStatus(t("updateFailed", { e }));
  }
};

/* Taskbar restore: show the pre-minimize snapshot briefly while
   WebView2 repaints, so there is no black second. */
let restoreFadeTimer = null;
function flashSnapshotOnRestore() {
  if (!lastSnapshot || anyOverlay()) return;
  showSnapshot(lastSnapshot);
  clearTimeout(restoreFadeTimer);
  restoreFadeTimer = setTimeout(() => { if (!anyOverlay()) showSnapshot(""); }, 350);
}
window.addEventListener("focus", flashSnapshotOnRestore);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") flashSnapshotOnRestore();
});


applySettings();
glog("startup", "UI started window=" + WIN_LABEL + " lang=" + settings.language +
  " tabsPosition=" + settings.tabsPosition + " ua=" + navigator.userAgent);
renderRecent();
invoke("vault_set_autolock", { secs: Number(settings.autoLockSecs) || 900 }).catch(() => {});
wireEvents().then(async () => {
  await restoreSessionOrHome();
  /* Master password: unlock prompt on startup (main window only,
     tear-out windows share the Rust vault state). Cancelling
     leaves the vault locked, browsing works normally. */
  if (IS_MAIN_WINDOW) {
    const st = await refreshVaultStatus();
    if (st.locked) {
      if (await ensureVaultUnlocked()) {
        try { await loadVault(); updatePwCount(); } catch {}
      }
    } else if (st.exists) {
      try { await loadVault(); updatePwCount(); } catch {}
    }
  }
  setTimeout(() => checkForUpdates(false), 4000); // quiet startup check
});
