# Boron Code: Workflow and Technical Context

![workflow and context](assets/boroncode.png)

This document is the working source of truth for the Boron Code project. It describes the runtime architecture, operational flow, and engineering assumptions behind the app rather than a marketing overview. Last reviewed against the current checkout on 2026-11-28 (`HEAD` = `7a82aba`, "stable"); updated the same day for the native terminal change.

## Screenshots - Homepage, while in use, and AI Integration

### Homepage - Default

![landing](assets/dark-mode-default.png)

### Homepage - Light Mode

![landing-alt](assets/light-mode.png)

### While Working - Editing Code


### AI Integration - Native Support for API as well as Local Models

![ai](assets/ai-hub-api-local.png)

### AI - Multi-Provider Support

![multi](assets/multiple-selections.png)

---

## 1. Project purpose

Boron Code is a lightweight local IDE/workspace environment that combines:


The application is a Flask backend with a browser-based frontend and an optional pywebview desktop shell.

The interface is a browser-based frontend backed by Flask. It can run in a normal browser for development, or inside a pywebview desktop window. Monaco provides the full editor when its CDN assets are available; bundled CodeJar and Prism provide an offline syntax-highlighted fallback. The backend is responsible for operations that need filesystem access, process launching, or provider requests, and applies path and input checks before doing them.

---

## 2. Runtime structure

### Primary backend


### UI layer
The major components are separated by responsibility rather than by a large framework. Flask owns trusted filesystem and process operations, the browser frontend owns interaction and presentation, and the optional desktop wrapper adds native dialogs and a desktop window. The files below are useful landmarks when tracing a feature end to end.


### Launch wrapper
## 3. Startup and editor pipeline

In browser/development mode, running `python app/app.py` starts Flask on port `5000` with debugging disabled. In desktop mode, `python launcher.py` creates the pywebview host and points it at that same Flask application. The backend's `WORKSPACE_ROOT` identifies the project root, and Flask serves the root-level `templates/` and `static/` directories from there.

### Supporting files


There is no `formatting.py`, `tests/` directory, or `PowerShell/` maintenance script in the tracked checkout. `.venv/`, `__pycache__/`, and ignored local scratch files may exist on disk but are not application source.

---

### How the pieces fit together

The Flask application in `app/app.py` is the central backend: it serves the pages and implements the file, workspace, execution, terminal, and AI endpoints. `app/__init__.py` is only a package marker. The frontend begins in `templates/index.html`, which provides the application shell and loads `static/js/main.js` and `static/css/style.css`. The AI Hub form is kept separately in `templates/apiform.html` so the main page and provider controls remain easier to maintain.

Most browser behavior lives in `static/js/main.js`: it coordinates editor state, file-tree rendering, pickers, menus, shortcuts, themes, saves, execution buttons, and the AI interface. The terminal request is intentionally a small bridge: the client supplies the active file and opened folder as location hints, while Python determines the working directory. When Monaco cannot load, `static/js/fallback-editor.js` tries the bundled CodeJar and Prism resources under `static/vendor/`; if those fail too, it presents a plain text editor through the same basic editor interface. This lets file and save workflows remain largely independent of which editor is active.

The optional desktop wrapper, `launcher.py`, hosts the Flask app in pywebview and exposes `DesktopFileApi` for native dialogs and authorized file operations. Selected desktop paths are tracked by the bridge instead of treating arbitrary client-provided paths as trusted. The wrapper also supports `--boron-run-python <script>` for the frozen-build fallback described below.

For orientation, `readme.md` covers installation and everyday use, `FAQs.md` answers common developer questions, and this document records the architecture and its assumptions. `requirements.txt` declares the Python dependencies; screenshots live in `assets/`, while `.gitignore` keeps environments, build output, and local artifacts out of source control. The current checkout has regression scripts in `reg-tests/`, but no `tests/` directory or general pytest suite; the `pytest -q` direction in FAQ item 10 is stale.

In browser/development mode, running `python app/app.py` starts Flask on port `5000` with debugging disabled. In desktop mode, `python launcher.py` creates the pywebview host and points it at that same Flask application. The backend's `WORKSPACE_ROOT` identifies the project root, and Flask serves the root-level `templates/` and `static/` directories from there.

The editor startup is designed to degrade gracefully. `templates/index.html` attempts to load Monaco `0.45.0` from jsDelivr, unpkg, and cdnjs in sequence, allowing 12 seconds for each CDN. It records loader state in `window.__monacoVsPath`, `window.__monacoLoadState`, and `window.__fallbackAssetUrls`, then announces success or failure with a loader event. Once the page is ready, `main.js` initializes the UI and calls `initMonaco()`. Monaco itself is given the selected `vs` path and a 12-second loader timeout; if its editor module fails, the remaining CDN choices are retried.

