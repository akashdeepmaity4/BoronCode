"""
Run directly for browser/localhost use:
    python app/app.py
Or via launcher.py for the pywebview desktop window.
"""

from flask import Flask, render_template, request, jsonify
import glob
import os
import subprocess
import shutil
import shlex
import sys
import tempfile
import html
import urllib.request
import urllib.error
import urllib.parse
import json
import queue
import atexit

try:
    from .file_watcher import WorkspaceFileWatcher
    from .config import (
        CONFIG_PATH, EXECUTABLE_BASENAME, OS_KIND, load_config, save_config,
        validate_storage_path, WINDOWS_EXECUTABLE_EXTENSIONS,
    )
except ImportError:  # run directly as `python app/app.py`
    from file_watcher import WorkspaceFileWatcher
    from config import (
        CONFIG_PATH, EXECUTABLE_BASENAME, OS_KIND, load_config, save_config,
        validate_storage_path, WINDOWS_EXECUTABLE_EXTENSIONS,
    )

if getattr(sys, 'frozen', False):
    RESOURCE_ROOT = os.path.abspath(getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__))))
    DEFAULT_WORKSPACE_ROOT = os.path.dirname(os.path.abspath(sys.executable))
else:
    RESOURCE_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
    DEFAULT_WORKSPACE_ROOT = RESOURCE_ROOT

CONFIG = load_config()
DEFAULT_WORKSPACE_ROOT = CONFIG['storage_path']
WORKSPACE_ROOT = CONFIG['storage_path']

app = Flask(
    __name__,
    template_folder=os.path.join(RESOURCE_ROOT, 'templates'),
    static_folder=os.path.join(RESOURCE_ROOT, 'static'),
)


def move_to_system_trash(path):
    """Move a path to the OS trash without a second confirmation dialog."""
    if os.name == 'nt':
        import ctypes

        class SHFILEOPSTRUCTW(ctypes.Structure):
            _fields_ = [
                ('hwnd', ctypes.c_void_p),
                ('wFunc', ctypes.c_uint),
                ('pFrom', ctypes.c_wchar_p),
                ('pTo', ctypes.c_wchar_p),
                ('fFlags', ctypes.c_ushort),
                ('fAnyOperationsAborted', ctypes.c_int),
                ('hNameMappings', ctypes.c_void_p),
                ('lpszProgressTitle', ctypes.c_wchar_p),
            ]

        operation = SHFILEOPSTRUCTW()
        operation.wFunc = 3
        operation.pFrom = os.path.abspath(path) + '\0\0'
        operation.fFlags = 0x0040 | 0x0010 | 0x0004 | 0x0400
        result = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(operation))
        if result or operation.fAnyOperationsAborted:
            raise OSError(result or 'Recycle Bin operation was cancelled.')
        return

    from send2trash import send2trash
    send2trash(path)


workspace_watcher = WorkspaceFileWatcher()
atexit.register(workspace_watcher.stop)

def is_git_restricted(path_str):
    """Block any path that touches a .git directory."""
    if not path_str:
        return False
    normalized = path_str.replace('\\', '/')
    parts = [p.lower() for p in normalized.split('/')]
    return '.git' in parts


def resolve_workspace_path(path_str):
    if not path_str:
        return ''
    cleaned = ''.join(c for c in str(path_str) if c not in '\x00\r\n')
    if os.path.isabs(cleaned):
        candidate = os.path.abspath(cleaned)
    else:
        normalized = cleaned.replace('\\', '/').lstrip('/')
        if not normalized:
            return ''
        candidate = os.path.abspath(os.path.join(WORKSPACE_ROOT, normalized))
    if not (candidate == WORKSPACE_ROOT or candidate.startswith(WORKSPACE_ROOT + os.sep)):
        return ''
    return candidate


def sanitize_str(val):
    if not val:
        return ''
    return html.escape(str(val).strip())


def normalize_gateway_url(gateway_url):
    if not gateway_url:
        return ''
    cleaned = html.unescape(str(gateway_url)).strip()
    cleaned = ''.join(ch for ch in cleaned if ch not in '\x00\r\n')
    if not cleaned:
        return ''
    if not cleaned.startswith(('http://', 'https://')):
        cleaned = 'http://' + cleaned
    cleaned = cleaned.rstrip('/')
    if cleaned.endswith('/chat/completions'):
        return cleaned.rsplit('/chat/completions', 1)[0]
    if cleaned.endswith('/api/generate'):
        return cleaned.rsplit('/api/generate', 1)[0]
    if cleaned.endswith('/v1'):
        return cleaned
    return cleaned


def build_openai_compatible_url(gateway_url):
    if not gateway_url:
        return ''
    cleaned = html.unescape(str(gateway_url)).strip()
    cleaned = ''.join(ch for ch in cleaned if ch not in '\x00\r\n')
    cleaned = cleaned.rstrip('/')
    if cleaned.startswith(('http://', 'https://')) and cleaned.endswith('/chat/completions'):
        return cleaned
    if cleaned.startswith(('http://', 'https://')) and cleaned.endswith('/v1/chat/completions'):
        return cleaned

    base = normalize_gateway_url(gateway_url)
    if not base:
        return ''
    if base.endswith('/chat/completions'):
        return base
    if base.endswith('/v1'):
        return f'{base}/chat/completions'
    return f'{base}/v1/chat/completions'


LOCAL_MODEL_EXTENSIONS = ('.gguf', '.bin', '.safetensors', '.onnx', '.pth', '.pt')
LOCAL_MODEL_GATEWAYS = (
    'http://localhost:11434',
    'http://localhost:1234',
    'http://localhost:8080',
    'http://localhost:8081',
    'http://localhost:8000',
    'http://localhost:3000',
)


def is_safe_relative_path(path_str):
    """True if path_str is a relative path with no traversal or shell metachars."""
    if not path_str or not isinstance(path_str, str):
        return False
    if '\x00' in path_str:
        return False
    # No shell/command metacharacters that could break out of an argv slot.
    if any(ch in path_str for ch in (';', '|', '&', '$', '`', '(', ')', '{', '}', '<', '>', '*', '?', '"', "'", '\n', '\r')):
        return False
    normalized = path_str.replace('\\', '/')
    parts = [p for p in normalized.split('/') if p not in ('', '.')]
    if any(p == '..' for p in parts):
        return False
    return True


@app.route('/')
def index():
    return render_template(
        'index.html', config=CONFIG, config_path=CONFIG_PATH,
        executable_name=EXECUTABLE_BASENAME, os_kind=OS_KIND,
    )


@app.route('/apiform')
@app.route('/apiform.html')
def apiform():
    return render_template('apiform.html')


