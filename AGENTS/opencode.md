# BoronCode Repo Map (for quick small changes)

This file is a detailed working map of the codebase so small fixes can be made without re-crawling the whole repo.
It is intentionally factual and code-oriented. **No secrets/keys shall be stored here.**

![workflow and architecture](../assets/boroncode.png)

> IMPORTANT NOTE FOR AI AGENTS - do NOT read the png or svg file of the other diagram, refer to [this mermaid file](../assets/boroncode.md).

## 1) What this app is
- **BoronCode**: lightweight code editor with a Monaco-based editor UI, local file operations, a project tree, native file watching, run/terminal helpers, and an optional AI chat panel.
- Runtime modes:
  - **Desktop app**: `launcher.py` starts a `pywebview` window and loads the Flask app as the window URL. It also exposes a Python JS API (`DesktopFileApi`) for native dialogs / authorized local file IO / window close (`close()` -> `webview.windows[0].destroy()`).
  - **Browser/dev mode**: `python app/app.py` runs Flask on port `5000` (`debug=False` in code).

## 2) Top-level files / responsibilities
- `launcher.py` - desktop entrypoint (pywebview). Adds `--boron-run-python <script>` execution shim used by frozen builds.
- `app/app.py` - Flask backend: routes, path safety, run/terminal logic, AI provider calls, workspace watcher wiring/SSE.
- `app/file_watcher.py` - native filesystem watcher (`watchdog`) with debounce/coalescing; emits batch events to SSE subscribers.
- `app/config.py` - generates/loads/validates user-editable sidecar `config.json` beside the standalone app or source checkout; migrates known legacy settings once.
- `app/__init__.py` - package marker (empty).
- `templates/index.html` - main UI shell (menus, sidebar tree, editor container, AI popup, dialogs). Includes `apiform.html`.
- `templates/apiform.html` - AI Hub modal fragment (external API + local model/gateway config).
- `static/js/main.js` - main frontend logic/state (editor, tabs/docs, file ops, tree, drag/drop, watcher client, AI UI, menus, shortcuts).
- `static/js/fallback-editor.js` - offline fallback editor (CodeJar + Prism) used only when Monaco CDN loading fails.
- `static/css/style.css` - styles/theme variables (`theme-dark` default, `theme-light`, `theme-amoled`), layout, tree, dialogs, AI popup.
- `static/vendor/` - vendored fallback editor assets and TinyCC fallback compiler (see section 9).
- `static/icons/` - tree file/folder SVG icons.
- `assets/` - README screenshots/images (not runtime).
- `readme.md`, `FAQs.md`, `workflowandcontext.md` - docs.
- `requirements.txt` - Python deps: `Flask>=3.0.0`, `pywebview>=6.0.0`, `pyinstaller>=5.0.0`, `watchdog>=4.0.0`, `Send2Trash>=1.8.2`.
- `reg-tests/test-pyins.py` - regression test for Python interpreter discovery + `/run-file` terminal launch behavior.
- `reg-tests/test-tcc.py` - regression test for C compiler selection (system preferred, TinyCC fallback) + C run routes.
- `.gitignore` - ignores env/venv/dist/build/caches/logs/editor folders etc.

## 3) Runtime / architecture

### Desktop (pywebview) flow
1. `launcher.py` imports `app` and `move_to_system_trash` from `app.app`.
2. Creates `webview.create_window(..., url=app, js_api=DesktopFileApi())`.
3. Registers `window.events.closing` to stop `workspace_watcher` (best effort).
4. `webview.start()` runs the UI.
5. Closing via the native X button, `Alt+F4`, or File > Exit destroys the pywebview window (`DesktopFileApi.close()` -> `webview.windows[0].destroy()`), firing `events.closing` and ending the process.

### Browser/dev flow
- `python app/app.py` starts Flask server (`app.run(port=5000, debug=False)`).
- UI uses fetch endpoints; desktop-only features are guarded by `window.pywebview?.api` checks.

### Frozen/build notes
- `RESOURCE_ROOT`:
  - frozen: `sys._MEIPASS`
  - source: repo root (parent of `app/`)
- `WORKSPACE_ROOT` (backend): frozen executable dir, else repo root.
- `launcher.py` special mode: `python launcher.py --boron-run-python <script>` executes script via `runpy.run_path(..., run_name='__main__')` (used when no system Python found for frozen run).