If every CDN attempt fails, `activateFallbackEditor()` switches to the local CodeJar/Prism implementation. A final plain `contenteditable` editor is available if those local assets cannot be initialized. The UI reports which fallback is active rather than silently implying full syntax support. Both editor implementations expose the same small adapter (`getValue`, `setValue`, `setLanguage`, `setOptions`, `focus`, `selectAll`, and `dispose`), so cached text, dirty-state tracking, and debounced auto-save do not need editor-specific logic.

Theme selection is handled independently from editor selection. The supported body classes are `theme-light`, `theme-dark` (the default), and `theme-amoled`. On a theme change, `applyMonacoSyntaxTheme()` builds a Monaco theme for the current session: token colors are read from `--syntax-color-*`, while editor surfaces and controls use the active palette's `--bg-*`, `--text-*`, `--border-color`, `--menu-*`, and `--editor-selection*` values. User settings can override token colors and adjust font size, bold/italic styling, and line numbers. Markdown files also provide a preview toggle.

---

## 4. File and workspace workflow

### Host-specific pickers

- In the browser, the app prefers the File System Access API (`showOpenFilePicker`, `showDirectoryPicker`) and otherwise uses the hidden `filePicker` / `folderPicker` inputs.
- In pywebview, native dialogs return paths that are added to a lock-protected authorized set in `DesktopFileApi`; folder enumeration skips `.git` directories. Only authorized paths can be read, written, or deleted through that bridge.

### Flask workspace routes

- `GET /workspace-root` returns the workspace root.
- `GET /list-workspace` lists root entries one level deep and skips names starting with `.git`.
- `POST /read-file` reads UTF-8 workspace files.
- `POST /save-file` writes UTF-8 text and can remove a previous file named in `old_path` (Save As / move workflow).
- `POST /delete-file` removes a workspace file.
- `POST /create-folder` creates a child folder under the workspace root or a requested target directory.
- Path containment and `.git` checks are applied before disk access; errors are returned as JSON with explicit status codes.

### Client-side operations

New file, new folder, open file/folder, save, Save As, Save Copy As, delete (for move workflows), auto-save, and collapsible tree rendering all live in `static/js/main.js`. Browser-backed workspace operations go through Flask; externally selected desktop files go through the pywebview bridge.

### Keyboard bindings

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
| ``Ctrl + ` `` | Launch the native OS terminal in the opened project root, then the active file's folder, or temp if nothing is open |
| `Ctrl + P` | Print window |

The File menu also exposes Close Window (`Alt + F4`) and Exit (`Ctrl + Q`) items; those are menu actions, not global keydown handlers in `main.js`.

---

## 5. Code execution and terminal flow

- `POST /run-file` resolves the path with `resolve_runnable_path()` (workspace-relative or an absolute path the user explicitly opened). Python, JavaScript, and shell scripts run with `subprocess.run(..., shell=False)`, captured output, and a 15-second timeout. C files use the shared TinyCC native-terminal handler used by `POST /run-c-in-terminal`.
- `find_interpreter()` searches `PATH` first, then common install locations: Python (`python`/`python3`/`py` plus standard, Anaconda/Miniconda/Miniforge/Mambaforge, and Homebrew paths), JavaScript (`node`/`nodejs` plus Node/nvm paths), and shell (`bash` plus Git Bash paths). Windows Store `WindowsApps` stubs are skipped.
- Python runs with the discovered user interpreter. If none is found, a frozen PyInstaller build re-launches the bundled runtime via `launcher.py --boron-run-python <script>`; a source build falls back to `sys.executable`. Both fallbacks return a user-visible warning.
- Non-Python runtimes have no bundled fallback. If none is found, the route returns `status: interpreter-missing` with `no <language> interpreter found on drive`, which the frontend shows through the existing `showStatus(..., 'warn')` message box.
- `POST /launch-native-terminal` is the only terminal route. The frontend sends only its current state (`activePath` and `folderPath`); Python's `resolve_terminal_cwd()` decides the directory. No shell command text is accepted from the client.
- If `folderPath` points at an existing directory, that opened project root is used first. `activePath` is the next candidate: a file uses its parent directory and a directory uses that directory. Missing, invalid, or `.git` paths are skipped. If neither is usable, Python falls back to `tempfile.gettempdir()`.
- Windows uses `wt.exe --startingDirectory <cwd>`, macOS uses `open -a Terminal <cwd>`, and Linux uses `x-terminal-emulator` with `cwd=<resolved directory>` and `shell=False`.
- The old `/open-terminal` route, Git Bash/CMD resolution chain, and clipboard/paste command preparation have been removed. The JSON reply includes the resolved `path` and a `usedTemp` flag.

---

## 6. AI workflow

- The AI Hub (`templates/apiform.html`) exposes external providers (Gemini, Grok, ChatGPT, Claude, DeepSeek, Mistral, Cohere, Perplexity, OpenRouter, Custom API Gateway) and a local-model section with gateway URL, model path, browse, model search ("Enlighten Me"), and a setup guide.
- `POST /api/verify-external-api` validates provider/key or custom gateway requirements and performs a live test request.
- `POST /api/verify-local-model` validates the supplied model path or gateway URL shape and returns a model name; it does **not** probe a gateway.
- `POST /api/search-local-models` filters submitted file paths and can scan supplied folders for `.gguf`, `.bin`, `.safetensors`, `.onnx`, `.pth`, and `.pt` files.
- `POST /api/ai-chat` routes to `call_external_ai_api()` for custom gateways or when an API key is present (unless the provider label contains `local`), otherwise to `call_local_ai_model()`. The current editor contents are sent as `codeContext`.
- `call_local_ai_model()` probes a supplied gateway plus common localhost ports (11434, 1234, 8080, 8081, 8000, 3000) using `/api/generate`, `/v1/chat/completions`, and `/chat/completions`. If no server answers but a model file exists, it returns a structured "Loaded" notice; otherwise it returns a structured connection error instead of crashing.
- HTTP failures are converted to JSON errors; the chat popup renders replies or error messages in the floating AI window.

---

## 7. Security model

The backend is intentionally defensive.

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

### URL normalization rules

- Missing scheme is auto-filled with `http://`.
- Trailing slashes are stripped.
- `/chat/completions` and `/api/generate` suffixes are stripped back to a base gateway root; a base ending in `/v1` is preserved as-is.
- The final OpenAI-compatible endpoint is built as `/v1/chat/completions` for a base URL, or `/chat/completions` when the base already ends in `/v1`. Already-complete chat-completions URLs are left intact.

