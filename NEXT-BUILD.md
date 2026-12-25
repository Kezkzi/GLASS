# Glass next build collection (started 2026-12-24)
Do not build until Brian says go. Collect items here.

1. Window controls: macOS-style traffic light dots top right, from Brian's original Rustify
   install (older Davidonchik/rustify layout, screenshot 2026-12-24): three small round dots,
   yellow minimize, green maximize, red close, in that order left to right.
   NOT the newer capsule pill controls in current main. Port to Glass CSS/JS replacing
   current min/max/close, hover shows symbols, keep website tint integration.

2. Very simple, very quick animations for tab refresh, tab closing, tab opening/switching.
   Fast and subtle only, no fancy effects. Target roughly 100-150ms, must not hurt drag smoothness or fixed tab sizes (close X stays put).

3. Drag tab out of tab bar pops into a new Glass window like Chrome; drag it back into
   another window's tab bar reattaches it with the others. Needs multi-window support:
   each window own tab strip/session, tab state (url, title, pinned, history position)
   transfers, page reload on move is acceptable v1 if live webview move is impossible
   in Tauri multiwebview. Both Left and Top tab modes.

4. Simple built-in password manager, Chrome-like but simpler and better looking:
   - Detect login forms, offer to save email/username + password after submit.
   - Autofill on return visit, multiple accounts per site with picker.
   - Integrated into existing key button top right: list, search, edit, delete,
     copy username/password, show/hide, add manually.
   - Storage in existing DPAPI-encrypted vault, never plaintext localStorage.
   - Keep Chrome CSV import/export working with the same vault.

5. Translate options: browser UI language English (standard) or German, settings toggle.
   Page translation: translate current page text to English or German (button/menu),
   free service route, no paid API. Confirm scope with Brian at build time:
   UI only, page only, or both.

6. Bug: fast clicking from one tab to another sometimes does not register the click.
   Likely pointer-drag threshold/click suppression or renderTabs replacing DOM nodes
   mid-click. Fix so rapid tab switching always registers, drag still works.

7. Toolbar buttons bolder/thicker icons (back, forward, reload, star, puzzle, key,
   download), iPhone battery-percentage style weight: chunkier strokes, slightly larger,
   still monochrome black/white, website tint kept.

8. Settings redesign, bolder look matching toolbar buttons: use full width (much empty
   space at sides now), simpler layout, chunkier type and controls.
   Extensions section especially: prettier cards/rows, icon, name, version, toggle,
   Open panel; hide raw IDs/permissions behind expandable details.

9. Fix black screen behind menus: page webview is hidden while menu/modal/autocomplete
   open ("Page paused while a menu is open" pill). Keep site visible in background:
   capture page snapshot before hiding and show it dimmed behind the menu, or shrink/
   offset webview so menu does not need hiding. Snapshot approach preferred, remove pill.

10. History page Ctrl+H (Strg+H) and Downloads page Ctrl+J (Strg+J), each opens in a
    new tab like Chrome. History: searchable list, click to open, delete single/all.
    Downloads: full-page version of download panel, open file/show in folder/clear.
    Hotkeys must work page-focused too (add to Rust accelerator whitelist).

11. Fix black flash about 1s when restoring Glass from taskbar after minimize.
    Likely WebView2 repaint/acrylic recomposition. Options: keep webview visible state,
    snapshot on minimize shown until first paint, disable acrylic interaction, set
    window background to theme colour so flash is dark grey not black.

12. Basic password/email protection against credential-stealer malware:
    - Vault stays DPAPI-encrypted, tied to Windows account (already).
    - Master password option: vault additionally encrypted with key derived from
      master password (Argon2id + AES-GCM), unlock on startup, auto-lock timer.
    - Windows Hello / PIN confirmation before showing, copying or exporting passwords.
    - Export requires master password + typed EXPORT (already typed confirm).
    - Honest limit: malware running as Brian while vault unlocked can still read
      memory/keylog. Protection raises bar for offline file stealers, not invincible.

13. Download controls: pause/resume and cancel buttons per download, bold aesthetic
    progress bar matching new bold UI. Needs total size: WebView2 download API via
    ICoreWebView2DownloadOperation (bytes received/total, pause/resume/cancel),
    replacing current file-size polling. Show percent, speed, ETA when total known.

14. Fix HTML5 fullscreen (YouTube etc.) to actual fullscreen: page element fills whole
    screen, Glass UI hidden, Esc exits, restore previous window state/bounds.
    WebView2 ContainsFullScreenElementChanged handling.
15. Remove bottom status/tips bar. Tips/status messages pop up as small good-looking
    toast box bottom left, about 10 seconds, then fade out with quick animation.

16. Page zoom like Chrome: Ctrl+Plus zoom in, Ctrl+Minus zoom out, Ctrl+0 reset,
    Ctrl+mouse wheel. Per-site zoom remembered, default zoom in Settings,
    zoom indicator/reset in address bar area. Works page-focused (accelerator whitelist).

Build plan agreed 2026-12-25: v1.1 = packages 1-3 (rendering, downloads/history/zoom,
look and feel), Brian tests, then v1.2 = vault (4+12) plus tab tear-out (3) last alone.
Build only when Brian says go.

17. Built-in updater: check GitHub releases Kezkzi/GLASS on startup/settings, show
    update available toast, one-click download and install over current version,
    restart, settings/bookmarks/vault/session preserved. Tauri updater plugin or
    custom release-asset download + silent NSIS install. No manual reinstall.
    Updater UI at top of Settings: current version, check now button, update state,
    part of settings design overhaul (item 8), bold and simple.

18. Bug: on startup with multiple restored tabs, webviews overlap/glitch, worse with
    more tabs. Likely all restored tab webviews visible at once / bounds not applied
    until switch. Fix: only active tab webview visible, others hidden until selected,
    bounds applied before first show.

19. Back/forward/reload arrows thicker strokes, less pointy arrowheads (rounder),
    next batch after v1.1 test. Screenshot 2026-12-25.

20. Bug: Show in folder after download opens Documents folder instead of actual
    download folder/file location. Fix explorer /select path handling.

21. Updater numbers mismatch: Settings showed Current Glass v1.1.1 but "You are on
    the latest version (v1.0.10)". Fix compare: if current >= latest release, say
    up to date with current version, never show older release as latest.

22. German UI translation incomplete: only "Einstellungen" heading translated,
    Settings rows/descriptions/buttons still English. Translate full UI strings
    EN/DE, audit every visible string.

23. Password autofill popup automatically when on a website with saved password,
    no manual key button click. Brian confirmed password manager works 2026-12-25.

24. Bug: tab popout/tear-out does not work at all (Brian test 2026-12-25 v1.2.0).
    Diagnose drag threshold/direction, menu Move to new window, multi-window creation.
    Brian update: tear-out works only if website open, not plain/home tab.
    Crashed on second try. Fix both: home tab tear-out, crash on repeat tear-out.

25. Bug v1.2.1: tear-out works, reattach popped-out window tab back into other
    window tabs does not. Fix reattach drag/drop detection over target window.

26. Bug v1.2.2: reattach still does not work. Weird CMD window opens sometimes
    while dragging, drag interrupted. Fix console window spawn (CREATE_NO_WINDOW
    on all child processes) and reattach path with real diagnostic logging.


27. v1.3.0 final release: error log glass://log + Settings button,
    all major functions, copy/clear/filter/auto-refresh, redacted,
    persisted capped error-log.txt, reattach-debug merged. Built
    2026-12-25 after pop-in/out confirmed working.
