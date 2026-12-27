# Boron Code: Workflow and Technical Context

This document is to be treated as the working source of truth for the Boron Code project (along with documentation in AGENTS/ which has a more detailed raw functions and their uses/explainations). This file describes the runtime architecture, operational flow, and engineering assumptions behind the app rather than a marketing overview.

Basically, [readme.md](readme.md) is for plug-and-play usage, [workflowandcontext.md](workflowandcontext.md) is to (hopefully) understand the why and how of this repo, and the files in [AGENTS](AGENTS/) are pure logic and functions which explainations along with detailed notes on the workflow, pipeline, data handling; mainly serving as a hub of quick info for AI Coding tools.

![workflow and context](assets/boroncode.png)

## Screenshots - Homepage, while in use, and AI Integration

### Homepage - Default

![landing](assets/dark-mode-default.png)

### Homepage - Light Mode

![landing-alt](assets/light-mode.png)

### While Working - Editing Code

![while-in-use](assets/while-working.png)


### AI Integration - Native Support for API as well as Local Models

![ai](assets/ai-hub-api-local.png)

### AI - Multi-Provider Support

![multi](assets/multiple-selections.png)

---

## 1. Project purpose

- Boron Code is a local development workspace that brings together a project file tree, code editing, script execution, an operating-system terminal, and optional AI assistance. It is intended to keep common editing and run tasks in one small application, without acting as a remote service or an unrestricted file manager.

- The browser-based interface is backed by Flask and can run either in a normal browser or inside a pywebview desktop window. Monaco provides the full editor when its CDN assets are available; bundled CodeJar and Prism provide an offline syntax-highlighted fallback. The backend handles filesystem access, process launching, and provider requests, applying path and input checks before those operations.

---

## 2. Runtime structure

The major components are separated by responsibility: Flask handles trusted filesystem and process operations, the frontend handles interaction and presentation, and the optional desktop wrapper adds native dialogs and a desktop window. These boundaries are useful when tracing a feature end to end.

The Flask application in `app/app.py` serves the pages and implements the file, workspace, execution, terminal, and AI endpoints. The UI starts in `templates/index.html`, which loads `static/js/main.js` and `static/css/style.css`; the AI Hub form lives in `templates/apiform.html`. Most browser behavior is coordinated by `static/js/main.js`, including editor state, file-tree rendering, pickers, menus, shortcuts, themes, saves, execution buttons, and AI interactions.

The editor fallback is isolated in `static/js/fallback-editor.js`. It tries bundled CodeJar and Prism resources under `static/vendor/`, then offers a plain text editor if those assets also fail. Both editor implementations use the same adapter interface, allowing file and save workflows to continue without depending on which editor is active. The terminal request follows a similarly narrow boundary: the client sends the active file and opened folder as location hints, but Python chooses the working directory.

The optional desktop wrapper, `launcher.py`, hosts Flask in pywebview and exposes `DesktopFileApi` for native dialogs, authorized file operations, and full app close (`close()` -> `webview.windows[0].destroy()`, matching the native X button). Selected desktop paths are tracked by the bridge rather than treating arbitrary client-provided paths as trusted. The wrapper also supports `--boron-run-python <script>` for a frozen-build Python fallback.

For project orientation, `readme.md` covers installation and everyday use, `FAQs.md` answers common developer questions, and this document records architecture and assumptions. `requirements.txt` declares dependencies; screenshots live in `assets/`, while `.gitignore` excludes environments and build artifacts. The tracked checkout includes focused regression scripts in `reg-tests/`, but no `tests/` directory or general pytest suite, so FAQ item 10's `pytest -q` instruction is stale. There is no tracked `formatting.py` or `PowerShell/` maintenance script; `.venv/`, `__pycache__/`, and ignored scratch files are local artifacts, not application source.

---

## 3. Startup and editor pipeline (fallbacks and why)

In browser/development mode (always recommended to be used unless explict criteria arises which conflicts), `python app/app.py` starts Flask on port `5000` with debugging disabled. In desktop mode, `python launcher.py` points a pywebview window at that same Flask application. `WORKSPACE_ROOT` identifies the project root, and Flask serves the root-level `templates/` and `static/` directories.

The editor startup is designed to degrade gracefully. `templates/index.html` tries Monaco `0.45.0` from jsDelivr, unpkg, and cdnjs in sequence, with a 12-second timeout per CDN. It records loader state in `window.__monacoVsPath`, `window.__monacoLoadState`, and `window.__fallbackAssetUrls`, then emits a success or failure event. After page initialization, `main.js` calls `initMonaco()` and retries other CDN paths if `vs/editor/editor.main` fails.

### CDN stuff

