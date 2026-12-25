# Glass Browser

Your own clean, glassy browser. Rust backend (Tauri v2), Windows WebView2
(Chromium/Edge engine) underneath, custom glass sidebar UI like Rustify.
Real acrylic blur behind the window on Windows 10 (1809 or newer).

## What works in this MVP

- Glass sidebar with tabs, favicons, close buttons, collapse button
- Right-click a tab: reload, duplicate, pin, mute media, copy URL,
  close others / close to the right
- Compact bookmarks bar under the address bar, with folders:
  right-click the bar, a bookmark or a folder for rename, delete,
  new bookmark/folder, open all in tabs
- Address bar: type a domain or search words (search goes to DuckDuckGo)
- Back / forward / reload, bookmark star (Ctrl+D), bookmarks in the sidebar
- Home page with search box, customizable shortcut tiles and recent
  history: right-click a tile to edit or remove it, the + tile adds
  one, drag tiles to reorder, Settings can reset them to the defaults
- History and bookmarks saved locally on your PC
- Links that open a new window become new Glass tabs
- Shortcuts: Ctrl+T new tab, Ctrl+W close, Ctrl+L address bar,
  Ctrl+R reload, Ctrl+D bookmark, Ctrl+Tab / Ctrl+Shift+Tab switch tab,
  Ctrl+1 to Ctrl+9 jump to a tab (9 = last tab). They work everywhere,
  also while a website has keyboard focus, like Chrome. Other keys
  (Ctrl+F find, Ctrl+P print, zoom, F5) still belong to the website.

## Honest limits

- No Chrome extensions, so no uBlock Origin yet.
- No Google sync and no Chrome passwords. Logins are saved by WebView2
  like in Edge, per site.
- Netflix / Spotify DRM in WebView2 is hit or miss.
- Keep Zen or Chrome as backup for banking and extensions.

## Build it on your PC (double-click way)

1. Install Rust: https://rustup.rs (run rustup-init.exe, Enter for defaults)
2. Install Node LTS: https://nodejs.org
3. Install Visual Studio Build Tools:
   https://visualstudio.microsoft.com/visual-cpp-build-tools/
   In the installer tick **Desktop development with C++**.
