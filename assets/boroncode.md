# Boron Code — Logic Workflow Architecture

```mermaid
flowchart LR
    subgraph S1["1. Editor Init Logic (templates/index.html + static/js/main.js)"]
        direction LR
        E1["Shell Load (index.html)"] --> E2["CDN Monaco Fetch (jsdelivr -> unpkg -> cdnjs)"]
        E2 --> E3{"Loaded?"}
        E3 -- Yes --> E4["Monaco Adapter (Active Editor)"]
        E3 -- No --> E5["CodeJar + Prism Adapter (static/js/fallback-editor.js)"]
        E5 -- "If fail" --> E6["Plain contenteditable Fallback"]
    end

    subgraph S2["2. Workspace File Logic (Flask app/app.py)"]
        direction LR
        W1["HTTP/JSON Route Dispatch (/list, /read, /save, /delete, /move)"] --> W2{"Inside WORKSPACE_ROOT & not .git?"}
        W2 -- Pass --> W3["Disk I/O Read / Write / OS Trash / Move"]
        W2 -- Reject --> W4["JSON 4xx/5xx Blocked / Error"]
        W3 --> W5["JSON Status Payload -> UI Tree / Tab State"]
    end

    subgraph S3["3. Desktop Bridge Logic (launcher.py — DesktopFileApi)"]
        direction LR
        D1["JS Bridge Call (window.pywebview.api)"] --> D2{"Authorized Path / Root Check (locked)?"}
        D2 -- Authorized --> D3["Local Disk I/O (External File/Folder)"]
        D2 -- Denied --> D4["Deny Operation"]
        D3 --> D5["Return Result to UI (Optional path handoff to Flask)"]
    end

    subgraph S4["4. Execution & Terminal Logic (/run-file, /launch-native-terminal, /run-c-in-terminal)"]
        direction LR
        X1["Runnable Path / CWD Resolution"] --> X2["Interpreter / Compiler Lookup (Skip WindowsApps)"]
        X2 --> X3{"System Binary Found?"}
        X3 -- Yes --> X5["Native Terminal Spawn (shell=False, fixed argv)"]
        X3 -- No --> X4["Bundled Fallback (--boron-run-python / TinyCC)"]
        X4 --> X5
    end

    subgraph S5["5. AI Routing Logic (/api/ai-chat & verify endpoints)"]
        direction LR
        A1["Provider / Gateway Normalization & Allowlist"] --> A2{"Route Type?"}
        A2 -- External --> A3["External Provider Dispatch (OpenAI, Gemini, Anthropic, etc.)"]
        A2 -- Local --> A4["Local Gateway Probe (No process spawned)"]
        A3 --> A5["Normalized JSON Reply -> Floating Chat Popup"]
        A4 --> A5
    end

    subgraph S6["6. Watcher Logic (app/file_watcher.py — SSE)"]
        direction LR
        F1["watchdog Event Capture (create / delete / rename)"] --> F2["Ignore / Filter Noisy Paths (.git, node_modules, __pycache__, etc.)"]
        F2 --> F3["Generation-Guarded Debounce Coalescing + Dir Expansion"]
        F3 --> F4["SSE Batch Flush (Subscriber Queues)"]
        F4 --> F5["EventSource(/workspace-events) -> UI Tree Refresh"]
    end
```