### Settings / `config.json` (sidecar, cross-platform)
- `app/config.py`: `CONFIG_DIR`/`CONFIG_PATH` are computed by `default_config_dir()`, generated or migrated on first run (`load_config`), merged/validated on writes (`save_config`), and exposed over `GET/POST /config` + `POST /config/reload` in `app/app.py`. `WORKSPACE_ROOT` comes from `workspaceRoot` in config (empty = `DEFAULT_WORKSPACE_ROOT`) and the watcher restarts on root change.
- Sidecar location (Python path resolution):

| OS / launch type | Config location | Path resolution |
| :-- | :-- | :-- |
| Windows standalone | Beside the resolved executable (`sys.executable`) | `os.path.realpath(os.path.abspath(sys.executable))`, then parent directory |
| Windows source | Repo root, beside `launcher.py` | Resolve `app/config.py` to `../launcher.py`, then parent directory |
| Linux AppImage | Beside the AppImage file | `APPIMAGE` environment path, resolved with `realpath` |
| Other Linux standalone | Beside the resolved executable | `sys.executable` resolved with `realpath` |
| Linux source | Repo root, beside `launcher.py` | Resolve `app/config.py` to `../launcher.py`, then parent directory |
| macOS `.app` | Beside the `.app` bundle, never inside its signed `Contents` tree | Walk executable path for `Contents/MacOS`, then take the bundle's parent directory |
| macOS standalone/source | Beside the resolved executable / beside `launcher.py` | `sys.executable` for frozen builds; source tree path otherwise |

- The sidecar directory must be writable, including when a `config.json` already exists, because saves use an atomic replacement. Startup fails with a platform dialog when it is not writable; Linux tries `zenity`, `kdialog`, then Tkinter, and falls back to stderr if no dialog is available. Do not silently fall back to a per-user path. A mounted read-only DMG or protected install directory therefore needs to be copied/moved to a writable location before launch.
- If no sidecar exists, known legacy per-user config paths are checked once: `%APPDATA%\BoronCode\config.json` on Windows, `$XDG_CONFIG_HOME/BoronCode/config.json` (default `~/.config/BoronCode/config.json`) on Linux, and `~/Library/Application Support/BoronCode/config.json` on macOS. A valid legacy file is normalized and copied to the sidecar; otherwise defaults are written. An existing sidecar always wins and legacy files are left untouched.
- Keys: `theme` (`theme-light|theme-dark|theme-amoled`), `syntaxColors` (token -> `#RRGGBB`), `fontSettings` (`fontSize` 8..72, `bold`, `italic`), `sidebarWidth` (160..800), `workspaceRoot` (absolute folder path or `""`).
- UI: header **Settings → Edit Config (GUI)** opens `#config-editor-panel` (text/JSON form in `templates/index.html`), wired in `static/js/main.js` (`populateConfigForm`, `saveConfigForm`, `reloadConfigForm`). Theme/syntax/font/sidebar controls also write back via `persistConfig`; `window.__BORON_CONFIG__` and `window.__BORON_CONFIG_PATH__` are injected on page render.

## 4) Backend (`app/app.py`)

### Globals / setup
- `app = Flask(__name__, template_folder=..., static_folder=...)`
- `workspace_watcher = WorkspaceFileWatcher()`
- `atexit.register(workspace_watcher.stop)`

### Path/security helpers
- `is_git_restricted(path_str)`: returns true if normalized path segments contain `.git` (case-insensitive). Used by most file APIs.
- `resolve_workspace_path(path_str)`:
  - strips NUL/CR/LF, resolves absolute or workspace-relative path.
  - returns `''` if path escapes `WORKSPACE_ROOT` (must equal root or be under `WORKSPACE_ROOT + os.sep`).
- `is_safe_relative_path(path_str)`: strict check for runnable paths (no NUL, no shell metacharacters, no `..` segments).
- `resolve_runnable_path(path_str)`: requires safe relative path; resolves abs/relative; rejects `.git`/missing/non-file.
- `sanitize_str(val)`: HTML-escapes and trims (used by AI endpoints).
- `normalize_gateway_url(gateway_url)`: strips CR/LF/NUL, adds `http://` when scheme missing, trims trailing slash; strips trailing `/chat/completions` or `/api/generate` for base normalization; preserves `/v1` base.
- `build_openai_compatible_url(gateway_url)`: returns full chat completions URL (`.../v1/chat/completions`).
- `move_to_system_trash(path)`:
  - Windows: `SHFileOperationW` (FO_DELETE, flags `FOF_ALLOWUNDO|FOF_NOCONFIRMATION|FOF_SILENT|FOF_NOERRORUI`), raises on failure/cancel.
  - non-Windows: `send2trash(path)`.