4. Restart the PC.
5. Unzip this folder somewhere simple, for example `C:\Glass`
6. Double-click **BUILD.bat**. First build takes 5 to 15 minutes.
7. When it finishes, a folder opens with the installer `.exe`.
   A ready-to-run `Glass.exe` is also in `src-tauri\target\release\`.

Just want to try it without installing? Double-click **RUN_DEV.bat**
after steps 1 to 4. It runs Glass directly, slower to start.

## Install on another PC via GitHub

GitHub builds Glass for you in the cloud, so the other PC needs no
Rust, no Node, no Visual Studio Build Tools. You do this once, then
every new version is just a download.

**One-time setup (on your main PC):**

1. Make a free account at https://github.com if you do not have one.
2. Click **New repository**, name it `glass-browser`, set it to
   **Private** (fine, Actions still works), create it. Do not add a
   README, .gitignore or licence on GitHub, this project has its own.
3. Upload the project files. Easiest without Git:
   - Unzip `glass-browser.zip`, open the folder.
   - IMPORTANT: the `.github` folder must be uploaded too, it holds
     the build instructions. Windows Explorer hides folders starting
     with a dot: in Explorer go to **View**, tick **Hidden items**,
     then you will see `.github`, `.gitignore`, `.gitattributes`.
   - On your empty repo page click **uploading an existing file**,
     drag ALL contents of the folder in (including `.github`),
     wait for the upload, click **Commit changes**.
   - Alternative: install GitHub Desktop (https://desktop.github.com),
     clone the repo, copy the files into the cloned folder, commit,
     push. Better if you update Glass often.
4. Open the **Actions** tab in your repo. If GitHub asks, click
   **I understand my workflows, enable them**.
5. Click **Build Glass for Windows** on the left, then
   **Run workflow**, then the green **Run workflow** button.
6. Wait about 10 minutes (first build compiles all the Rust).
   Green tick means done. Click the finished run, scroll down to
   **Artifacts**, download **glass-windows**. That is a zip with the
   installer `Glass_<version>_x64-setup.exe` inside.

**On the other PC:**

7. Copy the installer over (USB stick, cloud, or download it from
   GitHub there) and double-click it. No build tools needed.
8. Windows SmartScreen will warn because Glass is unsigned (normal
   for homemade apps): click **More info**, then **Run anyway**.
9. The only thing Glass needs is the Microsoft WebView2 runtime.
   It is preinstalled on almost every Windows 10/11 PC, and the
   installer downloads it automatically if it is missing. Manual
   download if ever needed:
   https://developer.microsoft.com/en-us/microsoft-edge/webview2/

**Updating later:** upload the new files to the repo (or push with
GitHub Desktop), run the workflow again, download the new artifact,
run the new installer over the old one. Bookmarks, history, settings
and saved passwords on that PC survive updates.

**Nicer updates with Releases:** if you create a version tag like
`v1.0.9` (repo page, **Releases**, **Draft a new release**, type the
tag, publish), the workflow builds and attaches the installer to
that release automatically. Then other PCs just grab the installer
from the Releases page, no Actions tab needed.

**Note:** bookmarks and passwords do NOT transfer between PCs by
themselves. On the old PC use Settings to export bookmarks (and
passwords, careful, that file is readable text), copy the files
over, import them in Settings on the new PC.

## Where things live

- `src/` the UI: `index.html`, `style.css`, `main.js`. Edit colours and
  layout here, no build step needed for the UI itself.
- `src-tauri/src/lib.rs` the Rust side: tabs as child webviews, acrylic blur.
- `src-tauri/tauri.conf.json` window size, name, transparency.


## v0.3.0

- Acrylic glass blur is now OFF by default (it makes window dragging laggy on Windows 10). Turn it on in Settings if you prefer the look.
- Click the logo (top left) for Settings: acrylic, bookmarks bar, sidebar width, search engine, accent colour, clear history/bookmarks.
- Address bar autocomplete from history, bookmarks and popular sites. Tab accepts the grey completion.
- Menus now hide the page behind them so they are never covered by the website.

## v0.4.0

- New-tab search now has the same autocomplete as the address bar
  (suggestions + grey ghost completion, Tab accepts). Typing "you"
  completes to youtube.com in both places.
- Whole theme is monochrome black/white/grey, primarily black.
  A saved colour accent from v0.3 is reset to monochrome once;
  colour presets are still in Settings if you want them back.
- Favicons get a soft brand-colour tint behind them (light red for
  YouTube, orange for Reddit, green for Spotify, and so on) in tabs,
  bookmarks, the bookmarks bar, home tiles and autocomplete.

## v0.6.0

- New tabs always start with an empty search box. Text typed on one
  new tab no longer shows up on the next one, and the box clears
  after you submit a search.
- Smooth dragging restored. v0.4 gradients (window background, home,
  settings and every icon chip) and large shadows repainted over the
  acrylic window while dragging; v0.5 uses flat colours only. The
  black/white theme and brand-colour icon tints stay, in flat form.
- Enter accepts the top autocomplete suggestion like Chrome:
  type "you", press Enter, land on youtube.com. Phrases with spaces
  still search normally.

## v0.7.0

- Address bar typing fixed: page events and overlay show/hide no longer
  overwrite or steal focus from the URL bar while you type in it.
  Esc reverts to the current URL, clicking away reverts too.
- Website colour now stays: a dark page background no longer cancels
  the brand colour after load (YouTube stays red-tinted), and the
  colour is stored per tab across re-renders and in-site navigation.
- The colour wash covers the whole browser (sidebar, topbar,
  bookmarks bar, home), flat-tinted so dragging stays smooth, with
  the stronger gradient kept on the active tab. Toggle in Settings
  under "Website colour matching".

## v0.8.0

- Settings has a Data section: import bookmarks from Chrome (exported
  HTML from chrome://bookmarks, or the profile Bookmarks JSON) and
  export Glass bookmarks as HTML Chrome can import, saved to Downloads.
- Passwords: import Chrome's password CSV (Google Password Manager,
  Settings, Export passwords). They are stored encrypted with Windows
  DPAPI for your user account, never as plain text. Export back to CSV
  is possible with a plain-text warning. The key button in the top bar
  fills the saved login on the current page, only when you click it.
- Extensions (experimental): Settings lists extensions found in your
  Chrome profile; turning one on copies it into Glass and loads it in
  new tabs via WebView2. No extension toolbar/popup exists in WebView2,
  so content-script/background extensions may work and popup features
  may not. Restart Glass if a tab does not pick an extension up.

## v0.9.0

- Extension panels: puzzle-piece icon top right, next to the bookmark
  star. WebView2 has no extension toolbar, so Glass opens the
  extension's own popup / side-panel / options page (from its
  manifest) as a normal tab: chrome-extension://<id>/<path>. Use it
  for the Muse extension's control panel. Experimental: if the panel
  tab shows an error, the address bar and status line show the exact
  URL that failed, screenshot both.
- Windows extensions try to open (onboarding, options, adblocker
  pages) now open as Glass tabs too, chrome-extension:// and
  edge-extension:// included, instead of an Edge error page.
- Settings extension list shows each extension's panel pages and
  permissions, with an Open panel button for enabled ones.

## v1.0.1

- Bookmark and tab dragging rebuilt on pointer events. v1.0 used native
  HTML5 drag, which in WebView2 greyed the dragged item out and never
  delivered the drop. Now a small ghost chip follows the pointer, an
  insertion line or folder outline shows the target, hovering a folder
  opens it, Esc cancels, and releasing outside a target cancels cleanly
  without leaving anything greyed. Click and right-click are unchanged.

## v1.0.0

- Bookmark drag and drop everywhere: reorder left/right in the bookmarks
  bar, drag into folders (hover a folder while dragging to open it), drag
  out of folder dropdowns back to the bar, reorder inside dropdowns and
  the sidebar tree, drag folders too. A folder cannot be dropped into
  itself. Insertion line shows where it will land.
- Tabs position setting (Settings, logo): Left sidebar or Top tab strip.
  Top mode is a slim pill strip with the same website-colour gradient on
  the active tab and whole-browser tint, pinned tabs icon-only, drag to
  reorder, middle-click closes. Switches live.
- Tab drag reorder and middle-click close work in left mode too.

## v0.9.1

- Extension panels (Muse, adblockers) that redirect to Chrome's
  internal new-tab page (chrome-search://local-ntp/..., chrome://newtab)
  no longer land on the Edge ERR_INVALID_URL error page: that page does
  not exist in WebView2, so Glass converts the tab to its own home page,
  keeps the panel title, and explains it in the status line, including
  the exact panel URL that was tried. The note stays until you navigate
  somewhere else, so one screenshot shows the whole story.
- Same interception for extension-opened windows and for typing
  chrome://newtab or about:blank in the address bar.
- Extensions that override the new tab page are noted in Settings
  ("overrides new tab page (ignored in Glass)"); Glass home is always
  the new-tab page.

## v1.0.2

- Favicon fallback chain: host /favicon.ico, main-domain /favicon.ico,
  DuckDuckGo icons, then Google. Fixes missing/generic icons on
  subdomains like kunde.comdirect.de (Google only had a generic globe
  for it, comdirect blocks /favicon.ico, DuckDuckGo has the real one).
  The first source that loads is cached per site; a letter chip shows
  only if every source fails.
- Taskbar icon stuck on the old design? That is the Windows icon
  cache plus a pin made from an old build, not the app. Fix in order:
  1. Right-click the Glass taskbar icon, "Unpin from taskbar", close
     Glass.
  2. Double-click FIX_TASKBAR_ICON.bat (clears the icon cache and
     restarts Explorer, screen flickers briefly, no admin needed).
  3. Open Glass from the Start menu and pin that one. Do not pin an
     old Glass.exe from Downloads or the build folder.
  4. Two Glass entries in the Start menu? Uninstall the old one in
     Windows Settings > Apps, then pin again.

## v1.0.3

- Tabs stay one size. Top tabs are all exactly 200px wide (pinned
  42px) no matter which is active or how long the title is; they only
  shrink, all equally, when there are too many for the strip, and the
  strip scrolls below 44px per tab. Left tabs are fixed height with
  the close X always in the same place. Closing a tab drops the next
  tab's X under the same mouse position, so you can click X several
  times without moving the mouse. The strip also no longer scrolls
  itself on page title/loading updates.

## v1.0.4

- Settings now ends with a changelog (every version from v0.1.0 to
  v1.0.4, newest first, all shipped 24 Dec 2026) and a small credits
  line under it: Made by Goybee <3, for Brian.

## v1.0.5

- Download manager. Downloads save to your Windows Downloads folder
  with the original filename (a second copy becomes "name (1).ext",
  and so on). The download icon top right, next to the star, puzzle
  piece and key, gets a dot while downloading and when a download
  finishes unseen; the status line says "Downloaded <file> to
  Downloads". Click the icon for the panel: recent downloads newest
  first with size, time and status (downloading shows bytes so far,
  WebView2 reports no total, so no fake percent), Open file and
  Show in folder buttons, and Clear history (files stay). History
  keeps the last 50. Settings shows the exact download folder path
  with an Open folder button.

## v1.0.6

- The download badge and status message only appear when something is
  actually downloading in this session. Startup, page loads and old
  download history never trigger them; the downloads panel still opens
  any time from the download icon.
- Settings, Downloads: Change folder opens the Windows folder picker
  and sets where downloads are stored (Reset to Downloads goes back to
  the Windows Downloads folder). The choice is saved by Glass itself,
  applies to the next download in already-open tabs, and existing
  files are not moved. If the chosen folder later disappears or stops
  being writable, Glass falls back to Windows Downloads and says so in
  Settings.

## v1.0.7

- Download folder setting fixed. On PCs where Windows reports the
  Downloads known folder as an unknown path, Glass now falls back to
  the home Downloads folder instead of failing every change.
- Settings, Downloads also has a path field: paste a folder path
  (for example F:\Downloads) and click Apply path if the folder
  picker does not work.

## v1.0.8

- Session restore. Open tabs are saved continuously, so closing
  Glass, killing it, or restarting the PC and opening Glass again
  brings the same tabs back in the same order, pinned tabs included,
  on the tab you were last on. That tab loads first, the rest reload
  in the background 150 ms apart; clicking a tab that has not loaded
  yet loads it immediately. Blank new-tab pages are not restored
  (unless that is all you had open), extension panel tabs are.
  Settings, "Restore tabs on startup" (on by default) turns it off
  and clears the saved session. Closing a tab removes it from the
  session straight away, so closed tabs stay closed.

## v1.0.9

- GitHub Actions builds for installing on other PCs without Rust,
  Node or Visual Studio Build Tools. The workflow
  (.github/workflows/build-windows.yml) runs manually, on pushes to
  main, and on version tags (v*). Tag builds also publish a GitHub
  Release with the installer attached. Artifact paths use wildcards
  (installer plus glass.exe) so the artifact is never empty.
  Added .gitignore and .gitattributes (CRLF for .bat files).
  Full beginner steps in "Install on another PC via GitHub" above.

## v1.0.10

- Customizable home shortcuts. The six default tiles (YouTube,
  TradingView, FOM, GitHub, Reddit, Muse) are now yours to change:
  right-click a tile for Edit / Remove, the + tile at the end adds a
  new one (name + address, https:// is added if you leave it out,
  javascript:/data:/file: addresses are refused), drag tiles to
  reorder them, max 24. Settings has "Reset home shortcuts" to get
  the defaults back. Your tiles are saved on this PC and survive
  updates, like bookmarks and settings.
- Hotkeys work inside websites now. Ctrl+T, Ctrl+W, Ctrl+L, Ctrl+R,
  Ctrl+D, Ctrl+Tab, Ctrl+Shift+Tab and Ctrl+1 to Ctrl+9 (9 = last
  tab) work while the page has keyboard focus, including while
  typing in a page input and in extension panel tabs, exactly like
  Chrome. This uses WebView2's own accelerator-key event in Rust
  with an exact whitelist, so no script is injected into pages and
  a website cannot trigger Glass actions. Ctrl+F, Ctrl+P, F5, zoom
  and everything else still go to the website. Holding Ctrl+D does
  not toggle the bookmark on and off.
- Folder drag-and-drop onto websites fixed. Dragging a folder onto
  GitHub's upload area (or any site that accepts folder drops) was
  ignored before, only single files worked. Cause: Tauri's native
  drag-drop handler replaced WebView2's drop target and swallowed
  the drop before the page could see it, losing the folder entry.
  Glass now turns that handler off on the main window and on every
  tab, so drops reach the website as normal HTML5 drag-and-drop,
  folder contents included, like in Chrome. Glass's own bookmark,
  tab and tile dragging and downloads are unaffected. Dropping a
  file onto the Glass UI itself (sidebar, home page) does nothing,
  on purpose, so it cannot break the UI. Honest note: this is the
  documented Tauri/WebView2 behaviour, but it has not been tested
  on a real Windows PC yet; if a folder drop still does nothing on
  some site, that site's own drop handling is the next suspect.
- Updating via GitHub (your repo: github.com/Kezkzi/GLASS):
  1. Unzip the new glass-browser.zip.
  2. Upload the CONTENTS of the folder to the repo, not the folder
     itself. In Chrome: open the repo, Add file, Upload files, drag
     everything in (turn on View > Hidden items in Explorer first so
     .github, .gitignore and .gitattributes are included), then
     Commit changes. Or with GitHub Desktop: copy the contents over
     your cloned repo folder, commit, push. Either way the repo root
     must contain src, src-tauri, .github and README.md directly.
  3. On the repo page: Releases, Draft a new release, type the tag
     v1.0.10, publish. The workflow builds Glass and attaches
     Glass_1.0.10_x64-setup.exe to that release after a few minutes.
  4. Download the installer from the release and run it over the old
     Glass. Bookmarks, shortcuts, settings, session and passwords
     on that PC survive.

## v1.1.1

Small fix batch after testing v1.1.0.

- Back, forward and reload are now thick SVG arrows with round
  caps and rounder, less pointy heads, matching the other bold
  toolbar icons.
- Show in folder fixed: it opened the Documents folder instead
  of the download folder. Cause: the Explorer /select argument
  was quoted as one piece, which Explorer cannot parse for paths
  with spaces. Glass now passes /select,"path" exactly, so the
  real folder opens with the downloaded file selected.
- This release is also the first updater test: publish it on
  GitHub, then in the installed v1.1.0 open Settings and use
  Check now at the top. It should offer v1.1.1 and install it
  over v1.1.0 without a manual reinstall.

## v1.1.0

Batch 1 of the collected list (packages 1 to 3). Vault/password
manager and tab tear-out are v1.2, not in this build.

- Traffic light window controls: yellow minimize, green maximize,
  red close, symbols on hover. Bolder toolbar icons and a bold,
  full-width Settings design with prettier extension rows (icon,
  name, version, toggle, Open panel; IDs and permissions behind
  Details).
- Very quick tab animations (about 120 ms, fade/slide only, fixed
  tab sizes unchanged) and fast tab clicks always register now:
  tabs activate on pointerdown, so a re-render mid-click cannot
  eat the click. Drag reorder still works after 5 px.
- Menus no longer black out the page: Glass snapshots the page and
  shows it dimmed behind the menu. The old "Page paused" pill and
  the bottom status bar are gone; messages are a small toast at
  the bottom left for about 10 seconds, then fade out. The same
  snapshot covers the taskbar-restore repaint, so no black flash.
- Startup restore overlap fixed: only the active tab webview is
  ever visible, however many restored tabs load in the background.
- Real fullscreen: YouTube and other HTML5 fullscreen fills the
  whole screen, Glass UI hides, Esc exits back to the old window.
- History Ctrl+H and Downloads Ctrl+J open as tabs, also while a
  website has focus. History is searchable with per-entry delete.
  Downloads have pause, resume, cancel and a bold progress bar
  with percent, speed and time left when the total size is known.
- Zoom like Chrome: Ctrl+Plus, Ctrl+Minus, Ctrl+0, Ctrl+mouse
  wheel, per-site zoom remembered, default zoom in Settings,
  zoom indicator in the toolbar (click resets).
- Language: UI in English (standard) or Deutsch, toggle in
  Settings. Page translation via the translate button top right,
  to English or German, using the free MyMemory service
  (api.mymemory.translated.net, no key, no paid API). Free quota
  and quality vary, very long pages are capped, and Show original
  restores the page text without reload. If the service fails,
  the page stays unchanged and Glass says so.
- Built-in updater at the top of Settings: current version,
  Check now, and one-click install when a newer release exists
  on github.com/Kezkzi/GLASS. It downloads the release installer,
  installs over the current version and restarts; tabs, bookmarks,
  settings and the password vault stay. Glass also checks quietly
  a few seconds after startup and toasts when an update exists.
  This v1.1.0 install itself is still manual, every version after
  it can update itself.

## v1.3.0

- Error log for every major function. Open it with the Settings
  button (Error log section) or type glass://log in the address
  bar. It opens as a tab with timestamped entries by category:
  startup, session, tabs, tear-out/pop-in, downloads, updater,
  vault/passwords, extensions, fullscreen, zoom, translate,
  hotkeys, JS errors and Rust command failures. Category filter,
  text search, auto-refresh every 3 seconds while open, Copy log
  (header with Glass version, OS, device name, window and user
  agent, plus the old reattach-debug.log merged in) and Clear.
- The log persists in the Glass app data folder as error-log.txt,
  capped at 512 KiB with rotation keeping the newest half, so it
  survives restarts and updates on every device. If anything goes
  wrong on any PC, open the log there, copy it and send it.
- Privacy: redaction runs in the UI and again in Rust. Password,
  token, secret and similar values, bearer tokens, URL credentials
  and query strings are stripped, email local parts are masked,
  and vault logging records hosts and entry counts only, never
  usernames or passwords. The device name in the header identifies
  which PC the log came from.

## v1.2.6

- Pop-in duplication fixed, from Brian's reattach-debug.log.
  Every pop-in logged "reattach:main tabs=2" and no
  close_glass_window line followed: the source window held one
  tab when the move started (allow_new=false), but a second copy
  of the moved tab appeared there during the move, so removing
  the original never brought the count to zero, the empty-window
  close never triggered, and windows/tabs multiplied. The source
  now removes the moved tab plus any same-url copy that was not
  there before the move (pre-existing duplicate tabs stay), closes
  their child webviews, renders, logs the count after removal,
  and closes itself when empty. A window also ignores its own
  tab-reattach event and duplicate deliveries of the same move.

## v1.2.5

- Empty popped-out windows now disappear after pop-in. In
  v1.2.4 the tab popped back into the main window but the empty
  source window stayed open, so empty windows multiplied. The
  empty window is now destroyed from Rust through the Glass
  window registry (get_webview_window, with get_window as
  fallback), its saved session key is cleared so the tab cannot
  resurrect as an orphan, and its registry entry is removed.
  The main window is never auto-closed. If Rust cannot resolve
  the window, the UI falls back to closing it itself and the
  reattach debug log records which path ran.

## v1.2.4

- Pop-in fixed: Brian's reattach-debug.log showed Tauri window
  enumeration returning an empty list on every move
  (windows=[] bounds=[]), so pop-in never found a target window
  even though main and the popped-out window were both open.
  Glass now keeps its own registry of window labels: main is
  registered at startup, each popped-out window when it opens,
  and removed when it closes. Bounds, focus and the Move tab to
  other window menu resolve through that registry
  (get_webview_window, with get_window as fallback). Dragging a
  tab out of a popped-out window pops it back into the main
  window. The debug log now records the registry contents.

## v1.2.3

- CMD window fix: the updater check (curl.exe), folder picker
  (PowerShell), Explorer reveal and the update installer now run
  with CREATE_NO_WINDOW, so no console window flashes up and
  steals focus mid-drag. The quiet startup update check also
  waits while a drag is active. Focus loss during a tab drag no
  longer cancels or drops it immediately.
- Pop-in simplified: dragging a tab out of a popped-out window
  always reattaches it to the other Glass window (main first),
  even when the windows overlap. From the main window, dropping
  over or near another Glass window, or outside the main window
  while another exists, reattaches there; dropping inside the
  main window still tears out to a new window. Right-click, Move
  tab to other window remains the no-drag fallback.
- Diagnostics: every move writes to reattach-debug.log in the
  Glass app data folder (source, cursor, window bounds, target
  picked, emit result). If pop-in still fails, send that file.

## v1.2.2

- Reattach fix: dragging a tab from a popped-out window back onto
  the other Glass window works in any direction (up, sideways,
  down), in Top and Left tab modes. Tab drags now use pointer
  capture so the release over the other window is seen, and Rust
  checks which Glass window is actually on top under the cursor
  instead of guessing from overlapping bounds. Right-click a tab
  and choose Move tab to other window as a no-drag fallback. A
  drop that cannot reattach says why in a toast instead of doing
  nothing silently.

## v1.2.1

- Automatic autofill popup: opening a site with a login form and a
  saved password pops the account picker out by itself, no key
  button click needed. One click fills, Dismiss silences it for
  that page, filling is never silent. If a master password locks
  the vault, the popup offers Unlock and fill instead.
- Tab tear-out fixes: plain home tabs tear out into a new window
  too (menu and drag), and repeat tear-out/reattach is guarded
  against double moves, label reuse and closing-window races.

## v1.2.0

- Password manager: the key button top right opens the manager
  (list, search, add manually, edit, delete, copy username or
  password, show/hide, fill). Logging in on a site offers to save
  the login (Save / Never for this site / Dismiss), never silently.
  On return visits with a login form, Glass offers an account
  picker; filling is always one explicit click, never automatic.
  Storage is the existing DPAPI-encrypted vault; Chrome CSV
  import/export use the same vault.
- Optional master password (Settings, Passwords section): the
  vault is additionally encrypted with a key derived from the
  master password (Argon2id + AES-256-GCM) inside the DPAPI
  layer. Unlock prompt on startup, auto-lock after 5/15/30/60
  minutes or never, Lock now button. Showing, copying or
  exporting a password asks for the master password again;
  export also still requires typing EXPORT. There is no recovery
  if the master password is forgotten.
- Honest limits: Windows Hello / PIN confirmation is not
  available inside Glass (Tauri/WebView2 has no Hello prompt), so
  the master password is the confirmation. Malware running as
  you while the vault is unlocked can still read memory or record
  keys. The master password stops stolen vault files and other
  Windows users, it is not invincible.
- Tab tear-out: drag a tab far out of its strip (down from the top
  strip, or right past the sidebar) and release to pop it into a
  new Glass window; drag it onto another Glass window to reattach
  it there. The tab menu also has "Move tab to new window". Each
  window has its own tab strip and session; tabs from tear-out
  windows come back into the main window on the next start. The
  page reloads when a tab moves windows (live webview moves are
  not possible in Tauri). Works in Left and Top tab modes.
- Full German interface: Settings, menus, toasts, downloads,
  password manager and buttons all follow the language toggle.
- Updater numbers fixed: when the installed version is the same
  or newer than the newest GitHub release, Settings says up to
  date with the installed version and never shows an older
  release number as latest.