@app.route('/config', methods=['GET', 'POST'])
def config_settings():
    """Read/update flat settings and apply storage_path as the active workspace."""
    global CONFIG, WORKSPACE_ROOT
    if request.method == 'POST':
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({'status': 'error', 'message': 'Expected a JSON object.'}), 400
        if 'storage_path' in data:
            try:
                data['storage_path'] = validate_storage_path(data['storage_path'])
            except (OSError, ValueError) as error:
                return jsonify({'status': 'error', 'message': str(error)}), 400
        try:
            CONFIG = save_config(data)
        except (OSError, ValueError) as error:
            return jsonify({'status': 'error', 'message': str(error)}), 400
    else:
        CONFIG = load_config()

    configured_root = CONFIG['storage_path']
    root_changed = os.path.normcase(configured_root) != os.path.normcase(WORKSPACE_ROOT)
    if root_changed:
        WORKSPACE_ROOT = configured_root
        workspace_watcher.start(WORKSPACE_ROOT)

    return jsonify({
        'status': 'success',
        'config': CONFIG,
        'path': CONFIG_PATH,
        'storage_path': WORKSPACE_ROOT,
        'rootChanged': root_changed,
    })


@app.route('/config/reload', methods=['POST'])
def reload_config():
    """Re-read config.json (e.g. after editing it directly) and apply changes."""
    global CONFIG, WORKSPACE_ROOT
    CONFIG = load_config()
    configured_root = CONFIG['storage_path']
    root_changed = os.path.normcase(configured_root) != os.path.normcase(WORKSPACE_ROOT)
    if root_changed:
        WORKSPACE_ROOT = configured_root
        workspace_watcher.start(WORKSPACE_ROOT)
    return jsonify({
        'status': 'success',
        'config': CONFIG,
        'path': CONFIG_PATH,
        'storage_path': WORKSPACE_ROOT,
        'rootChanged': root_changed,
    })


def is_executable_path(path):
    """Use host metadata to classify executable files (never infer in JS)."""
    if OS_KIND == 'win32':
        return os.path.splitext(path)[1].lower() in WINDOWS_EXECUTABLE_EXTENSIONS
    return os.access(path, os.X_OK)


def should_hide_tree_item(name, path=None):
    """Apply server/host explorer exclusions consistently for tree entries."""
    normalized_name = name.casefold() if OS_KIND in {'win32', 'darwin'} else name
    if normalized_name == '.git' or normalized_name == 'config.json':
        return True
    executable_name = EXECUTABLE_BASENAME.casefold() if OS_KIND in {'win32', 'darwin'} else EXECUTABLE_BASENAME
    if normalized_name == executable_name:
        return True
    return bool(path and os.path.isfile(path) and is_executable_path(path))


@app.route('/workspace-root', methods=['GET'])
def workspace_root():
    return jsonify({'status': 'success', 'root': WORKSPACE_ROOT})