- If all CDN attempts fail, `activateFallbackEditor()` switches to local CodeJar and Prism.js
- A final `contenteditable` editor is available if the local assets cannot initialize, and status text distinguishes syntax-highlighted fallback from plain-text editing. 
- Both implementations expose `getValue`, `setValue`, `setLanguage`, `setOptions`, `focus`, `selectAll`, and `dispose`, so cached text, dirty-state tracking, and debounced auto-save stay editor-agnostic.

Theme selection is also independent of editor selection. The supported body classes are `theme-light`, `theme-dark` (the default), and `theme-amoled`. On a theme change, `applyMonacoSyntaxTheme()` builds a Monaco theme using `--syntax-color-*` for tokens and `--bg-*`, `--text-*`, `--border-color`, `--menu-*`, and `--editor-selection*` for editor surfaces. Settings can override token colors, font size, bold/italic styling, and line-number visibility. Markdown files provide a preview toggle.

### Settings persistence (`config.json`) and sidecar paths

`app/config.py` stores the user-editable `config.json` beside the launched standalone, not in the OS user-settings directory. In source/development mode it sits beside `launcher.py` in the repository root. Packaged Windows and generic Linux builds use the resolved executable's directory; AppImage uses the actual image path from `APPIMAGE`, rather than the temporary mounted runtime. A macOS `.app` stores the file beside the app bundle, outside its signed `Contents` tree. The standalone filename/extension is not assumed. `app/app.py` loads the file before constructing Flask so `WORKSPACE_ROOT` and the initial theme come from it; `GET/POST /config` and `POST /config/reload` read, update, and re-apply it (including restarting `workspace_watcher` when `workspaceRoot` changes). `index()` injects `window.__BORON_CONFIG__` and `window.__BORON_CONFIG_PATH__` for the frontend.

If the sidecar is missing on first launch, the app checks known legacy per-user locations once: `%APPDATA%\BoronCode\config.json` on Windows, `$XDG_CONFIG_HOME/BoronCode/config.json` (default `~/.config/BoronCode/config.json`) on Linux, and `~/Library/Application Support/BoronCode/config.json` on macOS. A valid legacy file is normalized and copied beside the app; otherwise the default config is created. An existing sidecar takes precedence and legacy files are left untouched. Existing partial or malformed sidecar JSON is normalized: unknown keys are removed, missing or invalid values use defaults, and the repaired file is written back.

The directory containing the sidecar must be writable even if `config.json` already exists, because settings are saved with atomic replacement. Boron Code does not silently redirect settings elsewhere: it stops at startup with a clear error if it cannot create or update the sidecar. Windows and macOS use native error dialogs; Linux tries `zenity`, `kdialog`, then Tkinter, and prints the error to stderr if no dialog is available. Consequently, a mounted read-only DMG or protected installation folder must be copied/moved to a writable location before launching.