### Workspace/watch helpers
- `resolve_watch_root(raw_path)`:
  - empty/None => `WORKSPACE_ROOT` if directory.
  - rejects git-restricted/invalid values.
  - absolute path allowed only if it exists as a directory (desktop-opened folder case).
  - relative path resolved via `resolve_workspace_path` and must be directory.
  - returns `''` on invalid.

### File/content REST routes (JSON)
General response shape: `{ "status": "success"|"error"|"warning"|..., ... }` (varies by endpoint). Errors usually include HTTP 4xx/5xx.

- `GET /` -> renders `index.html`.
- `GET /apiform`, `GET /apiform.html` -> renders `apiform.html`.
- `GET /workspace-root` -> `{status:'success', root: WORKSPACE_ROOT}`.
- `POST /save-file` body `{path, content, old_path?}`
  - validates string path/content; blocks `.git`; resolves inside workspace.
  - normalizes NBSP (`\xa0`/`\u00a0`) to spaces before write.
  - creates parent dirs; writes UTF-8.
  - if `old_path` provided and resolves to different existing file, attempts remove; on failure returns success with `warning`.
  - returns saved `path`.
- `POST /delete-file` body `{path}`
  - blocks `.git`, resolves inside workspace, requires existing file, removes file.
- `POST /delete-path` body `{path}`
  - blocks `.git`, resolves inside workspace, refuses workspace root itself, requires existing path (`lexists`), moves to OS trash.
- `POST /create-folder` body accepts `name|folderName|title` and `targetDir|targetPath|path`
  - validates name (non-empty, not `.`/`..`, no slashes, not `.git`).
  - target defaults to `WORKSPACE_ROOT`; relative target resolved inside workspace; absolute target accepted after checks.
  - rejects restricted target; creates base dir if missing; ensures final path inside workspace; rejects existing.
  - creates folder (`exist_ok=False`).
- `POST /move-path` body accepts `source|sourcePath|oldPath`, `destination|destinationPath|targetPath`
  - validates non-empty; blocks `.git`; resolves both inside workspace.
  - requires source exists; no-op success if same.
  - rejects moving folder into itself.
  - rejects destination exists (409).
  - creates destination parent dirs if needed; `shutil.move`.
- `POST /read-file` body `{path}`
  - blocks `.git`; resolves inside workspace; must exist; reads UTF-8; returns `{status, content, path}`.
- `GET /list-workspace`
  - lists one level of `WORKSPACE_ROOT` (skips names starting `.git`), sorted entries `{name, isDir}`.

### Watcher routes / SSE
- `POST /watch-workspace` body `{path|root}`
  - resolves root via `resolve_watch_root`; 400 if invalid.
  - starts/switches watcher (`workspace_watcher.start(root)`); returns status (`status, watching, available, root`).
- `POST /unwatch-workspace`
  - stops watcher; returns `{status:'success', watching:false, available, root:null}`.
- `GET /watch-status`
  - returns `{status:'success', ...watcher.status()}`.
- `GET /workspace-events` (SSE, `mimetype=text/event-stream`)
  - if not watching, auto-starts watching `WORKSPACE_ROOT` (default until client repoints).
  - subscribes a queue from watcher.
  - immediately emits `connected` event: `{type:'connected', events:[], root, watching, available}`.
  - emits each queued batch payload as `data: <json>\n\n`.
  - on queue timeout (15s) emits keep-alive comment `: keep-alive\n\n`.
  - unsubscribes on generator `finally`.
  - headers: `Cache-Control: no-cache`, `X-Accel-Buffering: no` (no explicit `Connection` header; wsgiref/pywebview can reject hop-by-hop).