This supports gateway shapes such as `localhost:1234/v1/`, `https://example.com/base/`, and `https://api.example.com/chat/completions`.

### Provider routing logic

- `custom`, `gateway`, and unrecognized provider labels are treated as a single custom route and require a gateway URL.
- Non-custom providers require a valid API key; verification rejects keys shorter than five characters.
- Known providers use vendor-specific endpoints and payload/response extraction, including Gemini model fallback, Anthropic messages, Cohere chat, and OpenAI-compatible providers.

---

## 9. Testing and verification status

There is no `tests/` directory or automated pytest suite in this checkout. `FAQs.md` item 10 still refers to running `pytest -q`; that instruction is stale for the current tree.

Before relying on changes to gateway, path, or execution handling, verify behavior manually or with temporary mocked-network checks:

1. Start with `python app/app.py` and load `http://localhost:5000/`.
2. Open a workspace file, edit it, save it, and confirm `/read-file` returns the saved content.
3. Confirm Monaco loads, then simulate CDN failure to confirm the CodeJar/Prism fallback and plain-text fallback.
4. Verify custom gateway normalization with `localhost:1234/v1`, a bare host, and a full `/chat/completions` URL.
5. Verify `verify-external-api` rejects missing keys for known providers but accepts a gateway-only custom provider.
6. Run a small `.py` file and confirm output plus the 15-second timeout path.
7. Confirm ``Ctrl + ` `` calls only `/launch-native-terminal`; with an open folder and a nested active file, verify `subprocess.Popen` receives the folder root, and with no selection, verify it receives the system temp directory.

The historical regression pattern was to validate real behavior with mocked network calls rather than mock-only assertions.

---

## 10. Operational notes for contributors

When changing backend logic:

- keep provider names normalized before routing
- preserve workspace containment checks
- normalize gateway URLs before outbound HTTP calls
- ensure all route handlers return JSON with explicit status codes

When changing frontend logic:

- update the endpoint contract in the frontend and backend together
- keep UI actions aligned with server-side sanitization rules
- test custom gateway and offline-editor paths, not only default cloud providers

For logic-only refactors, preserve template IDs/classes and rendered structure, CSS, route names and methods, JSON request/response shapes, status codes/messages, keyboard shortcuts, host-specific file workflows, provider routing, path restrictions, subprocess arguments/timeouts, and error handling. No dependency, wrapper, build pipeline, or technology change is implied by that constraint.

---

## 11. Known design constraints

- The app assumes a local workspace root and does not allow arbitrary filesystem access.
- Custom gateways must use OpenAI-compatible conventions or equivalent response parsing logic.
- Local models are not launched by the app; an external local server must already be running.
- The terminal startup path is conservative and does not silently execute user-provided commands.
- AI provider execution is not open-ended; it uses an allowlist and explicit fallback logic.

These constraints keep the app predictable, secure, and easy to maintain in a local-development environment.
