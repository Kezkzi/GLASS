"use strict";
const T = window.__TAURI__;
const invoke = T ? T.core.invoke : async () => { throw new Error("Tauri API missing"); };
const listen = T ? T.event.listen : async () => () => {};
const appWindow = T ? T.window.getCurrentWindow() : null;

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
let settings = { acrylic: false, bookmarksBar: true, sidebarWidth: 260, searchEngine: "duckduckgo", accent: "mono", tabColor: true, tabsPosition: "left", downloadDir: "", restoreTabs: true };
try { settings = { ...settings, ...(JSON.parse(localStorage.getItem("glass.settings")) || {}) }; } catch {}
/* v0.4: monochrome theme. A saved colour accent from v0.3 would hide the
   new black/white look, so reset to mono exactly once; the user can pick
   a colour again in Settings afterwards and it will stick. */
if (!settings.themeV4) { settings.accent = "mono"; settings.themeV4 = true; saveSettings(); }
function saveSettings() { localStorage.setItem("glass.settings", JSON.stringify(settings)); }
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
  if (/^(javascript|data|blob):/.test(u)) return true;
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
    try { localStorage.removeItem("glass.session"); } catch {}
    return;
  }
  try { save("glass.session", serializeSession(tabs, activeId)); } catch {}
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
function setStatus(text) { statusEl.textContent = text || ""; }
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
const overlays = { menu: false, modal: false, settings: false, autocomplete: false, downloads: false };
function anyOverlay() { return Object.values(overlays).some(Boolean); }
function restoreAddressFocus(wasFocused, selStart, selEnd) {
  /* Only mid-edit: after Enter submits, dirty is cleared and focus must
     be allowed to move into the page instead of snapping back here. */
  if (!wasFocused || !addressDirty || document.activeElement === addressEl) return;
  addressEl.focus();
  try { addressEl.setSelectionRange(selStart, selEnd); } catch {}
}
async function updateOverlayVisibility() {
  const open = anyOverlay();
  const wasFocused = document.activeElement === addressEl;
  const selStart = addressEl.selectionStart, selEnd = addressEl.selectionEnd;
  $("overlay-dim").classList.toggle("hidden", !open || overlays.settings || isHome(activeTab()));
  if (open) {
    lastShownId = "__overlay__";
    try { await invoke("show_tab", { id: null, focus: false }); } catch {}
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
  const showHome = isHome(tab);
  homeEl.style.display = showHome ? "flex" : "none";
  const showId = showHome ? null : tab.id;
  /* Page focus is opt-in and never granted while the address bar is being
     edited: v0.6 show_tab always called set_focus() in Rust, so closing
     the autocomplete dropdown (or any overlay) yanked keyboard focus into
     the page mid-typing and the rest of the input went to the website. */
  const mayFocus = !!focusPage && !addressDirty && document.activeElement !== addressEl;
  if (force || showId !== lastShownId || mayFocus) {
    lastShownId = showId;
    try { await invoke("show_tab", { id: showId, focus: mayFocus }); } catch (e) { console.warn(e); }
  }
  if (!showHome) scheduleBounds();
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
function askModal(title, label, value, label2, value2) {
  return new Promise((resolve) => {
    modalResolve = resolve;
    $("modal-title").textContent = title;
    $("modal-label").textContent = label;
    $("modal-input").value = value || "";
    const has2 = label2 !== undefined;
    $("modal-label2").classList.toggle("hidden", !has2);
    $("modal-input2").classList.toggle("hidden", !has2);
    if (has2) { $("modal-label2").textContent = label2; $("modal-input2").value = value2 || ""; }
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
$("modal-ok").onclick = () => closeModal({ value: $("modal-input").value.trim(), extra: $("modal-input2").value.trim() });
$("modal").addEventListener("click", (e) => { if (e.target === $("modal")) closeModal(null); });
for (const id of ["modal-input", "modal-input2"]) {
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
    (tab.loading ? " loading" : "") + (tab.pinned ? " pinned" : "");
  row.title = (tab.title ? tab.title + "\n" : "") + (tab.url || "New Tab");
  /* Same website-colour gradient on the active tab in both modes. */
  if (tab.id === activeId) { const grad = tabGradient(tab); if (grad) row.style.background = grad; }
  if (tab.pinned && !topMode) { const p = document.createElement("span"); p.className = "pin-mark"; p.textContent = "◆"; row.appendChild(p); }
  row.appendChild(iconChip(tab.url || "about:blank", topMode ? "small" : ""));
  if (!(topMode && tab.pinned)) {
    const label = document.createElement("span"); label.className = "t";
    label.textContent = (tab.muted ? "(muted) " : "") + (tab.title || (isHome(tab) ? "New Tab" : tab.url));
    row.appendChild(label);
    const x = document.createElement("button"); x.className = "x"; x.textContent = "×"; x.title = "Close tab";
    x.onclick = (e) => { e.stopPropagation(); closeTab(tab.id); };
    row.appendChild(x);
  }
  row.onclick = () => activateTab(tab.id);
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
    s.textContent = "Bookmarks bar: Ctrl+D adds the current page, right-click here for folders";
    barEl.appendChild(s); return;
  }
  for (const node of bookmarks) barEl.appendChild(barItem(node));
  requestAnimationFrame(() => {
    if (barEl.scrollWidth > barEl.clientWidth + 4 && !$("bar-overflow")) {
      const btn = document.createElement("button");
      btn.id = "bar-overflow"; btn.textContent = "»"; btn.title = "All bookmarks";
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
      const x = document.createElement("button"); x.className = "x"; x.textContent = "×"; x.title = "Delete";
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
    { label: "Reload", disabled: !tab.created || isHome(tab), action: () => invoke("tab_action", { id: tab.id, action: "reload" }).catch(() => {}) },
    { label: "Duplicate tab", disabled: isHome(tab), action: () => newTab(tab.url, true, tab.extPanel ? { extPanel: tab.extPanel, title: tab.title } : {}) },
    { label: "Open in new tab", disabled: isHome(tab), action: () => newTab(tab.url, true, tab.extPanel ? { extPanel: tab.extPanel, title: tab.title } : {}) },
    { sep: true },
    { label: tab.pinned ? "Unpin tab" : "Pin tab", action: () => togglePin(tab) },
    { label: tab.muted ? "Unmute media" : "Mute media", disabled: !tab.created, action: () => toggleMute(tab) },
    { label: "Copy URL", disabled: isHome(tab), action: () => copyText(tab.url) },
    { sep: true },
    { label: "Close tab", action: () => closeTab(tab.id) },
    { label: "Close other tabs", disabled: tabs.length < 2, action: () => closeMany(tabs.filter((t) => t.id !== tab.id && !t.pinned).map((t) => t.id)) },
    { label: "Close tabs to the right", disabled: idx >= tabs.length - 1, action: () => closeMany(tabs.slice(idx + 1).filter((t) => !t.pinned).map((t) => t.id)) },
  ]);
}
function folderMenu(node, x, y) {
  menuDropParentId = node.id && findNode(node.id) ? node.id : null;
  const items = [];
  if (!node.children.length) items.push({ label: "(empty folder)", disabled: true });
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
  items.push({ label: "Open all in tabs", disabled: !folderUrls(node).length, action: () => openAll(node) });
  showMenu(x, y, items);
}
function bookmarkMenu(node, x, y) {
  if (node.type === "folder") {
    showMenu(x, y, [
      { label: "Open all in tabs", disabled: !folderUrls(node).length, action: () => openAll(node) },
      { sep: true },
      { label: "New bookmark in folder…", action: () => addBookmark(node) },
      { label: "New folder in folder…", action: () => addFolder(node) },
      { sep: true },
      { label: "Rename folder…", action: () => renameNode(node) },
      { label: "Delete folder", danger: true, action: () => deleteNode(node) },
    ]);
  } else {
    showMenu(x, y, [
      { label: "Open", action: () => navigateActive(node.url) },
      { label: "Open in new tab", action: () => newTab(node.url) },
      { label: "Copy URL", action: () => copyText(node.url) },
      { sep: true },
      { label: "Rename…", action: () => renameNode(node) },
      { label: "Delete bookmark", danger: true, action: () => deleteNode(node) },
    ]);
  }
}
barEl.oncontextmenu = (e) => {
  if (e.target !== barEl && !e.target.classList.contains("bar-empty")) return;
  e.preventDefault();
  const tab = activeTab();
  showMenu(e.clientX, e.clientY, [
    { label: "Add current page as bookmark", disabled: !tab || isHome(tab), action: () => addCurrentBookmark(null) },
    { label: "New bookmark…", action: () => addBookmark(null) },
    { label: "New folder…", action: () => addFolder(null) },
  ]);
};
bookmarksEl.oncontextmenu = (e) => {
  if (e.target !== bookmarksEl) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, [
    { label: "New bookmark…", action: () => addBookmark(null) },
    { label: "New folder…", action: () => addFolder(null) },
  ]);
};

markBookmarkContainer(barEl, () => null);
markBookmarkContainer(bookmarksEl, () => null);
markBookmarkContainer(menuEl, () => menuDropParentId); // undefined = context menu, not a drop container

/* ---------- bookmark actions ---------- */
function targetList(parent) { return parent ? parent.children : bookmarks; }
async function addFolder(parent) {
  const r = await askModal("New folder", "Folder name", "New folder");
  if (!r || !r.value) return;
  const node = { id: nodeId(), type: "folder", title: r.value, children: [] };
  targetList(parent).push(node);
  if (parent) expandedFolders.add(parent.id);
  saveBookmarks(); renderBookmarks();
}
async function addBookmark(parent) {
  const tab = activeTab();
  const r = await askModal("New bookmark", "Name", tab && !isHome(tab) ? (tab.title || "") : "",
                           "URL", tab && !isHome(tab) ? tab.url : "");
  if (!r || !r.extra) return;
  const url = normalizeInput(r.extra);
  targetList(parent).push({ id: nodeId(), type: "bookmark", title: r.value || url, url });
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
  const r = await askModal("Rename", "Name", node.title || "");
  if (!r || !r.value) return;
  node.title = r.value;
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
  clearTimeout(drag.hoverTimer);
  if (drag.ghost) drag.ghost.remove();
  if (drag.sourceEl) drag.sourceEl.classList.remove("dragging");
  document.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
  clearDropMarks();
  document.body.classList.remove("pointer-dragging");
  if (pointerDrag === drag) pointerDrag = null;
}
function cancelPointerDrag() {
  const drag = pointerDrag;
  if (!drag) return;
  const wasActive = drag.active;
  cleanupPointerDrag(drag);
  if (wasActive) suppressDragClickUntil = Date.now() + 250;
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
      setStatus("Bookmark moved");
    }
  } else if (drag.kind === "tab" && target.kind === "tab") {
    const from = tabs.findIndex((t) => t.id === drag.id);
    const dragTab = tabs[from];
    if (dragTab && !!dragTab.pinned === !!target.tab.pinned) {
      tabs.splice(from, 1);
      const to = tabs.findIndex((t) => t.id === target.tab.id) + (target.pos === "after" ? 1 : 0);
      tabs.splice(to, 0, dragTab);
      renderTabs(); saveSessionNow();
      setStatus("Tab moved");
    }
  } else if (drag.kind === "shortcut" && target.kind === "shortcut") {
    const next = moveShortcut(shortcuts, drag.index, target.index, target.pos === "after");
    if (next.some((item, i) => item !== shortcuts[i])) {
      shortcuts = next;
      saveShortcuts(); renderTiles();
      setStatus("Shortcut moved");
    }
  }
}
window.addEventListener("pointermove", (e) => {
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
  updatePointerDragTarget(drag, e);
}, { passive: false });
window.addEventListener("pointerup", (e) => {
  const drag = pointerDrag;
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.active) { pointerDrag = null; return; } // plain click, let it through
  e.preventDefault();
  updatePointerDragTarget(drag, e); // final hit test at release point
  const target = drag.target;
  cleanupPointerDrag(drag);
  suppressDragClickUntil = Date.now() + 250;
  drag.target = target;
  performPointerDrop(drag);
});
window.addEventListener("pointercancel", (e) => {
  if (pointerDrag && e.pointerId === pointerDrag.pointerId) cancelPointerDrag();
});
window.addEventListener("blur", cancelPointerDrag);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pointerDrag) {
    e.preventDefault(); e.stopPropagation();
    cancelPointerDrag();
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
  const tab = { id: String(counter), url: url || "", title: opts.title || "",
    loading: false, created: false, pinned: !!opts.pinned && !!url, muted: false,
    pendingRestore: false,
    extPanel: opts.extPanel || null, statusNote: opts.statusNote || null,
    statusNoteUrl: opts.statusNoteUrl || null, internalRedirect: false,
    notHome: false, createError: null };
  tabs.push(tab); // pinned tabs stay at top because togglePin reorders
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
      } else if (activate) setStatus("Could not open page: " + e);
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
  await invoke("create_tab", { id: tab.id, url, ...r });
  tab.created = true;
  lastBounds = r;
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
  if (tab.id === activeId) await syncVisibility(true, false);
}
/* Startup: restore the saved session (default on) or open one home
   tab. Shells for every tab appear at once in saved order with saved
   titles/pinned state; the previously active tab loads first and is
   shown, the rest reload staggered 150 ms apart in the background.
   Activating a still-pending tab loads it immediately. */