### Run / terminal helpers & routes
- `iter_search_roots()`: Windows fixed-drive enumeration via ctypes (`GetLogicalDrives`/`GetDriveTypeW`, drive types 2/3), fallback to `%SystemDrive%`/`C:\`; non-Windows yields `/`.
- `find_interpreter(commands, patterns)`: checks PATH (`shutil.which`) for commands (skips WindowsApps shims containing `windowsapps`), then glob-searches patterns under roots.
- Python: commands `('python','python3','py')`, patterns in `PYTHON_PATHS`.
- Other interpreters (`OTHER_INTERPRETERS`): `js -> node/nodejs`, `sh -> bash`.
- C compiler discovery:
  - `executable_from_env(name)`: resolves `CC`/`C_COMPILER` (path or command).
  - `find_c_compiler()`: env first, then PATH/common patterns (`gcc,cc,clang,cl,tcc`).
  - `find_bundled_tcc()`: `static/vendor/TinyCC/tcc.exe` if exists.
  - `c_compile_command(compiler, source, output)`: MSVC-style (`/nologo`, `/Fe:`) for `cl`/`clang-cl`, else GCC-style `-o`.
  - `c_compiler_display_name()`: maps `tcc` names to `TinyCC`.
- `run_c_file(source)` (capture mode helper): compiles to temp output and runs with timeout 15s; returns stdout/stderr; falls back to bundled TinyCC with warning when no system compiler found.
- `resolve_terminal_cwd(active_path, folder_path)`: prefers existing folder (`folderPath`, then `activePath`/its parent), sanitizes CR/LF/NUL, rejects `.git`, falls back to temp dir.
- `native_terminal_command(cwd, run_command=None)`: Windows `wt.exe` (`cmd /k` when running command), macOS Terminal via `osascript`/`open`, Linux/other `x-terminal-emulator`.
- `windows_cmd_terminal_command(...)`: fallback when `wt.exe` missing (`cmd /c start ... /D cwd cmd /k ...`).
- `popen_terminal(cwd, run_command=None)`: tries native command; on Windows `wt.exe` FileNotFound falls back to cmd; returns `(command, error)`.
- `POST /run-file` body `{path, activePath?, folderPath?}`
  - resolves runnable path (safe + existing + not `.git`), 400 if invalid.
  - `.py`: uses discovered Python; if none and frozen uses `[sys.executable, --boron-run-python, script]` with warning; if none and source uses current `sys.executable` with warning; else missing-interpreter error.
  - `.c`: delegates to `run_c_file_in_terminal(data)` (terminal path; same behavior for Run button and C route).
  - other supported ext from `OTHER_INTERPRETERS`: launches interpreter in terminal.
  - unsupported ext => 400.
  - launches via `popen_terminal` in resolved terminal cwd; returns success message/terminal (+warning).
- `POST /launch-native-terminal` body `{activePath, folderPath}`: opens plain terminal in resolved cwd; returns message/path/usedTemp.
- `POST /run-c-in-terminal` (and `run_c_file_in_terminal`) body `{path|activePath, folderPath?, activePath?}`
  - validates `.c` runnable path.
  - prefers system compiler; falls back to bundled TinyCC (warning) if none.
  - TinyCC selected: runs `[tcc, -run, source]` in terminal.
  - system compiler selected: compiles to output exe in cwd (`<stem>.exe` on Windows), timeout 60s; on failure returns error; on success launches compiled output in terminal.
  - response includes `command`, `compiler`, `usedBundledTcc`, `terminal`, `path`; may include `compilerStderr` and `warning`.

### AI helpers & routes
- `call_external_ai_api(provider, api_key, prompt, code_context='', gateway_url='', model_name='')`
  - builds prompt with optional code context block.
  - provider normalized/sanitized; `custom/gateway` treated as custom.
  - `custom/gateway`: requires gateway URL, posts OpenAI-compatible chat completions (`model` default `gpt-3.5-turbo`, user message only), optional bearer auth.
  - presets: OpenAI/ChatGPT, Grok (x.ai), DeepSeek, Mistral, OpenRouter, Perplexity.
  - Gemini/Google: `v1beta/models/{model}:generateContent?key=...`, tries requested model then fallbacks (`gemini-2.5-flash`, `gemini-2.0-flash`, `gemini-1.5-flash`), retries on 404/503.
  - Claude/Anthropic: `api.anthropic.com/v1/messages` (`claude-3-haiku-20240307`).
  - Cohere: `api.cohere.com/v2/chat`.
  - timeout 30s.
- `call_local_ai_model(model_path, prompt, code_context='', gateway_url='')`
  - tries gateway URL first (if provided).
  - candidate local bases include `LOCAL_MODEL_GATEWAYS` (`localhost:11434,1234,8080,8081,8000,3000`) when model path exists or no path.
  - probes `/api/generate`, `/v1/chat/completions`, `/chat/completions`.
  - parses Ollama-style `response` or OpenAI-style `choices[0].message.content`.
  - if no server reachable but local file exists, returns informational message; else returns connection/location error message.
- `POST /api/verify-external-api` body `{provider, apiKey, gatewayUrl/gateway_url, modelName/model_name}`
  - validates provider/api key/gateway requirements (custom/gateway needs gateway URL and may omit API key).
  - performs test prompt; returns success/failure.
- `POST /api/verify-local-model` body `{modelPath}`
  - http(s) path treated as gateway URL and accepted.
  - local file path: returns warning if extension not in `LOCAL_MODEL_EXTENSIONS` (`.gguf,.bin,.safetensors,.onnx,.pth,.pt`), else success.
- `POST /api/search-local-models` body `{files, folders}`
  - scans provided names and walks provided folders for matching model extensions; de-dupes preserving order.
  - note: uses user-supplied folder paths as given (no workspace-root confinement in this endpoint).
- `POST /api/ai-chat` body `{prompt, provider, apiKey, modelPath, codeContext, gatewayUrl/gateway_url, modelName/model_name}`
  - prompt required.
  - uses external API when custom/gateway or `apiKey` present and provider does not contain `local`; otherwise uses local model flow.
  - maps `urllib.error.HTTPError` to JSON error with parsed message.

### Error handlers
- 404/405/500 return JSON `{status:'error', message:...}` (500 includes exception string).

## 5) Native watcher (`app/file_watcher.py`)

### Purpose
- Watches a workspace directory recursively (when `watchdog` is available) and publishes debounced/coalesced event batches to subscriber queues (used by SSE `/workspace-events`).

### Key constants/helpers
- `IGNORED_DIR_NAMES`: `.git`, `node_modules`, `dist`, `build`, `__pycache__`, `.venv`, `venv`, `.mypy_cache`, `.pytest_cache`, `.tox`, `.eggs`, `target`, `.next`, `.cache`.
- `DEFAULT_DEBOUNCE_SECONDS = 0.075`.
- `normalize_path()`: normalizes slashes and trims trailing slash (except root).
- `_path_key()`: case-insensitive key on Windows.
- `is_ignored_path(path, root)`: ignores paths under ignored dir names; also ignores paths outside root when root is given.

### Event model
- Watchdog handler `_WatchdogEventHandler` forwards non-`modified` events to `WorkspaceFileWatcher.handle_event(...)` with generation guard.
- `handle_event()` normalizes types (`file_*/dir_*` prefixes removed), maps `moved/move` to `renamed`, keeps only `created/deleted/renamed`.
- For root-scoped events, computes relative paths; drops ignored/out-of-root paths. Renames that cross ignore/outside boundaries are converted to delete/create as appropriate.
- Coalescing (`_coalesce_locked`): merges redundant events in pending map keyed by path key.
  - created + deleted (same path) cancels out.
  - delete after created removes create.
  - rename chains coalesce; rename can become created/deleted in some cases.
- Flush emits payload: `{type:'batch', events:[...], root, timestamp}`.
  - each event includes `type, path, absolutePath, name, isDir` and `oldPath/oldAbsolutePath` for renames.
  - for created directories, `_expand_created_directory()` walks the created dir and synthesizes child `created` events for already-present descendants (so late UI/tree sees contents).

### Public API used by backend
- `available` property (Observer import succeeded).
- `start(root)`: starts observer for root (recursive). Replaces previous root/observer; no-op success if already watching same root. If watchdog unavailable or root not dir, returns status with `watching:false`.
- `stop()` / `close()`: stops observer, clears pending/timer/root.
- `subscribe()` / `unsubscribe(queue)`.
- `status()`: `{watching, available, root}`.

## 6) Desktop bridge (`launcher.py` -> `window.pywebview.api`)

`DesktopFileApi` exposes user-authorized file operations for desktop mode (used by frontend when available).

### Auth model/state
- Tracks `_authorized_files` and `_authorized_roots` (normalized paths).
- `_authorize(path)` adds file to allowed set.
- `_is_authorized(path)` checks file allowlist.
- `_is_under_authorized_root(path)` checks path is inside any authorized root.
- `authorize_path(path)`: validates absolute existing file, not inside `.git`, and under an opened root; authorizes and returns normalized path.

### Methods (JS-visible)
- `close()`: destroys `webview.windows[0]` to fully exit the desktop app (same as the native X button; triggers `window.events.closing`).
- `open_file_dialog()`: native open dialog; reads selected UTF-8 file and returns `{path,name,content}` after authorizing.
- `open_folder_dialog()`: native folder dialog; returns `_folder_tree(...)` payload.
- `_folder_tree(root, authorize_root=True)`: optionally authorizes root; walks tree (skips `.git` dirs), builds nested dict; files are represented as `{ "__desktop_path__": <authorized abs path> }`; returns `{name, path, root-like tree in 'tree'}`.
- `create_folder(parent, name)`: validates name, parent under authorized root, creates dir, authorizes it, returns `_folder_tree` for new folder with `status:'success'`.
- `create_file(parent, name)`: validates name/parent under authorized root, creates empty UTF-8 file (`x` mode), authorizes and returns `{status,path}`.
- `save_file_dialog(suggested_name)`: native save dialog; authorizes selected destination path and returns it.
- `write_file(path, content)`: requires previously authorized path and string content; writes UTF-8 (creates parent dirs if inside authorized root); returns status.
- `delete_file(path)`: requires authorized path; `os.remove`; de-authorizes path.
- `delete_path(path)`: validates path, blocks `.git`, refuses deleting a root itself and requires path under authorized root, moves to OS trash via `app.move_to_system_trash`, returns status.
- `read_file(path)`: requires authorized path; reads UTF-8 and returns content.
- `move_path(source, destination)`: validates source/destination, requires both authorized/under root, prevents moving folder into itself, rejects existing destination, `shutil.move`, rewrites authorized file entries for moved paths, ensures destination file is authorized.

## 7) Frontend (`templates/index.html`, `static/js/main.js`, `static/js/fallback-editor.js`)

### Main UI structure (`index.html`)
- Header menus: File/Edit/View/Theme/Settings/Help.
- Header actions: AI Hub button, Run button, Save button.
- Sidebar: explorer (logo toggles expand, "Explorer" toggles collapse), New File/New Folder buttons, tree view.
- Main workspace: tab bar (`#fileTabs`) + Monaco container (`#monacoContainer`).
- Hidden inputs: `#filePicker`, `#folderPicker`, `#folderPickerLocal`.
- Overlays/dialogs: AI hub overlay includes `apiform.html`; floating AI popup; tab close unsaved dialog; explorer context menu.
- Monaco loader bootstrap (inline script): tries CDN loader URLs in order (`jsdelivr`, `unpkg`, `cdnjs` for Monaco `0.45.0`), dispatches `monaco-loader-ready` / `monaco-loader-failed`, sets `window.__monacoVsPath`.