Editable keys: `theme`, `syntaxColors` (token name → `#RRGGBB`), `fontSettings` (`fontSize`, `bold`, `italic`), `sidebarWidth`, and `workspaceRoot` (absolute folder path, or `""` for the app's default workspace). The header toolbar's **Settings → Edit Config (GUI)** opens `#config-editor-panel`, a simple labeled text/JSON form (`populateConfigForm`, `saveConfigForm`, `reloadConfigForm` in `static/js/main.js`) that reads and writes `config.json` via `/config` and `/config/reload`. Theme, syntax color, font, and sidebar controls in the same menu also write back via `persistConfig`, so the file mirrors the effective settings.

---

## 4. File and workspace workflow

The file workflow differs slightly by host because browser security and desktop integration provide different kinds of filesystem access. In a browser, the app prefers the File System Access API (`showOpenFilePicker`, `showDirectoryPicker`) and falls back to hidden `filePicker` / `folderPicker` inputs when that API is unavailable. In pywebview, native dialogs provide paths to `DesktopFileApi`; the bridge records those paths in a lock-protected authorized set and only permits operations on paths the user selected. Folder enumeration skips `.git` directories.

For files inside the Flask workspace, the UI uses a small set of JSON routes. `GET /workspace-root` and `GET /list-workspace` establish and display the workspace; the latter lists one level and omits names beginning with `.git`. `POST /read-file` reads UTF-8 content, while `POST /save-file` writes it and can accept `old_path` for Save As or move-style saves. `POST /delete-file` removes a file, and `POST /create-folder` creates a folder. Before disk access, these routes check path containment and reject `.git` paths; failures are returned with explicit HTTP status codes. This separation keeps normal browser operations on the server while desktop-selected external files use the authorized pywebview bridge.

The client-side operations—new file/folder, opening, saving, Save As, Save Copy As, auto-save, move-related deletion, and collapsible tree rendering—are coordinated in `static/js/main.js`. The main shortcuts are listed here as a quick reference; `Ctrl + Q` and `Alt + F4` are capture-phase global handlers that also match the File menu's Close Window (`Ctrl + Q`) and Exit (`Alt + F4`) items. `Ctrl + Q` runs `freshWindow()`, closing all tabs (with unsaved prompts), emptying the editor to "No file open" and the explorer back to its initial empty state, then resetting the workspace watcher to the default server watcher. `Alt + F4` / Exit calls `routeUIAction('exit-app')`, which invokes `DesktopFileApi.close()` in desktop mode for a full process exit (same as the X button), with a `window.close()` fallback in browser mode.

| Shortcut | Action |
| --- | --- |
| `Ctrl + N` | New file |
| `Ctrl + Shift + N` | New folder |
| `Ctrl + K` → `Ctrl + O` | Open folder picker |
| `Ctrl + O` | Open file picker |
| `Ctrl + S` / `Ctrl + Shift + S` | Save / Save As |
| `Alt + Shift + S` | Save copy as |
| `Ctrl + Z` / `Ctrl + Y` | Undo / redo |
| `Ctrl + X` / `Ctrl + C` / `Ctrl + V` / `Ctrl + A` | Clipboard and select-all actions |
| `Ctrl + Shift + V` | Markdown preview (when applicable) |
| ``Ctrl + ` `` | Open a native terminal in the project root, active file's folder, or temporary directory |
| `Ctrl + P` | Print window |
| `Ctrl + Q` | Close Window: clear editor and explorer back to initial state (`freshWindow`) |
| `Alt + F4` | Exit: fully close the app (same as the X button) |

---

## 5. Code execution and terminal flow

Running code and opening a shell are separate workflows. `POST /run-file` validates a workspace-relative path (or an absolute path the user explicitly opened) through `resolve_runnable_path()`. Python, JavaScript, and shell scripts are launched with argument lists and `shell=False`, with output captured and a 15-second timeout. C files use the shared TinyCC native-terminal handler also used by `POST /run-c-in-terminal`.

Before launching an interpreted file, `find_interpreter()` checks `PATH` and then common installation locations. It recognizes Python commands (`python`, `python3`, `py`), JavaScript (`node`, `nodejs`), and shell (`bash`), while skipping Windows Store `WindowsApps` shims. Python has a fallback when discovery fails: frozen builds can re-enter through `launcher.py --boron-run-python <script>`, while source builds use `sys.executable`; either case returns a warning so the user knows which runtime was selected. JavaScript and shell have no bundled runtime fallback. If one is unavailable, the route reports `status: interpreter-missing` and the frontend displays the warning.

The native terminal uses a location-only request rather than accepting a command from the client. `POST /launch-native-terminal` receives `activePath` and `folderPath`, then Python's `resolve_terminal_cwd()` chooses the working directory. An existing opened folder takes priority; otherwise an active directory or the parent of an active file is used. Invalid or `.git` locations are ignored, and if no usable location remains, the process starts in `tempfile.gettempdir()`. Platform launch commands use `wt.exe --startingDirectory <cwd>` on Windows, `open -a Terminal <cwd>` on macOS, and `x-terminal-emulator` on Linux, always with `shell=False`. The JSON response includes the resolved `path` and a `usedTemp` flag. The older `/open-terminal` route and command-copy/paste approach have been removed.

---

## 6. AI workflow

The AI Hub in `templates/apiform.html` supports hosted providers, custom API gateways, and connections to local model servers. It collects the relevant provider, key, model name, gateway URL, or model path, and provides browsing, model search ("Enlighten Me"), and setup guidance. These are configuration choices; the app does not download or launch a local model for the user.

Verification and chat use separate endpoints because checking configuration is not the same as sending a conversation. `POST /api/verify-external-api` validates the provider and its key or custom-gateway requirements, then sends a test request. `POST /api/verify-local-model` checks the shape of the supplied path or gateway URL and returns a model name; it does not probe the gateway. `POST /api/search-local-models` filters submitted paths and can scan supplied folders for `.gguf`, `.bin`, `.safetensors`, `.onnx`, `.pth`, and `.pt` files.

For chat, `POST /api/ai-chat` sends the current editor contents as `codeContext`. Custom gateways and requests with an API key use `call_external_ai_api()`; otherwise the request is routed to `call_local_ai_model()` unless the provider label explicitly indicates a local provider. The local adapter probes a supplied gateway and common local ports (`11434`, `1234`, `8080`, `8081`, `8000`, and `3000`) using `/api/generate`, `/v1/chat/completions`, and `/chat/completions`. If no service responds, it returns a structured connection message rather than crashing. HTTP failures are also translated into JSON errors for display in the floating chat window.

---

## 7. Security model

The backend is intentionally defensive (and restricted). The key principles are: 
1. resolve filesystem locations before touching disk
1. Distinguish explicitly selected desktop files from arbitrary client input, and 
1. avoid interpreting file paths as shell commands.

### Path restrictions

- `resolve_workspace_path()` prevents traversal outside the workspace root for relative paths.
- `resolve_runnable_path()` additionally accepts absolute paths for files the user explicitly opened, but only after `is_safe_relative_path()` rejects traversal and shell metacharacters.
- `is_git_restricted()` blocks any path that touches a `.git` directory.
- The pywebview bridge only operates on paths explicitly authorized through its dialogs.

### Input sanitization

- `sanitize_str()` trims and HTML-escapes user-controlled strings before they are used in routes or replies. Path, URL, and API-key helpers additionally strip NUL and CR/LF characters.
- Provider names are normalized and constrained to an allowlist before outbound API calls; unknown or custom-like labels collapse to the `custom` route.
- Gateway URLs are normalized before requests are built.

### Execution restrictions

- `run-file` uses an extension allowlist, `shell=False`, and argument lists. No shell interpretation is applied to user file paths.
- The terminal launcher uses a fixed per-platform argument list, the Python-resolved project root (or file folder fallback), and `shell=False`; it accepts no user-supplied command text. Path values from the client are treated as location hints only.

---

## 8. Gateway and provider normalization

Gateway URLs can be entered in several common forms, so the backend normalizes them before building a request. A missing scheme is filled with `http://`, trailing slashes are removed, and endpoint suffixes such as `/chat/completions` or `/api/generate` are reduced to a base URL. A base ending in `/v1` is preserved, since that affects the final route. The OpenAI-compatible endpoint is then built as `/v1/chat/completions` for a base URL or `/chat/completions` when the base already ends in `/v1`; a complete chat-completions URL remains intact. This accommodates entries such as `localhost:1234/v1/`, `https://example.com/base/`, and `https://api.example.com/chat/completions`.

Provider routing follows the same normalization principle: `custom`, `gateway`, and unrecognized labels use the custom route and require a gateway URL. Known providers use their vendor-specific request and response formats, including Gemini model fallback, Anthropic messages, Cohere chat, and OpenAI-compatible APIs. Non-custom providers require a valid API key; verification rejects keys shorter than five characters.

---

## 9. Testing and verification status

1. The checkout has focused regression scripts in `reg-tests/`, but no `tests/` directory or general pytest suite. FAQ item 10's `pytest -q` instruction is stale. For changes to gateway, path, or execution behavior, manual checks or temporary mocked-network checks are currently the practical verification approach.

1. A useful smoke-test pass is to launch with `python app/app.py` and open `http://localhost:5000/`; open, edit, save, and reread a workspace file; and verify the editor's CDN, CodeJar/Prism, and plain-text fallback paths. For AI changes, test gateway normalization with a `/v1` base, a bare host, and a complete `/chat/completions` URL, as well as provider verification for both missing credentials and a gateway-only custom configuration. 

1. For execution, run a small `.py` file and check normal output and the 15-second timeout. For terminal changes, confirm ``Ctrl + ` `` calls only `/launch-native-terminal`, uses an opened folder in preference to a nested file, and selects the system temporary directory when nothing is open. Historically, behavior-oriented checks with mocked network calls have been more useful than assertion-only mocks.

---

## 10. Operational notes for contributors 

Backend changes should preserve the security and integration contracts: 
1. normalize provider names and gateway URLs before routing, retain workspace containment checks, and return explicit JSON status codes from route handlers. 
2. Frontend changes should update both sides of any endpoint contract, keep UI actions consistent with server-side validation, and exercise the custom-gateway and offline-editor cases rather than only the default happy path.

For logic-only refactors:
1. preserve template IDs/classes and rendered structure, CSS, route names and methods, JSON request/response shapes, status codes/messages, keyboard shortcuts, host-specific file workflows, provider routing, path restrictions, subprocess arguments/timeouts, and error handling. 

> NOTE: These constraints do not imply a dependency, wrapper, build-pipeline, or technology change.

---

## 11. Known design constraints

- Boron Code assumes a local workspace root and does NOT provide unrestricted filesystem access. 
- Custom gateways need to follow OpenAI-compatible conventions or a response shape the backend can parse. 
- Local model files are not started by the app; a compatible external local server must already be running. 
- Terminal startup is deliberately conservative and does not execute client-supplied command text. 
- AI requests are routed through known providers or the explicit custom-gateway path rather than arbitrary open-ended execution.