async function restoreSessionOrHome() {
  restoringSession = true;
  let session = { tabs: [], activeIndex: -1 };
  if (settings.restoreTabs === false) {
    try { localStorage.removeItem("glass.session"); } catch {}
  } else {
    session = deserializeSession(load("glass.session", null));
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
  setStatus("Restored " + shells.length + (shells.length === 1 ? " tab" : " tabs"));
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
  const url = normalizeInput(raw);
  if (!url) return;
  clearHomeSearch(); // submitted query must not linger on the next new tab
  addressDirty = false; // submit ends the edit; bar may sync to the real URL
  addressEl.blur(); // keyboard goes to the page, like Chrome after Enter
  let tab = activeTab();
  if (!tab) tab = await newTab("");
  /* User navigation ends any panel/redirect state on this tab. */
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
    else setStatus("Could not open page: " + e);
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
  const idx = tabs.findIndex((t) => t.id === id);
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
  setStatus(tab.muted ? "Media muted in this tab (current page)" : "Media unmuted in this tab");
}
function pushHistory(tab, countVisit) {
  if (!tab.url || tab.url === "about:blank") return;
  if (isInternalNewTabUrl(tab.url, { includeBlank: true })) return;
  if (/^(chrome|edge)-extension:/i.test(tab.url)) return; // panels are not history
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
    setStatus(e.payload.title === "filled"
      ? "Login filled. Check it, then press the site's login button."
      : "No login fields found on this page.");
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
$("reload").onclick = () => activeTabAction("reload");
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
  $("win-min").onclick = () => appWindow.minimize();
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
  switch (action) {
    case "new-tab": newTab(""); break;
    case "close-tab": if (activeId) closeTab(activeId); break;
    case "focus-address":
      hideMenu(); hideAutocomplete(); closeSettings(); closeDownloads();
      addressEl.focus(); addressEl.select();
      break;
    case "reload": activeTabAction("reload"); break;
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
                   r: "reload", d: "bookmark" }[k];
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
        { label: "Edit shortcut…", iconUrl: shortcut.url, action: () => editShortcut(index) },
        { label: "Remove shortcut", danger: true, action: () => removeShortcut(index) },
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
    add.title = "Add a shortcut";
    const plus = document.createElement("div");
    plus.className = "tile-plus";
    plus.textContent = "+";
    const label = document.createElement("div");
    label.className = "tile-label";
    label.textContent = "Add";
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
    name = r.value; url = r.extra;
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
    setStatus((existing ? "Shortcut updated: " : "Shortcut added: ") + entry.name);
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
  document.querySelectorAll("#set-accent .swatch").forEach((el) =>
    el.classList.toggle("on", el.dataset.accent === settings.accent));
}
$("logo-btn").onclick = () => overlays.settings ? closeSettings() : openSettings();
$("logo-btn-top").onclick = () => overlays.settings ? closeSettings() : openSettings();
$("settings-close").onclick = closeSettings;
$("set-acrylic").onclick = () => { settings.acrylic = !settings.acrylic; saveSettings(); applySettings(); syncSettingsUI();
  setStatus(settings.acrylic ? "Acrylic blur on (dragging may lag on Windows 10)" : "Acrylic blur off, smooth dragging"); };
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
  setStatus(settings.tabsPosition === "top" ? "Tabs on top" : "Tabs on the left");
};
$("set-restore-tabs").onclick = () => {
  settings.restoreTabs = settings.restoreTabs === false;
  saveSettings(); syncSettingsUI();
  if (settings.restoreTabs) {
    saveSessionNow();
    setStatus("Tabs will restore on startup");
  } else {
    try { localStorage.removeItem("glass.session"); } catch {}
    setStatus("Restore off, saved session cleared");
  }
};
for (const [name, [a1, a2]] of Object.entries(ACCENTS)) {
  const b = document.createElement("button");
  b.className = "swatch"; b.dataset.accent = name; b.title = name;
  b.style.background = a1;
  b.onclick = () => { settings.accent = name; saveSettings(); applySettings(); syncSettingsUI(); };
  $("set-accent").appendChild(b);
}
async function confirmAction(title, text) {
  const r = await askModal(title, text + " Type DELETE to confirm:", "");
  return !!r && r.value.toUpperCase() === "DELETE";
}
$("set-reset-shortcuts").onclick = () => {
  shortcuts = deserializeShortcuts(null); // the six defaults
  saveShortcuts(); renderTiles();
  setStatus("Home shortcuts reset to the defaults");
};
$("set-clear-history").onclick = async () => {
  if (!(await confirmAction("Clear history", "All history and visit counts will be deleted."))) return;
  history = []; save("glass.history", history); renderRecent(); setStatus("History cleared");
};
$("set-clear-bookmarks").onclick = async () => {
  if (!(await confirmAction("Clear bookmarks", "All bookmarks and folders will be deleted."))) return;
  bookmarks = []; saveBookmarks(); renderBookmarks(); renderAddress(); setStatus("Bookmarks cleared");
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

/* Password vault lives in memory only after DPAPI decrypt; never localStorage. */
let vault = null;
async function loadVault() {
  if (vault) return vault;
  const data = await invoke("vault_load");
  vault = data ? JSON.parse(data) : [];
  if (!Array.isArray(vault)) vault = [];
  return vault;
}
async function saveVault() {
  await invoke("vault_save", { data: JSON.stringify(vault || []) });
}
function updatePwCount() {
  $("pw-count").textContent = vault
    ? vault.length + " password" + (vault.length === 1 ? "" : "s") + " saved in Glass."
    : "";
}
async function fillLoginOnPage() {
  const tab = activeTab();
  if (!tab || isHome(tab) || !tab.created) { setStatus("Open a website first, then fill the login."); return; }
  let entries;
  try { entries = await loadVault(); }
  catch (e) { setStatus("Could not open password vault: " + e); return; }
  const host = hostOf(tab.url);
  const match = entries.find((e) => {
    const h = hostOf(e.url);
    return h && (h === host || host.endsWith("." + h) || h.endsWith("." + host));
  });
  if (!match) { setStatus("No saved login for " + host + ". Import passwords in Settings (logo)."); return; }
  try {
    await invoke("fill_login", { id: tab.id, username: match.username, password: match.password });
    setStatus("Filling login " + (match.username || "(no username)") + " for " + host + "…");
  } catch (e) { setStatus("Fill failed: " + e); }
}
$("fill-login").onclick = fillLoginOnPage;
$("data-fill-login").onclick = fillLoginOnPage;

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
  catch (e) { $("pw-status").textContent = "Could not open password vault: " + e; return; }
  if (!entries.length) { $("pw-status").textContent = "No saved passwords to export yet."; return; }
  const r = await askModal("Export passwords",
    "WARNING: the exported CSV is PLAIN TEXT, anyone with the file has all your passwords. Delete it right after importing elsewhere. Type EXPORT to confirm:", "");
  if (!r || r.value.toUpperCase() !== "EXPORT") return;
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
  showMenu(x, y, [{ label: "Loading extensions…", disabled: true }]);
  let scan;
  try {
    scan = await invoke("scan_chrome_extensions");
    lastExtScan = scan;
  } catch (e) {
    showMenu(x, y, [
      { label: "Extension scan failed", disabled: true, sub: String(e) },
      { label: "Open extension settings", action: openSettings },
    ]);
    return;
  }
  const enabled = scan.extensions.filter((e) => e.enabled);
  if (!enabled.length) {
    showMenu(x, y, [
      { label: "No extensions enabled in Glass", disabled: true },
      { label: "Enable extensions in Settings…", action: openSettings },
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
  items.push({ label: "Manage extensions in Settings…", action: openSettings });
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
  if (d.status === "downloading") d.status = "failed"; // interrupted by restart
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
    downloads.some((d) => d.status === "downloading");
  const unseen = downloadActivityThisSession &&
    downloads.some((d) => d.unseen);
  badge.classList.toggle("hidden", !active && !unseen);
  badge.classList.toggle("active", active);
  $("dl-btn").title = active ? "Downloading… click for downloads"
    : unseen ? "Download finished, click to see it" : "Downloads";
}
function renderDownloads() {
  const list = $("dl-list");
  list.innerHTML = "";
  if (!downloads.length) {
    const empty = document.createElement("div");
    empty.className = "dl-empty";
    empty.textContent = "No downloads yet. Files you download save to your chosen download folder and show up here.";
    list.appendChild(empty);
    return;
  }
  for (const d of downloads) {
    const row = document.createElement("div"); row.className = "dl-row";
    const name = document.createElement("div"); name.className = "dl-name";
    name.textContent = d.filename; name.title = d.path || d.filename;
    const meta = document.createElement("div"); meta.className = "dl-meta";
    const when = d.time ? new Date(d.time).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    const status = d.status === "downloading"
      ? "Downloading" + (d.size != null ? " · " + formatBytes(d.size) + " so far" : "…")
      : d.status === "done" ? "Done" + (d.size != null ? " · " + formatBytes(d.size) : "")
      : "Failed";
    meta.textContent = [status, when].filter(Boolean).join(" · ");
    const actions = document.createElement("div"); actions.className = "dl-actions";
    const openBtn = document.createElement("button"); openBtn.textContent = "Open file";
    const folderBtn = document.createElement("button"); folderBtn.textContent = "Show in folder";
    const usable = d.status === "done" && !!d.path;
    openBtn.disabled = !usable; folderBtn.disabled = !usable;
    openBtn.onclick = () => openDownload(d, false);
    folderBtn.onclick = () => openDownload(d, true);
    actions.append(openBtn, folderBtn);
    row.append(name, meta, actions);
    list.appendChild(row);
  }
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
  downloads = downloads.filter((d) => d.status === "downloading");
  saveDownloads(); updateDlBadge(); renderDownloads();
  setStatus("Download history cleared, files stay where they are");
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
  if (p.size != null) entry.size = p.size;
  if (p.status === "started") {
    entry.status = "downloading"; entry.time = Date.now();
    setStatus("Downloading " + entry.filename + (p.folder ? " to " + p.folder : "") + "…");
    saveDownloads();
  } else if (p.status === "progress") {
    entry.status = "downloading"; // bytes so far, no total is known
  } else if (p.status === "done" || p.status === "failed") {
    entry.status = p.status;
    entry.unseen = $("downloads-panel").classList.contains("hidden");
    setStatus(p.status === "done"
      ? "Downloaded " + entry.filename + (p.folder ? " to " + p.folder : "")
      : "Download failed: " + entry.filename);
    saveDownloads();
  }
  updateDlBadge();
  if (!$("downloads-panel").classList.contains("hidden")) renderDownloads();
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
      const info = document.createElement("div");
      const name = document.createElement("div"); name.className = "ext-name"; name.textContent = ext.name;
      const meta = document.createElement("div"); meta.className = "ext-meta";
      meta.textContent = "v" + (ext.version || "?") +
        (ext.manifest_version ? " · MV" + ext.manifest_version : "") +
        " · " + extPanelSummary(ext) +
        (ext.newtab_override ? " · overrides new tab page (ignored in Glass)" : "") +
        " · " + ext.id;
      info.append(name, meta);
      if (ext.permissions && ext.permissions.length) {
        const perms = document.createElement("div"); perms.className = "ext-meta";
        perms.textContent = "permissions: " + ext.permissions.join(", ");
        info.appendChild(perms);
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
        open.textContent = "Open panel";
        open.title = "Open " + ext.name + " " + actions[0].kind + " as a tab";
        open.onclick = () => { closeSettings(); openExtensionPage(ext, actions[0]); };
        controls.appendChild(open);
      }
      controls.appendChild(toggle);
      row.append(info, controls);
      listEl.appendChild(row);
    }
  } catch (e) {
    $("ext-status").textContent = "Extension scan failed: " + e;
  }
}
$("ext-rescan").onclick = loadExtensions;

async function refreshDataSection() {
  try { await loadVault(); updatePwCount(); }
  catch (e) { $("pw-status").textContent = "Password vault: " + e; }
  loadExtensions();
}


applySettings();

renderRecent();
wireEvents().then(() => restoreSessionOrHome());