### Frontend state model (`main.js`)
- `activeFile` document object: `{id, path, handle, handleParent, name, ext, dirty, deleted, content, viewState, revision}`.
- `openDocuments` array of document objects (tabs).
- Editor state: `monacoEditor`, `isMonacoReady`, `fallbackEditor`, `isFallbackReady`, `fallbackStarted`, `editorTextCache`, `isApplyingEditorContent`.
- Project/tree state: `currentRootDir`, `currentRootPath`, `currentTreeProvider` (`none|desktop|handle|server|readonly`), `currentTreeData`, `currentTreeRootName`, `treeRootContainerEl`, `selectedFolderRel`, `selectedTreeRel`, `treePathIndex` (pathCompareKey -> entry), `currentRootHandle`.
- Watcher client state: `activeFileDeleted`, `serverWatchRoot`, `workspaceEventSource`, `pendingFsEvents`, `fsFlushTimer`.
- Drag/drop state: `dragEntry`, `dropTarget`, `dropIndicatorEl`, `autoExpandTimer`.
- AI state: `isAiConfigured`, `activeAiProvider`, `activeAiKey`, `activeModelPath`.

### Editor boot/fallback behavior
- `initMonaco()` listens for loader ready/failed events; starts Monaco if loader already ready.
- `startMonaco()` tries configured VS paths; on AMD load/init failure falls back to next path, then activates fallback editor.
- `activateFallbackEditor()` dynamically imports `static/js/fallback-editor.js` and passes local vendor asset URLs from `window.__fallbackAssetUrls`.
- Fallback editor uses CodeJar + Prism local bundle and `monaco-prism-map.json`; if highlighting setup fails, degrades to plain `contenteditable` text mode.
- Theme/syntax controls apply to Monaco theme (`applyMonacoSyntaxTheme`) using CSS vars; fallback editor has fixed colors (only font size/weight/style applied).