@app.route('/save-file', methods=['POST'])
def save_file():
    data = request.get_json(silent=True) or {}
    file_path = data.get('path', '')
    if not isinstance(file_path, str) or not file_path:
        return jsonify({'status': 'error', 'message': 'Invalid file path.'}), 400
    if 'content' not in data or not isinstance(data['content'], str):
        return jsonify({'status': 'error', 'message': 'File content must be text.'}), 400

    if is_git_restricted(file_path):
        return jsonify({'status': 'error', 'message': 'Modifying .git files is restricted.'}), 403

    file_path = resolve_workspace_path(file_path)
    if not file_path:
        return jsonify({'status': 'error', 'message': 'Invalid or out-of-workspace file path.'}), 400
    clean_text = data['content'].replace('\xa0', ' ').replace('\u00a0', ' ')

    try:
        parent = os.path.dirname(os.path.abspath(file_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(file_path, 'w', encoding='utf-8') as f:
            f.write(clean_text)
        warning = None
        old_path = data.get('old_path')
        if old_path:
            if not isinstance(old_path, str) or is_git_restricted(old_path):
                warning = 'New file was saved, but the previous file could not be removed.'
            else:
                old_file_path = resolve_workspace_path(old_path)
                if not old_file_path:
                    warning = 'New file was saved, but the previous file could not be removed.'
                elif os.path.normcase(old_file_path) != os.path.normcase(file_path) and os.path.isfile(old_file_path):
                    try:
                        os.remove(old_file_path)
                    except OSError:
                        warning = 'New file was saved, but the previous file could not be removed.'
        response = {'status': 'success', 'message': 'File saved successfully.', 'path': file_path}
        if warning:
            response['warning'] = warning
        return jsonify(response)
    except Exception as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.route('/delete-file', methods=['POST'])
def delete_file():
    data = request.get_json(silent=True) or {}
    file_path = data.get('path', '')
    if not isinstance(file_path, str) or not file_path:
        return jsonify({'status': 'error', 'message': 'Invalid file path.'}), 400
    if is_git_restricted(file_path):
        return jsonify({'status': 'error', 'message': 'Modifying .git files is restricted.'}), 403
    resolved_path = resolve_workspace_path(file_path)
    if not resolved_path:
        return jsonify({'status': 'error', 'message': 'Invalid or out-of-workspace file path.'}), 400
    if not os.path.isfile(resolved_path):
        return jsonify({'status': 'error', 'message': 'File not found.'}), 404
    try:
        os.remove(resolved_path)
        return jsonify({'status': 'success', 'message': 'File deleted successfully.'})
    except OSError as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.route('/delete-path', methods=['POST'])
def delete_path():
    data = request.get_json(silent=True) or {}
    path_raw = data.get('path', '')
    if not isinstance(path_raw, str) or not path_raw:
        return jsonify({'status': 'error', 'message': 'Invalid path.'}), 400
    if is_git_restricted(path_raw):
        return jsonify({'status': 'error', 'message': 'Deleting .git paths is restricted.'}), 403
    path = resolve_workspace_path(path_raw)
    if not path or os.path.normcase(path) == os.path.normcase(WORKSPACE_ROOT):
        return jsonify({'status': 'error', 'message': 'Invalid or restricted path.'}), 400
    if not os.path.lexists(path):
        return jsonify({'status': 'error', 'message': 'Path was not found.'}), 404
    try:
        move_to_system_trash(path)
        return jsonify({'status': 'success', 'path': path})
    except Exception as error:
        return jsonify({'status': 'error', 'message': str(error)}), 500


@app.route('/create-folder', methods=['POST'])
def create_folder():
    data = request.get_json(silent=True) or {}
    folder_name = (data.get('name') or data.get('folderName') or data.get('title') or '').strip()
    target_dir = data.get('targetDir') or data.get('targetPath') or data.get('path') or ''

    if not folder_name:
        return jsonify({'status': 'error', 'message': 'Folder name is required.'}), 400
    if folder_name in ('.', '..') or '/' in folder_name or '\\' in folder_name:
        return jsonify({'status': 'error', 'message': 'Invalid folder name.'}), 400
    if is_git_restricted(folder_name):
        return jsonify({'status': 'error', 'message': 'Reserved or forbidden folder names are not allowed.'}), 400

    base_dir = target_dir or WORKSPACE_ROOT
    if not os.path.isabs(base_dir):
        candidate = resolve_workspace_path(base_dir)
        if not candidate:
            return jsonify({'status': 'error', 'message': 'Invalid target directory.'}), 400
        base_dir = candidate
    base_dir = os.path.abspath(base_dir)
    if is_git_restricted(base_dir):
        return jsonify({'status': 'error', 'message': 'Target directory is restricted.'}), 400
    if not os.path.isdir(base_dir):
        os.makedirs(base_dir, exist_ok=True)

    new_dir = os.path.abspath(os.path.join(base_dir, folder_name))
    if not (new_dir == WORKSPACE_ROOT or new_dir.startswith(WORKSPACE_ROOT + os.sep)):
        return jsonify({'status': 'error', 'message': 'Folder must stay within the workspace root.'}), 400
    if os.path.exists(new_dir):
        return jsonify({'status': 'error', 'message': 'Folder already exists.'}), 409
    try:
        os.makedirs(new_dir, exist_ok=False)
        return jsonify({'status': 'success', 'message': 'Folder created successfully.', 'path': new_dir})
    except Exception as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.route('/move-path', methods=['POST'])
def move_path():
    """Move a file or folder inside the workspace (drag-and-drop handler)."""
    data = request.get_json(silent=True) or {}
    source_raw = (data.get('source') or data.get('sourcePath') or data.get('oldPath') or '').strip()
    destination_raw = (
        data.get('destination') or data.get('destinationPath') or data.get('targetPath') or ''
    ).strip()

    if not source_raw or not destination_raw:
        return jsonify({'status': 'error', 'message': 'Source and destination are required.'}), 400
    if is_git_restricted(source_raw) or is_git_restricted(destination_raw):
        return jsonify({'status': 'error', 'message': 'Accessing .git files is restricted.'}), 403

    source = resolve_workspace_path(source_raw)
    destination = resolve_workspace_path(destination_raw)
    if not source or not destination:
        return jsonify({'status': 'error', 'message': 'Invalid or out-of-workspace path.'}), 400
    if not os.path.exists(source):
        return jsonify({'status': 'error', 'message': 'Source was not found.'}), 404

    source_key = os.path.normcase(os.path.abspath(source))
    destination_key = os.path.normcase(os.path.abspath(destination))
    if source_key == destination_key:
        return jsonify({'status': 'success', 'source': source, 'destination': destination})
    if os.path.isdir(source) and destination_key.startswith(source_key + os.sep):
        return jsonify({'status': 'error', 'message': 'A folder cannot be moved inside itself.'}), 400
    if os.path.exists(destination):
        return jsonify({'status': 'error', 'message': 'An item already exists at the destination.'}), 409

    destination_parent = os.path.dirname(destination)
    try:
        if destination_parent and not os.path.isdir(destination_parent):
            os.makedirs(destination_parent, exist_ok=True)
        shutil.move(source, destination)
        return jsonify({'status': 'success', 'source': source, 'destination': destination})
    except OSError as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.route('/read-file', methods=['POST'])
def read_file():
    data = request.get_json() or {}
    file_path = data.get('path', '')

    if is_git_restricted(file_path):
        return jsonify({'status': 'error', 'message': 'Accessing .git files is restricted.'}), 403

    file_path = resolve_workspace_path(file_path)
    if not file_path:
        return jsonify({'status': 'error', 'message': 'Invalid or out-of-workspace file path.'}), 400
    if not os.path.exists(file_path):
        return jsonify({'status': 'error', 'message': 'File not found.'}), 404

    try:
        with open(file_path, 'r', encoding='utf-8') as f:
            content = f.read()
        return jsonify({'status': 'success', 'content': content, 'path': file_path})
    except Exception as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.route('/list-workspace', methods=['GET'])
def list_workspace():
    """List visible files (one level deep) with host executable metadata."""
    try:
        entries = []
        for name in sorted(os.listdir(WORKSPACE_ROOT)):
            full = os.path.join(WORKSPACE_ROOT, name)
            if should_hide_tree_item(name, full):
                continue
            entries.append({
                'name': name,
                'isDir': os.path.isdir(full),
                'is_executable': bool(os.path.isfile(full) and is_executable_path(full)),
            })
        return jsonify({'status': 'success', 'root': WORKSPACE_ROOT, 'entries': entries})
    except Exception as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


def resolve_watch_root(raw_path):
    """Resolve a directory to watch; '' when it is not a usable directory.

    With no path the server workspace root is watched. Relative paths stay
    inside the workspace (same containment as the other routes); an
    absolute path is accepted only for an existing directory the client
    explicitly opened (e.g. chosen in the desktop folder dialog).
    """
    if raw_path is None or (isinstance(raw_path, str) and not raw_path.strip()):
        return WORKSPACE_ROOT if os.path.isdir(WORKSPACE_ROOT) else ''
    if not isinstance(raw_path, str):
        return ''
    cleaned = ''.join(c for c in raw_path.strip() if c not in '\x00\r\n')
    if not cleaned or is_git_restricted(cleaned):
        return ''
    if os.path.isabs(cleaned):
        candidate = os.path.abspath(cleaned)
    else:
        candidate = resolve_workspace_path(cleaned)
    if not candidate or is_git_restricted(candidate) or not os.path.isdir(candidate):
        return ''
    return candidate


@app.route('/watch-workspace', methods=['POST'])
def watch_workspace():
    """Start (or switch) native watching for the given workspace directory."""
    data = request.get_json(silent=True) or {}
    root = resolve_watch_root(data.get('path') or data.get('root'))
    if not root:
        return jsonify({'status': 'error', 'message': 'Invalid or missing workspace directory.'}), 400
    result = workspace_watcher.start(root)
    return jsonify({
        'status': result.get('status', 'success'),
        'watching': result.get('watching', False),
        'available': result.get('available', False),
        'root': result.get('root'),
    })


@app.route('/unwatch-workspace', methods=['POST'])
def unwatch_workspace():
    """Stop watching and release the native observer."""
    workspace_watcher.stop()
    return jsonify({'status': 'success', 'watching': False, 'available': workspace_watcher.available, 'root': None})


@app.route('/watch-status', methods=['GET'])
def watch_status():
    result = workspace_watcher.status()
    return jsonify({
        'status': 'success',
        'watching': result.get('watching', False),
        'available': result.get('available', False),
        'root': result.get('root'),
    })


@app.route('/workspace-events', methods=['GET'])
def workspace_events():
    """Server-Sent Events stream of debounced filesystem event batches."""
    if not workspace_watcher.is_watching:
        # Default to the server workspace until the client reports the
        # folder it actually opened via POST /watch-workspace.
        workspace_watcher.start(WORKSPACE_ROOT)
    events_queue = workspace_watcher.subscribe()

    def generate():
        try:
            initial = {
                'type': 'connected',
                'events': [],
                'root': workspace_watcher.root,
                'watching': workspace_watcher.is_watching,
                'available': workspace_watcher.available,
            }
            yield f"data: {json.dumps(initial)}\n\n"
            while True:
                try:
                    payload = events_queue.get(timeout=15)
                except queue.Empty:
                    yield ': keep-alive\n\n'
                    continue
                for event in payload.get('events', []):
                    event_path = event.get('absolutePath')
                    event['is_executable'] = bool(
                        event_path and os.path.isfile(event_path) and is_executable_path(event_path)
                    )
                yield f"data: {json.dumps(payload)}\n\n"
        finally:
            workspace_watcher.unsubscribe(events_queue)

    response = app.response_class(generate(), mimetype='text/event-stream')
    response.headers['Cache-Control'] = 'no-cache'
    response.headers['X-Accel-Buffering'] = 'no'
    # No explicit Connection header: it is hop-by-hop, and wsgiref (the
    # pywebview desktop server) rejects it, which would break the stream.
    return response


def iter_search_roots():
    """Yield filesystem roots used to look for user-installed runtimes."""
    if sys.platform != 'win32':
        yield os.sep
        return
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.GetLogicalDrives.restype = ctypes.c_uint32
        kernel32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        kernel32.GetDriveTypeW.restype = ctypes.c_uint
        drive_mask = kernel32.GetLogicalDrives()
        for index in range(26):
            if not drive_mask & (1 << index):
                continue
            drive = f'{chr(ord("A") + index)}:\\'
            if kernel32.GetDriveTypeW(drive) in (2, 3):
                yield drive
    except Exception:
        yield os.environ.get('SystemDrive', 'C:\\')


def find_interpreter(commands, patterns=()):
    """Find a runtime in PATH first, then in common install locations."""
    for command in commands:
        found = shutil.which(command)
        if found and os.path.isfile(found) and 'windowsapps' not in found.lower():
            return found

    for root in iter_search_roots():
        for pattern in patterns:
            for match in sorted(glob.glob(os.path.join(root, pattern)), reverse=True):
                if os.path.isfile(match):
                    return os.path.normpath(match)
    return None


PYTHON_PATHS = (
    'Python*/python.exe',
    'Program Files/Python*/python.exe',
    'Program Files (x86)/Python*/python.exe',
    'Users/*/AppData/Local/Programs/Python/Python*/python.exe',
    'Anaconda3/python.exe',
    'Miniconda3/python.exe',
    'Miniforge3/python.exe',
    'Mambaforge/python.exe',
    'Users/*/Anaconda3/python.exe',
    'Users/*/Miniconda3/python.exe',
    'usr/bin/python3',
    'usr/local/bin/python3',
    'opt/homebrew/bin/python3',
)

OTHER_INTERPRETERS = {
    'js': {
        'label': 'javascript',
        'commands': ('node', 'nodejs'),
        'patterns': (
            'Program Files/nodejs/node.exe',
            'Program Files (x86)/nodejs/node.exe',
            'Users/*/AppData/Local/Programs/nodejs/node.exe',
            'Users/*/AppData/Roaming/nvm/*/node.exe',
            'usr/bin/node',
            'usr/local/bin/node',
            'opt/homebrew/bin/node',
        ),
    },
    'sh': {
        'label': 'bash',
        'commands': ('bash',),
        'patterns': (
            'Program Files/Git/bin/bash.exe',
            'Program Files/Git/usr/bin/bash.exe',
            'Program Files (x86)/Git/bin/bash.exe',
            'Users/*/AppData/Local/Programs/Git/bin/bash.exe',
            'Users/*/AppData/Local/Programs/Git/usr/bin/bash.exe',
            'bin/bash',
            'usr/bin/bash',
            'usr/local/bin/bash',
        ),
    },
}


C_COMPILER_COMMANDS = ('gcc', 'cc', 'clang', 'cl', 'tcc')
C_COMPILER_PATHS = (
    'Program Files/mingw64/bin/gcc.exe',
    'Program Files (x86)/mingw64/bin/gcc.exe',
    'Program Files/GCC/bin/gcc.exe',
    'MinGW/bin/gcc.exe',
    'msys64/mingw64/bin/gcc.exe',
    'msys64/mingw32/bin/gcc.exe',
    'Users/*/scoop/apps/mingw/current/bin/gcc.exe',
    'Users/*/scoop/apps/gcc/current/bin/gcc.exe',
    'Program Files/LLVM/bin/clang.exe',
    'Program Files (x86)/LLVM/bin/clang.exe',
    'usr/bin/gcc',
    'usr/local/bin/gcc',
    'opt/homebrew/bin/gcc',
    'usr/bin/clang',
    'usr/local/bin/clang',
    'opt/homebrew/bin/clang',
    'usr/bin/cc',
    'usr/local/bin/cc',
    'usr/bin/tcc',
    'usr/local/bin/tcc',
)
TINYCC_EXECUTABLE = os.path.join(RESOURCE_ROOT, 'static', 'vendor', 'TinyCC', 'tcc.exe')
TINYCC_WARNING = (
    'No C compiler found on drive. Using bundled TinyCC compiler (tcc.exe); '
    'install GCC or Clang for full C support.'
)


def executable_from_env(name):
    """Resolve an executable named by an environment variable such as CC."""
    raw = os.environ.get(name, '').strip()
    if not raw:
        return None
    if os.path.isfile(raw):
        return os.path.normpath(raw)
    try:
        parts = shlex.split(raw, posix=False)
    except ValueError:
        parts = raw.split()
    if not parts:
        return None
    candidate = parts[0].strip('"\'')
    if os.path.isfile(candidate):
        return os.path.normpath(candidate)
    found = shutil.which(candidate)
    if found and os.path.isfile(found):
        return found
    return None


def find_c_compiler():
    """Find a C compiler in CC/C_COMPILER, PATH, or common install locations."""
    for name in ('CC', 'C_COMPILER'):
        compiler = executable_from_env(name)
        if compiler:
            return compiler
    return find_interpreter(C_COMPILER_COMMANDS, C_COMPILER_PATHS)


def find_bundled_tcc():
    """Return the bundled TinyCC executable when available."""
    if os.path.isfile(TINYCC_EXECUTABLE):
        return TINYCC_EXECUTABLE
    return None


def c_compile_command(compiler, source, output):
    """Use MSVC-style arguments for cl/clang-cl; GCC-style otherwise."""
    base = os.path.basename(compiler).lower().split('.')[0]
    if base in ('cl', 'clang-cl'):
        return [compiler, '/nologo', source, f'/Fe:{output}']
    return [compiler, source, '-o', output]


def c_compiler_display_name(compiler):
    """Human-readable compiler name for terminal/status messages."""
    if not compiler:
        return 'C compiler'
    base = os.path.basename(compiler).lower()
    if base in ('tcc.exe', 'tcc', 'i386-win32-tcc.exe'):
        return 'TinyCC'
    return os.path.basename(compiler)


def run_error(message, warning=None):
    response = {'status': 'error', 'message': message}
    if warning:
        response['warning'] = warning
    return jsonify(response), 500


def run_c_file(source):
    """Compile and run a C source file, falling back to the bundled TinyCC."""
    compiler = find_c_compiler()
    warning = None
    if not compiler:
        compiler = TINYCC_EXECUTABLE if os.path.isfile(TINYCC_EXECUTABLE) else None
        if not compiler:
            return missing_interpreter('c')
        warning = TINYCC_WARNING

    with tempfile.TemporaryDirectory(prefix='boron-c-') as tmp_dir:
        output = os.path.join(tmp_dir, 'program.exe' if os.name == 'nt' else 'program')
        try:
            compiled = subprocess.run(
                c_compile_command(compiler, source, output),
                capture_output=True, text=True, timeout=15, shell=False, cwd=tmp_dir
            )
        except Exception as e:
            return run_error(str(e), warning)
        if compiled.returncode != 0 or not os.path.isfile(output):
            detail = (compiled.stderr or compiled.stdout or 'C compilation failed.').strip()
            return run_error(detail, warning)

        try:
            result = subprocess.run(
                [output], capture_output=True, text=True, timeout=15, shell=False, cwd=tmp_dir
            )
        except Exception as e:
            return run_error(str(e), warning)

        stderr_parts = [
            part.strip() for part in (compiled.stderr, result.stderr)
            if part and part.strip()
        ]
        response = {
            'status': 'success',
            'stdout': result.stdout,
            'stderr': ('\n'.join(stderr_parts) + '\n') if stderr_parts else ''
        }
        if warning:
            response['warning'] = warning
        return jsonify(response)


def find_python_interpreter():
    """Find the user's default Python interpreter."""
    return find_interpreter(('python', 'python3', 'py'), PYTHON_PATHS)


def resolve_runnable_path(path_str):
    """Resolve a file the user explicitly opened; keep shell metacharacters out."""
    if not is_safe_relative_path(path_str):
        return ''
    cleaned = path_str.replace('\\', '/')
    candidate = os.path.abspath(cleaned) if os.path.isabs(cleaned) else resolve_workspace_path(cleaned)
    if is_git_restricted(candidate) or not candidate or not os.path.isfile(candidate):
        return ''
    return candidate


def missing_interpreter(label):
    return jsonify({
        'status': 'interpreter-missing',
        'message': f'no {label} interpreter found on drive'
    }), 500


@app.route('/run-file', methods=['POST'])
def run_file():
    data = request.get_json() or {}
    file_path = data.get('path', '')

    if not file_path:
        return jsonify({'status': 'error', 'message': 'File path is required.'}), 400

    resolved = resolve_runnable_path(file_path)
    if not resolved:
        return jsonify({'status': 'error', 'message': 'Invalid file path.'}), 400

    ext = resolved.rsplit('.', 1)[-1].lower() if '.' in resolved else ''
    warning = None
    if ext == 'py':
        interpreter = find_python_interpreter()
        if interpreter:
            cmd = [interpreter, resolved]
        elif getattr(sys, 'frozen', False):
            cmd = [sys.executable, '--boron-run-python', resolved]
            warning = 'No Python interpreter found on drive. Using the bundled interpreter.'
        elif os.path.isfile(sys.executable):
            cmd = [sys.executable, resolved]
            warning = 'No Python interpreter found on drive. Using the current interpreter.'
        else:
            return missing_interpreter('python')
    elif ext == 'c':
        # Keep C execution on the same TinyCC terminal path regardless of
        # whether the request came from the Run button or the dedicated route.
        return run_c_file_in_terminal(data)
    else:
        spec = OTHER_INTERPRETERS.get(ext)
        if not spec:
            return jsonify({'status': 'error', 'message': f'Execution for .{ext} files is not supported.'}), 400
        interpreter = find_interpreter(spec['commands'], spec['patterns'])
        if not interpreter:
            return missing_interpreter(spec['label'])
        cmd = [interpreter, resolved]

    # Run interactive/script files in a real terminal so print() and input()
    # are visible and the process is not killed after 15 seconds.
    cwd = os.path.dirname(resolved) or resolve_terminal_cwd(resolved, data.get('folderPath', ''))
    terminal_command, error = popen_terminal(cwd, cmd)
    if error:
        return jsonify({'status': 'error', 'message': error}), 500
    response = {
        'status': 'success',
        'terminal': terminal_command[0],
        'message': f'Running {os.path.basename(resolved)} in terminal.'
    }
    if warning:
        response['warning'] = warning
    return jsonify(response)


def resolve_terminal_cwd(active_path="", folder_path=""):
    """Prefer the opened project root, then the active file's folder, then temp."""
    for value in (folder_path, active_path):
        if not value or not isinstance(value, str):
            continue
        cleaned = ''.join(ch for ch in value if ch not in '\x00\r\n')
        if is_git_restricted(cleaned):
            continue
        candidate = os.path.abspath(
            cleaned if os.path.isabs(cleaned) else os.path.join(WORKSPACE_ROOT, cleaned)
        )
        if os.path.isfile(candidate):
            candidate = os.path.dirname(candidate)
        if os.path.isdir(candidate):
            return os.path.normpath(candidate)
    return os.path.normpath(tempfile.gettempdir())


def native_terminal_command(cwd, run_command=None):
    """Return the OS-native terminal command that starts in cwd.

    When run_command is supplied, the terminal executes it and stays open.
    Without it, Ctrl + ` keeps the original fixed plain-terminal argv.
    """
    if sys.platform == 'win32':
        if run_command:
            return [
                'wt.exe', '--startingDirectory', cwd,
                'cmd', '/k', subprocess.list2cmdline(run_command)
            ]
        return ['wt.exe', '--startingDirectory', cwd]
    if sys.platform == 'darwin':
        if run_command:
            script = f'cd {shlex.quote(cwd)} && {shlex.join(run_command)}; exec sh'
            return ['osascript', '-e', 'tell application "Terminal" to do script ' + json.dumps(script)]
        return ['open', '-a', 'Terminal', cwd]
    if run_command:
        script = f'cd {shlex.quote(cwd)} && {shlex.join(run_command)}; exec sh'
        return ['x-terminal-emulator', '-e', 'sh', '-c', script]
    return ['x-terminal-emulator']


def windows_cmd_terminal_command(cwd, run_command=None):
    """Fallback Windows terminal when Windows Terminal (wt.exe) is unavailable."""
    if run_command:
        # /D sets the new window's working directory; /k keeps it open after the command.
        return ['cmd', '/c', 'start', '', '/D', cwd, 'cmd', '/k', subprocess.list2cmdline(run_command)]
    return ['cmd', '/c', 'start', '', '/D', cwd, 'cmd']


def popen_terminal(cwd, run_command=None):
    """Launch a native terminal, falling back to cmd.exe on Windows if wt.exe is missing."""
    terminal_command = native_terminal_command(cwd, run_command)
    try:
        subprocess.Popen(terminal_command, cwd=cwd, shell=False)
        return terminal_command, None
    except FileNotFoundError:
        if sys.platform == 'win32' and terminal_command and terminal_command[0].lower() == 'wt.exe':
            fallback = windows_cmd_terminal_command(cwd, run_command)
            try:
                subprocess.Popen(fallback, cwd=cwd, shell=False)
                return fallback, None
            except Exception as e:
                return None, str(e)
        return None, f'{terminal_command[0]} was not found on this system.'
    except OSError as e:
        return None, str(e)


@app.route('/launch-native-terminal', methods=['POST'])
def launch_native_terminal():
    data = request.get_json(silent=True) or {}
    cwd = resolve_terminal_cwd(data.get('activePath', ''), data.get('folderPath', ''))
    used_temp = cwd == os.path.normpath(tempfile.gettempdir())
    command, error = popen_terminal(cwd)
    if error:
        missing = command[0] if command else 'terminal'
        return jsonify({
            'status': 'error',
            'message': error
        }), 500
    message = f'Terminal opened in {cwd}.'
    if used_temp:
        message += ' No project folder or file is open, so the temp directory was used.'
    return jsonify({
        'status': 'success',
        'message': message,
        'terminal': command[0],
        'path': cwd,
        'usedTemp': used_temp
    })


@app.route('/run-c-in-terminal', methods=['POST'])
def run_c_in_terminal():
    """Hand a .c file to the native terminal; TCC output stays interactive."""
    return run_c_file_in_terminal(request.get_json(silent=True) or {})


def run_c_file_in_terminal(data):
    """Compile/run a saved C file in the native terminal.

    Prefers a system compiler (CC/C_COMPILER, gcc, cc, clang, cl, then tcc).
    Falls back to bundled TinyCC only when no C compiler is found.
    """
    file_path = data.get('path') or data.get('activePath') or ''
    resolved = resolve_runnable_path(file_path)
    if not resolved:
        return jsonify({'status': 'error', 'message': 'Invalid file path.'}), 400
    if not resolved.lower().endswith('.c'):
        return jsonify({
            'status': 'error',
            'message': 'Only .c files can be run.'
        }), 400

    compiler = find_c_compiler()
    warning = None
    used_bundled_tcc = False
    if not compiler:
        compiler = find_bundled_tcc()
        used_bundled_tcc = bool(compiler)
        if not compiler:
            return missing_interpreter('c')
        warning = TINYCC_WARNING

    cwd = resolve_terminal_cwd(data.get('activePath', '') or resolved, data.get('folderPath', ''))

    # Use TinyCC's direct -run mode when TinyCC is the selected compiler.
    compiler_base = os.path.basename(compiler).lower().split('.')[0]
    if compiler_base in ('tcc', 'i386-win32-tcc'):
        command = [compiler, '-run', resolved]
        message = f'Running {os.path.basename(resolved)} in terminal with TinyCC.'
    else:
        output = os.path.join(cwd, os.path.splitext(os.path.basename(resolved))[0])
        if os.name == 'nt':
            output += '.exe'
        try:
            compiled = subprocess.run(
                c_compile_command(compiler, resolved, output),
                capture_output=True, text=True, timeout=60, shell=False, cwd=cwd
            )
        except Exception as e:
            return run_error(str(e), warning)
        if compiled.returncode != 0 or not os.path.isfile(output):
            detail = (compiled.stderr or compiled.stdout or 'C compilation failed.').strip()
            return run_error(detail, warning)
        command = [output]
        compiler_name = c_compiler_display_name(compiler)
        compile_stderr = (compiled.stderr or '').strip()
        message = f'Compiled {os.path.basename(resolved)} with {compiler_name}. Running in terminal.'

    terminal_command, error = popen_terminal(cwd, command)
    if error:
        return jsonify({'status': 'error', 'message': error}), 500

    response = {
        'status': 'success',
        'message': message,
        'terminal': terminal_command[0],
        'command': command,
        'path': cwd,
        'compiler': compiler,
        'usedBundledTcc': used_bundled_tcc,
    }
    if warning:
        response['warning'] = warning
    if 'compile_stderr' in locals() and compile_stderr:
        # Preserve compiler warnings (common with gcc/clang) without blocking run.
        response['compilerStderr'] = compile_stderr
    return jsonify(response)


def call_external_ai_api(provider, api_key, prompt, code_context="", gateway_url="", model_name=""):
    full_prompt = prompt
    if code_context:
        full_prompt = f"Code Context:\n```\n{code_context}\n```\n\nUser Prompt:\n{prompt}"

    ALLOWED_PROVIDERS = {
        'chatgpt', 'openai', 'grok', 'deepseek', 'mistral', 'openrouter',
        'perplexity', 'gemini', 'google', 'claude', 'anthropic', 'cohere', 'custom', 'gateway'
    }
    provider_clean = html.unescape(provider).lower().strip()
    provider_clean = ''.join(c if c.isalnum() or c in '- ' else '' for c in provider_clean).strip()
    if 'custom' in provider_clean or 'gateway' in provider_clean:
        provider_clean = 'custom'
    elif provider_clean not in ALLOWED_PROVIDERS:
        provider_clean = 'custom'

    api_key_clean = html.unescape(api_key).strip()
    api_key_clean = ''.join(c for c in api_key_clean if c not in '\r\n\x00')
    if any(ch in api_key_clean for ch in ('\r', '\n', ':')) and 'Bearer' not in api_key_clean:
        api_key_clean = api_key_clean.split(':')[0].strip()

    def chat_extract(d):
        return d['choices'][0]['message']['content']

    def generic_extract(d):
        if 'choices' in d and d['choices']:
            return chat_extract(d)
        if 'response' in d:
            return d['response']
        if 'message' in d:
            msg = d['message']
            if isinstance(msg, dict):
                if 'content' in msg:
                    content = msg['content']
                    if isinstance(content, list):
                        parts = [part.get('text', '') if isinstance(part, dict) else str(part) for part in content]
                        return ''.join(parts)
                    return str(content)
                if 'text' in msg:
                    return str(msg['text'])
            if isinstance(msg, str):
                return msg
        if 'output' in d:
            output = d['output']
            if isinstance(output, list):
                texts = []
                for item in output:
                    if isinstance(item, dict):
                        texts.append(item.get('content', item.get('text', '')))
                    else:
                        texts.append(str(item))
                return ''.join(str(v) for v in texts)
            return str(output)
        raise ValueError('Unsupported API response format')

    def openai_payload(model_name_override='gpt-3.5-turbo'):
        return {
            'model': model_name_override,
            'messages': [
                {'role': 'system', 'content': 'You are an expert programming assistant in Boron Code IDE.'},
                {'role': 'user', 'content': full_prompt}
            ]
        }

    if provider_clean in {'custom', 'gateway'}:
        gateway_url_clean = normalize_gateway_url(gateway_url or '')
        if not gateway_url_clean:
            raise ValueError('Custom API gateway URL is required for custom/gateway providers.')
        url = build_openai_compatible_url(gateway_url_clean)
        headers = {'Content-Type': 'application/json'}
        if api_key_clean:
            headers['Authorization'] = f'Bearer {api_key_clean}'
        payload = {
            'model': model_name or 'gpt-3.5-turbo',
            'messages': [{'role': 'user', 'content': full_prompt}],
        }
        req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'), headers=headers, method='POST')
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp_data = json.loads(resp.read().decode('utf-8'))
            return generic_extract(resp_data)

    # Known providers below
    providers = {
        'chatgpt': ('https://api.openai.com/v1/chat/completions',
                    {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                    lambda: openai_payload('gpt-3.5-turbo'), chat_extract),
        'openai': ('https://api.openai.com/v1/chat/completions',
                   {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                   lambda: openai_payload('gpt-3.5-turbo'), chat_extract),
        'grok': ('https://api.x.ai/v1/chat/completions',
                 {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                 lambda: {'model': 'grok-beta', 'messages': [
                     {'role': 'system', 'content': 'You are an expert AI programming assistant.'},
                     {'role': 'user', 'content': full_prompt}]}, chat_extract),
        'deepseek': ('https://api.deepseek.com/chat/completions',
                     {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                     lambda: {'model': 'deepseek-chat', 'messages': [
                         {'role': 'system', 'content': 'You are an expert AI coding assistant.'},
                         {'role': 'user', 'content': full_prompt}]}, chat_extract),
        'mistral': ('https://api.mistral.ai/v1/chat/completions',
                    {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                    lambda: {'model': 'mistral-tiny', 'messages': [
                        {'role': 'user', 'content': full_prompt}]}, chat_extract),
        'openrouter': ('https://openrouter.ai/api/v1/chat/completions',
                       {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                       lambda: {'model': 'auto', 'messages': [
                           {'role': 'user', 'content': full_prompt}]}, chat_extract),
        'perplexity': ('https://api.perplexity.ai/chat/completions',
                       {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
                       lambda: {'model': 'sonar-pro', 'messages': [
                           {'role': 'user', 'content': full_prompt}]}, chat_extract),
    }

    if 'gemini' in provider_clean or 'google' in provider_clean:
        safe_key = urllib.parse.quote(api_key_clean, safe='')
        requested_model = (model_name or '').strip() or 'gemini-2.5-flash'
        candidate_models = []
        if requested_model:
            candidate_models.append(requested_model)
        candidate_models.extend(['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'])
        seen_models = set()
        last_error = None

        for model_name_candidate in candidate_models:
            if model_name_candidate in seen_models:
                continue
            seen_models.add(model_name_candidate)
            url = f'https://generativelanguage.googleapis.com/v1beta/models/{model_name_candidate}:generateContent?key={safe_key}'
            payload = {'contents': [{'parts': [{'text': full_prompt}]}]}
            req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'),
                                         headers={'Content-Type': 'application/json'}, method='POST')
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    data = json.loads(resp.read().decode('utf-8'))
                    return data['candidates'][0]['content']['parts'][0]['text']
            except urllib.error.HTTPError as err:
                last_error = err
                error_body = err.read().decode('utf-8', errors='ignore')
                if err.code == 404:
                    continue
                if err.code == 503:
                    continue
                raise
            except Exception as err:
                last_error = err
                raise

        if last_error is not None:
            raise last_error
        raise ValueError('No valid Gemini model could be reached for the configured API key.')

    if 'claude' in provider_clean or 'anthropic' in provider_clean:
        url = 'https://api.anthropic.com/v1/messages'
        headers = {'Content-Type': 'application/json', 'x-api-key': api_key_clean, 'anthropic-version': '2023-06-01'}
        payload = {'model': 'claude-3-haiku-20240307', 'max_tokens': 1024,
                   'messages': [{'role': 'user', 'content': full_prompt}]}
        req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'),
                                     headers=headers, method='POST')
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode('utf-8'))['content'][0]['text']

    if 'cohere' in provider_clean:
        url = 'https://api.cohere.com/v2/chat'
        headers = {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'}
        payload = {'model': 'command-r-plus', 'messages': [
            {'role': 'user', 'content': {'content': full_prompt}}]}
        req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'),
                                     headers=headers, method='POST')
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode('utf-8'))['message']['content'][0]['text']

    url, headers, payload_fn, extract_fn = providers.get(
        provider_clean,
        ('https://api.openai.com/v1/chat/completions',
         {'Content-Type': 'application/json', 'Authorization': f'Bearer {api_key_clean}'},
         lambda: {'model': 'gpt-3.5-turbo', 'messages': [{'role': 'user', 'content': full_prompt}]},
         chat_extract))
    req = urllib.request.Request(url, data=json.dumps(payload_fn()).encode('utf-8'),
                                 headers=headers, method='POST')
    with urllib.request.urlopen(req, timeout=30) as resp:
        return extract_fn(json.loads(resp.read().decode('utf-8')))


def call_local_ai_model(model_path, prompt, code_context="", gateway_url=""):
    full_prompt = prompt
    if code_context:
        full_prompt = f"Code Context:\n```\n{code_context}\n```\n\nPrompt:\n{prompt}"

    model_path_clean = html.unescape(model_path).strip() if model_path else ''
    model_path_clean = ''.join(c for c in model_path_clean if c not in '\x00\r\n')

    candidate_bases = []
    if gateway_url:
        gateway_base = normalize_gateway_url(gateway_url)
        if gateway_base:
            candidate_bases.append(gateway_base)
    if model_path_clean:
        if model_path_clean.startswith(('http://', 'https://')):
            candidate_bases.append(normalize_gateway_url(model_path_clean))
        if os.path.exists(model_path_clean):
            candidate_bases.extend(LOCAL_MODEL_GATEWAYS)
    else:
        candidate_bases.extend(LOCAL_MODEL_GATEWAYS)

    seen = set()
    for base in candidate_bases:
        normalized = normalize_gateway_url(base)
        if normalized and normalized not in seen:
            seen.add(normalized)
            for path in ('/api/generate', '/v1/chat/completions', '/chat/completions'):
                try:
                    url = normalized + path
                    payload = {'model': os.path.basename(model_path_clean) or 'llama3', 'prompt': full_prompt, 'stream': False}
                    if '/v1/chat/completions' in path or '/chat/completions' in path:
                        payload = {'model': os.path.basename(model_path_clean) or 'local-model', 'messages': [{'role': 'user', 'content': full_prompt}]}
                    req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'),
                                                 headers={'Content-Type': 'application/json'}, method='POST')
                    with urllib.request.urlopen(req, timeout=10) as resp:
                        data = json.loads(resp.read().decode('utf-8'))
                        if 'response' in data:
                            return data['response']
                        if 'choices' in data:
                            return data['choices'][0]['message']['content']
                except Exception:
                    pass

    if model_path_clean and os.path.exists(model_path_clean):
        fname = os.path.basename(model_path_clean)
        return (f"[Local Model ({fname}) Loaded]\nLocal model file identified at '{model_path_clean}'.\n"
                f"To run real-time local inference, start your local server (Ollama, LM Studio, or "
                f"llama.cpp) on localhost.")

    return (f"[Local Model Error] Could not connect to a local model gateway at localhost ports 11434/1234/8080/8081/8000/3000 or locate file at '{model_path_clean}'.")


@app.route('/api/verify-external-api', methods=['POST'])
def verify_external_api():
    data = request.get_json() or {}
    provider = sanitize_str(data.get('provider', ''))
    api_key = sanitize_str(data.get('apiKey', ''))
    gateway_url = sanitize_str(data.get('gatewayUrl', '') or data.get('gateway_url', ''))
    model_name = sanitize_str(data.get('modelName', '') or data.get('model_name', ''))

    provider_lower = provider.lower() if provider else ''
    is_custom_gateway = provider_lower in {'custom', 'gateway'}

    if not provider:
        return jsonify({'status': 'error', 'message': 'Provider is required.'}), 400
    if not is_custom_gateway and not api_key:
        return jsonify({'status': 'error', 'message': 'Provider and API key are required.'}), 400
    if not is_custom_gateway and api_key and len(api_key) < 5:
        return jsonify({'status': 'error', 'message': 'API Key appears invalid or too short.'}), 400
    if is_custom_gateway and not gateway_url:
        return jsonify({'status': 'error', 'message': 'A gateway URL is required for custom API connections.'}), 400

    try:
        call_external_ai_api(provider, api_key, "Hello! Confirm API connection.", gateway_url=gateway_url, model_name=model_name)
        return jsonify({'status': 'success', 'provider': provider,
                        'message': f'Connected to {provider} API successfully!'})
    except Exception as e:
        return jsonify({'status': 'error', 'message': f'API Connection Failed: {str(e)}'}), 400


@app.route('/api/verify-local-model', methods=['POST'])
def verify_local_model():
    data = request.get_json() or {}
    model_path = sanitize_str(data.get('modelPath', ''))
    if not model_path:
        return jsonify({'status': 'error', 'message': 'Local model path is required.'}), 400

    if model_path.lower().startswith(('http://', 'https://')):
        normalized_path = normalize_gateway_url(model_path)
        model_name = os.path.basename(urllib.parse.urlparse(model_path).path) or 'gateway'
        return jsonify({'status': 'success', 'modelName': model_name, 'modelPath': normalized_path,
                        'message': f'Local AI gateway {normalized_path} is ready.'})

    normalized_path = os.path.abspath(model_path) if os.path.exists(model_path) else model_path
    model_name = os.path.basename(normalized_path)
    if not model_name.lower().endswith(LOCAL_MODEL_EXTENSIONS):
        return jsonify({'status': 'warning', 'modelName': model_name, 'modelPath': normalized_path,
                        'message': f'Model file {model_name} loaded.'})

    return jsonify({'status': 'success', 'modelName': model_name, 'modelPath': normalized_path,
                    'message': f'Local AI model {model_name} loaded successfully!'})


@app.route('/api/search-local-models', methods=['POST'])
def search_local_models():
    data = request.get_json() or {}
    files_list = data.get('files', [])
    search_folders = data.get('folders', [])

    found_models = []

    for f in files_list:
        clean_f = sanitize_str(f)
        if clean_f.lower().endswith(LOCAL_MODEL_EXTENSIONS):
            found_models.append(clean_f)

    for folder in search_folders:
        clean_folder = sanitize_str(folder)
        if os.path.exists(clean_folder) and os.path.isdir(clean_folder):
            for root, dirs, files in os.walk(clean_folder):
                for fname in files:
                    if fname.lower().endswith(LOCAL_MODEL_EXTENSIONS):
                        found_models.append(os.path.join(root, fname))

    found_models = list(dict.fromkeys(found_models))
    return jsonify({'status': 'success', 'count': len(found_models), 'models': found_models})


@app.route('/api/ai-chat', methods=['POST'])
def ai_chat():
    data = request.get_json() or {}
    prompt = sanitize_str(data.get('prompt', ''))
    provider = sanitize_str(data.get('provider', 'AI Assistant'))
    api_key = sanitize_str(data.get('apiKey', ''))
    model_path = sanitize_str(data.get('modelPath', ''))
    code_context = sanitize_str(data.get('codeContext', ''))
    gateway_url = sanitize_str(data.get('gatewayUrl', '') or data.get('gateway_url', ''))
    model_name = sanitize_str(data.get('modelName', '') or data.get('model_name', ''))

    if not prompt:
        return jsonify({'status': 'error', 'message': 'Prompt cannot be empty.'}), 400

    try:
        provider_lower = (provider or '').lower()
        is_custom_gateway = provider_lower in {'custom', 'custom api gateway', 'gateway'}
        use_external_api = is_custom_gateway or bool(api_key)

        if use_external_api and 'local' not in provider_lower:
            reply = call_external_ai_api(provider, api_key, prompt, code_context, gateway_url, model_name)
        else:
            reply = call_local_ai_model(model_path, prompt, code_context, gateway_url)
        return jsonify({'status': 'success', 'reply': reply})
    except urllib.error.HTTPError as err:
        err_body = err.read().decode('utf-8', errors='ignore')
        try:
            msg = json.loads(err_body).get('error', {}).get('message', err_body)
        except Exception:
            msg = err_body[:200]
        return jsonify({'status': 'error', 'message': f"API HTTP {err.code}: {msg}"}), 500
    except Exception as e:
        return jsonify({'status': 'error', 'message': str(e)}), 500


@app.errorhandler(404)
def not_found_error(error):
    return jsonify({'status': 'error', 'message': 'Route not found (404).'}), 404


@app.errorhandler(405)
def method_not_allowed(error):
    return jsonify({'status': 'error', 'message': 'Method not allowed (405).'}), 405


@app.errorhandler(500)
def internal_error(error):
    return jsonify({'status': 'error', 'message': f'Internal server error (500): {str(error)}'}), 500


if __name__ == '__main__':
    app.run(port=5000, debug=False)
