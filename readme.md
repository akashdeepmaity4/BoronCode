<div align="center">

# BORON CODE

Lightweight, low-storage code editor built on **Monaco Editor** with an offline fallback using **CodeJar + Prism.js**, a native OS terminal launcher rooted at the project folder, an inbuilt **C compiler** (yes, under 20 MB), a **Python interpreter**, a **File Tree**, a custom UI, and custom syntax highlighting for every coding language — all in **under 20 MB**, with a **30 MB self-cleaning runtime environment** and **no Electron overhead**.

[![Python](https://img.shields.io/badge/python-3670A0?style=for-the-badge&logo=python&logoColor=ffdd54)](https://python.org)
[![Bash](https://img.shields.io/badge/Bash-1f425f?style=for-the-badge&logo=gnu-bash&logoColor=white)](https://www.gnu.org/software/bash/)
[![HTML5](https://img.shields.io/badge/html5-%23E34F26.svg?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/docs/Web/HTML)
[![Git](https://img.shields.io/badge/git-%23F05033.svg?style=for-the-badge&logo=git&logoColor=white)](https://git-scm.com)
[![GitHub](https://img.shields.io/badge/github-%23121011.svg?style=for-the-badge&logo=github&logoColor=white)](https://github.com)
[![Flask](https://img.shields.io/badge/flask-%23000.svg?style=for-the-badge&logo=flask&logoColor=white)](https://flask.palletsprojects.com)

![License](https://img.shields.io/badge/license-MIT-blue)
![version](https://img.shields.io/badge/version-4.2.3-green)
![ParentProduct](https://img.shields.io/badge/aBoronSuiteProduct-yellow)

<br/>

[**Download for Windows**](https://github.com/akashdeepmaity4/BoronCode/releases/latest/download/BoronCode.exe) · [**Releases**](https://github.com/akashdeepmaity4/boroncode/releases/latest) · [**Documentation**](workflowandcontext.md) · [**FAQ**](FAQs.md)

</div>

---

## Table of Contents

- [What's New](#-whats-new-)
- [Preview](#-preview)
- [Features](#-features)
- [Highlights](#-highlights)
- [Keyboard Shortcuts](#️-keyboard-shortcuts)
- [Tech Stack](#-tech-stack)
- [Project Structure](#️-project-structure)
- [Dependencies](#-dependencies)
- [Installation](#️-installation)
- [How to Use](#-how-to-use)
- [Documentation & FAQ](#-documentation--faq)
- [License](#-license)
- [Trademark & Copyright](#️-trademark--copyright)

---

## What's New

|     |                                                                                                                                                                                                                     |
| :-- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1.  | **Monaco Editor, CodeJar + Prism.js fallback** — dynamically cycles through three CDNs (jsDelivr, unpkg, cdnjs) if Monaco Editor fails to load, then resorts to Prism.js for offline support of **280+ languages**. |
| 2.  | **Packaged compilers & interpreters** — a bundled **TinyCC C compiler** and a **Python interpreter** ship inside the app, making it beginner friendly without bloating it too much.                                 |
| 3.  | **Native terminal + AI hub** — native terminal calling to the user's default terminal app, plus an AI modal for AI chat via an API or a local server.                                                               |

---

## Preview

<div align="center">

### Dashboard — Dark Mode

![landing](assets/dark-mode-default.png)

</div>

> **ATTENTION:** This is a brief introduction to this project, meant for onboarding and getting started. To see examples, details, project explanations and implementation, refer to [Details.](workflowandcontext.md)

### Gallery

|              Light Mode              |                  Multiple Selections                   |
| :----------------------------------: | :----------------------------------------------------: |
| ![light mode](assets/light-mode.png) | ![multiple selections](assets/multiple-selections.png) |

|               While Working                |          AI Hub — API / Local          |
| :----------------------------------------: | :------------------------------------: |
| ![while working](assets/while-working.png) | ![AI hub](assets/ai-hub-api-local.png) |

---

## Features

| Feature                       | Description                                                                                                |
| :---------------------------- | :--------------------------------------------------------------------------------------------------------- |
| **Monaco Editor**             | The IDE's code canvas, syntax highlighter and formatter.                                                   |
| **Native IDE layout**         | Sidebar and toolbar similar to popular IDEs and code editors.                                              |
| **Featherweight**             | Very small size on drive and a minimal RAM footprint.                                                      |
| **Language-aware formatting** | Custom indentation for each language, with indentation preservation.                                       |
| **Offline-first**             | Graceful degradation from Monaco → CodeJar → Prism.js, so the editor keeps working even without a network. |

---

## Highlights

- **AI, your way** — a custom native window for chatting with AI, whether with a local model or via an API.
- **Runs anywhere** — from old legacy devices to modern powerhouses.
- **Deploy how you like** — use it on localhost, natively as a web app, or as a full-fledged Windows application.

---

## Keyboard Shortcuts

| Shortcut                | Action                                                                                                     | Implementation                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `Ctrl + N`              | New file in root/target directory                                                                          | Triggers sidebar button or fallback prompt |
| `Ctrl + Shift + N`      | New folder in root/target directory                                                                        | Triggers the new-folder action             |
| ``Ctrl + ` ``           | Open native OS terminal in the opened project root (active file's folder, then temp, if no folder is open) | Calls `POST /launch-native-terminal`       |
| `Ctrl + S`              | Save active file                                                                                           | Calls `POST /save-file`                    |
| `Ctrl + Z`              | Undo inside editor                                                                                         | Executes `document.execCommand('undo')`    |
| `Ctrl + Y`              | Redo inside editor                                                                                         | Executes `document.execCommand('redo')`    |
| `Ctrl + X`              | Cut selected text                                                                                          | Executes `document.execCommand('cut')`     |
| `Ctrl + C`              | Copy selected text                                                                                         | Executes `document.execCommand('copy')`    |
| `Ctrl + V`              | Paste copied text                                                                                          | Standard native canvas paste               |
| `Ctrl + K` → `Ctrl + O` | Open directory picker                                                                                      | Triggers folder input picker               |
| `Ctrl + O`              | Open single file picker                                                                                    | Triggers file input picker                 |

> On macOS, use `Cmd` in place of `Ctrl` where your platform expects it.

---

## Tech Stack

| Layer                 | Technology                                                                                                                                                          |
| :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Backend**           | Python 3 + [Flask](https://flask.palletsprojects.com)                                                                                                               |
| **Desktop shell**     | [pywebview](https://pywebview.flowrl.com) (native window, no Electron)                                                                                              |
| **Editor**            | [Monaco Editor](https://microsoft.github.io/monaco-editor/) with [CodeJar](https://github.com/antonmedv/codejar) + [Prism.js](https://prismjs.com) offline fallback |
| **File watching**     | [watchdog](https://github.com/gorakhargosh/watchdog)                                                                                                                |
| **Bundled toolchain** | [TinyCC](https://bellard.org/tcc/) (C) + Python interpreter                                                                                                         |
| **Packaging**         | [PyInstaller](https://pyinstaller.org)                                                                                                                              |

---

## Project Structure

```text
BoronCode/
├── app/
│   ├── app.py              # Flask app, file APIs, terminal launcher, AI proxy
│   └── file_watcher.py     # Workspace file watcher (watchdog)
├── templates/
│   ├── index.html          # Editor shell
│   └── apiform.html        # AI Hub form
├── static/
│   ├── css/style.css       # Custom UI theme
│   ├── js/main.js          # Editor logic & shortcuts
│   ├── js/fallback-editor.js
│   └── vendor/             # TinyCC, CodeJar, Prism.js
├── assets/                 # Screenshots & brand assets
├── launcher.py             # pywebview desktop launcher
├── requirements.txt
├── workflowandcontext.md   # Deep-dive documentation
└── FAQs.md
```

---

## Dependencies

> **Skip this section** if you downloaded the application from [GitHub Releases](https://github.com/akashdeepmaity4/boroncode/releases/latest).

- **Python 3.10+** (3.14 recommended)
- **Flask** — non-negotiable
- **pywebview** — for the PWA / native window
- **PyInstaller** — for the Windows application build
- **Bash** — only needed to run `.sh` files through _Run File_; the native terminal does not depend on it

---

## Installation

```bash
pip install -r requirements.txt
```

---

## How to Use

### Settings (`config.json`)

On first launch Boron Code generates a user-editable `config.json` beside the standalone app. In source/development mode, it is beside `launcher.py` in the project root.

| Launch type | `config.json` location |
| :-- | :-- |
| Windows standalone | Beside the resolved executable |
| Linux AppImage | Beside the `.AppImage` file (resolved from `APPIMAGE`) |
| Other Linux standalone | Beside the resolved executable |
| macOS `.app` | Beside the `.app` bundle, outside `Contents` |
| macOS standalone binary | Beside the resolved executable |
| Source/development | Project root, beside `launcher.py` |

The app folder must be writable, even when a config file already exists. If it is not, startup stops with an error instead of silently saving settings somewhere else. This means a read-only mounted DMG or protected install directory must be copied/moved to a writable location before launch. If no sidecar config exists, Boron Code imports a valid config from the previous per-user location once (`%APPDATA%`, `XDG_CONFIG_HOME`/`~/.config`, or macOS Application Support); an existing sidecar always takes precedence. Partial or malformed values are repaired using defaults.

All settings can be edited with a simple text GUI form from the header toolbar: **Settings → Edit Config (GUI)**. Theme, syntax colors, editor font, and sidebar width controls in the Settings menu also write back automatically. If you edit `config.json` directly on disk, **Settings → Reload config.json** (or **Reload from File** in the form) applies your changes without restarting.

```json
{
  "theme": "theme-dark",
  "syntaxColors": {},
  "fontSettings": { "fontSize": 14, "bold": false, "italic": false },
  "sidebarWidth": 240,
  "workspaceRoot": ""
}
```

Set `workspaceRoot` to an absolute folder path to use that folder as the default workspace (empty = the app's build-dependent default workspace root). The workspace root is separate from the config sidecar location. Valid themes: `theme-light`, `theme-dark`, `theme-amoled`. Malformed or partial files are recovered safely with defaults.

### 1. Windows Application _(recommended for all Windows users)_

> **Note:** x64 CPU architecture is required for this build. x86 may work due to backwards compatibility, but with bugs.

1. **[Download the latest release →](https://github.com/akashdeepmaity4/BoronCode/releases/latest/download/BoronCode.exe)**
2. Run `BoronCode.exe`. No installer, no dependencies, no Electron.

### 2. Progressive Web App _(recommended for Linux / macOS users)_

1. Download the codebase:

   ```bash
   cd path/to/your/root
   git clone https://github.com/akashdeepmaity4/boroncode.git
   ```

2. Run Bash or Cmd in the root directory of the codebase.

3. Install the dependencies:

   ```bash
   pip install -r requirements.txt
   ```

4. Run `launcher.py` to launch the PWA _(the entire codebase should be downloaded to prevent any errors)_:

   ```bash
   cd path/to/root/directory
   python launcher.py
   ```

> **NOTE:** Standalone builds for Linux / macOS are coming soon…

---

## Documentation & FAQ

- **[workflowandcontext.md](workflowandcontext.md)** — architecture, implementation details and workflow.
- **[FAQs.md](FAQs.md)** — frequently asked questions.
- **[Releases](https://github.com/akashdeepmaity4/boroncode/releases)** — changelogs and downloads.

---

## License

Released under the **MIT License** — see [LICENSE](LICENSE) for the full text.

---

## Trademark & Copyright

This is not in any way a tutorial, or a copy of any other 'editor', 'brand' or 'product'. Any similarities are purely coincidental. The author will **NOT** be held responsible for any forks or copies of this software which may imitate any of the above mentioned items.

---

<div align="center">

**Part of the [BoronSuite](https://boronsuite.vercel.app) family.**

If Boron Code is useful to you, consider giving the repo a STARRRRR : it helps more than you think.

</div>