### Document/tab workflow
- Supports multiple open docs/tabs (`openDocuments`), dirty indicator, close prompt with Save/Discard/Cancel.
- `openFileDocument()` de-dupes by normalized path or file handle.
- Autosave: 1s debounce after edits for docs with `path` or `handle` (`triggerAutoSave`); flush pending autosave before switching docs.
- `saveCurrentFile()` prefers pywebview `write_file`, then File System Access handle, then backend `/save-file`.
- `triggerSaveAsFile()` uses native save picker when available, else browser save handle, else prompt + backend `/save-file` (+ optional download fallback on backend failure). Handles old-file cleanup/rename semantics best-effort.
- `triggerSaveCopyAsFile()` downloads/prompts or uses desktop save dialog; does not switch active doc.

### File/folder open and tree rendering
- Open file: desktop dialog -> pywebview API; browser -> `showOpenFilePicker` or `<input type=file>`.
- Open folder: desktop dialog -> returns tree payload (`desktop` provider). Browser handle picker -> builds handle tree recursively (`handle` provider). webkitdirectory input fallback builds readonly tree from `File` objects (`readonly` provider).
- Tree nodes:
  - Directory nodes store `children`, optional `handle/parentHandle` or desktop path metadata.
  - File nodes store `fileObj` or `fileHandle` or `desktopPath`.
- Tree features: selection state, expand/collapse, file icons by extension, inline rename (F2/context menu), delete (context menu/Delete key) moves to OS trash via backend/desktop API when possible.
- New file/folder:
  - In open project: creates real file/folder in selected folder (desktop API / handle API / backend API depending on provider).
  - No project: standalone create flows (save picker / create folder picker) with provider-specific behavior.
- Drag/drop move:
  - Visual drop indicator/into-folder/root targets.
  - Performs move via desktop `move_path`, handle `move()`, or backend `/move-path` depending on provider.
  - Updates tree index/order and retargets open document paths.

### Watcher client workflow (real-time sync)
- `connectWorkspaceEvents()` opens `EventSource('/workspace-events')`.
- On `message`: stores `data.root` in `serverWatchRoot`; queues `data.events`.
- Events are batched client-side (`queueWorkspaceFsEvents`, 75ms) then applied by `applyWorkspaceFsEvents()`.
- Applies only structural tree changes (`created`, `deleted`, `renamed`); ignores modified.
- `pairDeleteCreateForActiveFile()` synthesizes rename when delete+create pair affects active file/ancestor (platform-specific rename reporting case).
- Tree update helpers (`insertCreatedTreeNode`, `removeDeletedTreeNode`, `applyRenamedTreeNode`) surgically mutate DOM/tree index to preserve expansion state.
- External delete of active file marks doc deleted/dirty and keeps unsaved buffer; external recreate clears deleted marker.
- `watchWorkspaceAt(absPath)` POSTs `/watch-workspace` then connects SSE.
- `stopWatchingWorkspace()` disconnects SSE and POSTs `/unwatch-workspace` (keepalive).
- `freshWindow()` (`Ctrl+Q`) calls `stopWatchingWorkspace()` then `connectWorkspaceEvents()` to restore the default server watcher, matching startup state.
- Open-folder logic:
  - desktop-opened absolute path: watch that path.
  - handle/webkitdirectory modes without absolute path: only keep server default watch if opened folder name matches server watch root basename; otherwise stop watching to avoid wrong-root event application.

### Backend calls used by frontend
- File/project: `/workspace-root` (not heavily used in current UI), `/read-file`, `/save-file`, `/delete-file`, `/delete-path`, `/create-folder`, `/move-path`.
- Run/terminal: `/run-file`, `/run-c-in-terminal`, `/launch-native-terminal`.
- Watcher: `/watch-workspace`, `/unwatch-workspace`, `/workspace-events` (SSE).
- AI: `/api/verify-external-api`, `/api/verify-local-model`, `/api/search-local-models`, `/api/ai-chat`.

### Menus / shortcuts / UI actions
- Menu actions routed via `data-action` and `routeUIAction()`.
- Context menu (tree): Rename/Delete.
- Keyboard shortcuts include:
  - `Ctrl+N` new file (project open), `Ctrl+Shift+N` new folder (project open)
  - `Ctrl+O` open file, `Ctrl+K, Ctrl+O` open folder
  - `Ctrl+S` save, `Ctrl+Shift+S` save as, `Alt+Shift+S` save copy as
  - `Ctrl+Z/Y/X/C/V`, `Ctrl+P`
  - Capture-phase global handlers (also mirrored in the File menu): `Ctrl+Q` -> `Close Window` (`freshWindow()`: close all tabs with unsaved prompts, empty editor/explorer back to initial state, reset watcher); `Alt+F4` -> `Exit` (`routeUIAction('exit-app')` -> `DesktopFileApi.close()` -> `webview.windows[0].destroy()`, with `window.close()` fallback in browser mode)
  - `Ctrl+\`` launches native terminal
  - `Ctrl+Shift+V` markdown preview (opens new window with escaped text content)
  - F2 rename / Delete delete selected explorer item (when explorer focused)
- Help menu opens GitHub URLs for setup/license/FAQs.

### AI UI workflow
- AI Hub modal toggles between External API and Local Model sections.
- External connect posts to `/api/verify-external-api`; on success stores active provider/key/gateway and opens floating AI popup.
- Local model load posts to `/api/verify-local-model`; success opens popup.
- "Enlighten Me" scans selected local folder names via browser file input and posts to `/api/search-local-models`.
- Floating popup sends prompts to `/api/ai-chat` with current editor content as `codeContext` plus configured provider/gateway/model/key.

## 8) Styles / UI notes (`static/css/style.css`)
- Theme classes on `body`: `theme-dark` (default in HTML), `theme-light`, `theme-amoled`.
- CSS variables define surfaces/text/accent and syntax colors (`--syntax-color-*`) used by Monaco theme sync.
- Major UI areas: header/menus, sidebar/tree, editor tabs, Monaco container, dialogs/context menu, AI overlay/popup, toasts/status styles.
- Tree styles include drag indicator/selection/folder-file states.

## 9) Vendored assets (`static/vendor/`)
- `vendor/README.md` documents fallback editor and TinyCC licensing/source provenance.
- `codejar/` - CodeJar 4.3.0 (`codejar.js`, license).
- `prism/` - Prism bundle + `monaco-prism-map.json` (maps Monaco language IDs to Prism grammar where available).
- `TinyCC/` - standalone TinyCC 0.9.27 Windows x64 fallback compiler (`tcc.exe`) used only when no system C compiler is found; run as separate process (not embedded into Python). Includes license/readme/source archive in folder.

## 10) Tests (`reg-tests/`)
- `test-pyins.py`
  - validates `find_python_interpreter()` / fallback behavior.
  - executes a real `.py` script with discovered interpreter.
  - patches `popen_terminal` to verify `/run-file` launches terminal command (not capture/timeout path) and command targets script.
  - simulates frozen fallback (`--boron-run-python`) behavior.
- `test-tcc.py`
  - checks system compiler discovery and bundled TinyCC availability.
  - runs real TinyCC `-run` smoke test.
  - tests `run_c_file()` capture-mode compile/run path.
  - patches compiler discovery/subprocess to verify system-compiler compile-then-run path and TinyCC fallback path for `/run-c-in-terminal` and `/run-file` routing.

## 11) Practical "where to change" map
- Add/change a backend API: `app/app.py` route + any frontend caller in `static/js/main.js` (and desktop bridge in `launcher.py` if desktop mode needs parity).
- File tree behavior / drag-drop / watcher reaction: `static/js/main.js` tree + watcher sections.
- Native watch semantics/coalescing: `app/file_watcher.py` (and SSE wiring in `app/app.py`).
- Desktop-only file dialog/path authorization behavior: `launcher.py` `DesktopFileApi`.
- Run/terminal behavior: `app/app.py` (`/run-file`, `/run-c-in-terminal`, interpreter/compiler discovery) + frontend run actions.
- AI provider/model handling: backend AI helpers/routes in `app/app.py`; UI/config in `templates/apiform.html` and AI section of `static/js/main.js`.
- Styling/theme/syntax colors: `static/css/style.css`, theme variables in `:root`/theme classes, Monaco theme sync in `main.js`.
- Config path/defaults/validation or Settings GUI form: `app/config.py`, `/config` routes in `app/app.py`, `#config-editor-panel` in `templates/index.html`, config form helpers in `static/js/main.js`.

## 12) Known implementation details / caveats (useful for small fixes)
- Backend has two C execution helpers: `run_c_file()` (capture, timeout) and `run_c_file_in_terminal()` (interactive terminal). Current routes use terminal path.
- `/run-file` for `.py` may return before process completion because scripts are launched in a terminal; endpoint success means launch started.
- `.git` is blocked by path checks in most backend and desktop bridge operations.
- Desktop bridge authorizes explicit files/roots; unauthorized paths are rejected by read/write/delete/move desktop methods.
- Watcher ignores common build/cache dirs and `.git` (see `IGNORED_DIR_NAMES`).
- Browser handle/webkitdirectory folder modes may not have absolute paths; watcher sync is limited/guarded in those cases.
- `static/vendor/TinyCC` and Prism bundle are vendored binaries/assets; avoid editing except intentional upgrades.
- There are a couple of harmless text issues in source (e.g. duplicate `*.exe` in `.gitignore`, minor SVG xmlns typo in `index.html`)—verify before changing behavior.
