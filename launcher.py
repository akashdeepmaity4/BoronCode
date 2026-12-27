import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == '--boron-run-python':
    import runpy
    script_path = os.path.abspath(sys.argv[2])
    sys.argv = [script_path]
    sys.path.insert(0, os.path.dirname(script_path))
    runpy.run_path(script_path, run_name='__main__')
    sys.exit(0)

import threading
import webview


def _show_config_startup_error(message):
    """Show a platform dialog when possible, with stderr as the final fallback."""
    title = 'Boron Code could not start'
    if sys.platform == 'win32':
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, message, title, 0x10)
            return
        except Exception:
            pass
    elif sys.platform == 'darwin':
        escaped = message.replace('\\', '\\\\').replace('"', '\\"').replace('\n', ' ')
        script = f'display alert "{title}" message "{escaped}" as critical'
        try:
            result = subprocess.run(
                ['osascript', '-e', script], stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, check=False,
            )
            if result.returncode == 0:
                return
        except OSError:
            pass
    else:
        for dialog, args in (
            ('zenity', ['--error', f'--title={title}', f'--text={message}']),
            ('kdialog', ['--error', message, '--title', title]),
        ):
            executable = shutil.which(dialog)
            if executable:
                try:
                    result = subprocess.run(
                        [executable, *args], stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL, check=False,
                    )
                    if result.returncode == 0:
                        return
                except OSError:
                    pass
        try:
            from tkinter import messagebox
            messagebox.showerror(title, message)
            return
        except Exception:
            pass
    print(f'{title}: {message}', file=sys.stderr)


try:
    # Import inside this guarded block: config module initialization can fail
    # while selecting its app-dir/OS fallback, before the class is importable.
    from app.config import ConfigPathError
    from app.app import (
        app, is_executable_path, move_to_system_trash, should_hide_tree_item,
    )

    print("Successfully imported app and DesktopApi from app.app")
except Exception as e:
    if e.__class__.__name__ == 'ConfigPathError':
        _show_config_startup_error(str(e))
        sys.exit(1)
    if isinstance(e, ImportError):
        print(f"Import error: {e}")
        print("Files in current directory:", os.listdir("."))
        sys.exit(1)
    raise


def _dwm_colorref(hex_color):
    value = str(hex_color or '').strip().lstrip('#')
    if len(value) != 6:
        raise ValueError('Expected a 6-digit hex color')
    red, green, blue = int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16)
    return (blue << 16) | (green << 8) | red


def _find_boron_hwnd():
    """Find the native Win32 handle of the pywebview window."""
    try:
        handle = getattr(webview.windows[0].native, 'Handle', None)
        if handle:
            return int(handle)
    except Exception:
        pass
    try:
        import ctypes
        return int(ctypes.windll.user32.FindWindowW(None, 'Boron Code') or 0)
    except Exception:
        return 0


def apply_titlebar_theme(bg_hex, text_hex, is_dark):
    """Apply native Windows titlebar colors, or no-op on other platforms."""
    if sys.platform != 'win32':
        return False
    try:
        import ctypes
        from ctypes import wintypes

        hwnd = _find_boron_hwnd()
        if not hwnd:
            return False
        dwm = ctypes.windll.dwmapi
        caption = _dwm_colorref(bg_hex)
        text = _dwm_colorref(text_hex)

        DWMWA_BORDER_COLOR = 34
        DWMWA_CAPTION_COLOR = 35
        DWMWA_TEXT_COLOR = 36
        DWMWA_USE_IMMERSIVE_DARK_MODE = 20
        DWMWA_USE_IMMERSIVE_DARK_MODE_LEGACY = 19

        def set_attribute(attr, value, size):
            return dwm.DwmSetWindowAttribute(
                wintypes.HWND(hwnd), wintypes.DWORD(attr),
                ctypes.byref(value), wintypes.DWORD(size),
            ) == 0

        colors_ok = True
        for attr, color in ((DWMWA_CAPTION_COLOR, caption),
                            (DWMWA_TEXT_COLOR, text),
                            (DWMWA_BORDER_COLOR, caption)):
            try:
                if not set_attribute(attr, wintypes.DWORD(color), ctypes.sizeof(wintypes.DWORD)):
                    colors_ok = False
            except Exception:
                colors_ok = False
        if colors_ok:
            return True

        # Windows 10 fallback: immersive dark mode for dark themes, light for light.
        dark_value = wintypes.BOOL(1 if is_dark else 0)
        for attr in (DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_USE_IMMERSIVE_DARK_MODE_LEGACY):
            try:
                if set_attribute(attr, dark_value, ctypes.sizeof(wintypes.BOOL)):
                    return True
            except Exception:
                continue
        return False
    except Exception as err:
        print('BoronCode: native title bar theming unavailable:', err)
        return False


class DesktopFileApi:
    """Expose file operations only for files explicitly selected by the user."""

    def __init__(self):
        self._authorized_files = set()
        self._authorized_roots = set()
        self._last_titlebar_theme = None
        self._lock = threading.Lock()

    def apply_titlebar_theme(self, bg_hex, text_hex, is_dark):
        """Called from the UI whenever the theme is loaded or changed."""
        self._last_titlebar_theme = (bg_hex, text_hex, bool(is_dark))
        return {
            'status': 'success' if apply_titlebar_theme(bg_hex, text_hex, bool(is_dark)) else 'unavailable'
        }

    @staticmethod
    def _normalize(path):
        return os.path.normcase(os.path.abspath(path))

    def _authorize(self, path):
        normalized = self._normalize(path)
        with self._lock:
            self._authorized_files.add(normalized)
        return normalized

    def _is_authorized(self, path):
        normalized = self._normalize(path)
        with self._lock:
            return normalized in self._authorized_files

    def _is_under_authorized_root(self, path):
        normalized = self._normalize(path)
        with self._lock:
            roots = list(self._authorized_roots)
        for root in roots:
            try:
                if os.path.commonpath((normalized, root)) == root:
                    return True
            except ValueError:
                continue
        return False

    def close(self):
        """Close the desktop window, matching the native X button."""
        if webview.windows:
            webview.windows[0].destroy()
        return {'status': 'success'}

    def authorize_path(self, path):
        if not isinstance(path, str) or not path:
            return {'status': 'error', 'message': 'Invalid file path.'}
        normalized = self._normalize(path)
        parts = [part.lower() for part in normalized.replace('\\', '/').split('/')]
        if '.git' in parts or not os.path.isfile(normalized):
            return {'status': 'error', 'message': 'File is not available.'}
        with self._lock:
            roots = list(self._authorized_roots)
        if not any(normalized == root or normalized.startswith(root + os.sep) for root in roots):
            return {'status': 'error', 'message': 'File is outside the opened folder.'}
        self._authorize(normalized)
        return {'status': 'success', 'path': normalized}

    def open_file_dialog(self):
        selected = webview.windows[0].create_file_dialog(
            webview.FileDialog.OPEN,
            allow_multiple=False,
            file_types=('Text and source files (*.*)', 'All files (*.*)')
        )
        if not selected:
            return None
        path = self._authorize(selected[0])
        with open(path, 'r', encoding='utf-8') as source:
            return {'path': path, 'name': os.path.basename(path), 'content': source.read()}

    def _folder_tree(self, root, authorize_root=True):
        """Build the tree payload for an opened/created project root."""
        if authorize_root:
            with self._lock:
                self._authorized_roots.add(self._normalize(root))
        tree = {}
        for current, dirs, files in os.walk(root):
            dirs[:] = sorted(
                name for name in dirs
                if not should_hide_tree_item(name, os.path.join(current, name))
            )
            relative = os.path.relpath(current, root)
            node = tree
            if relative != '.':
                for part in relative.split(os.sep):
                    node = node.setdefault(part, {})
            for name in sorted(files):
                path = os.path.join(current, name)
                if should_hide_tree_item(name, path):
                    continue
                node[name] = {
                    '__desktop_path__': self._authorize(path),
                    '__is_executable__': is_executable_path(path),
                }
        return {'name': os.path.basename(root), 'path': root, 'tree': tree}

    def open_folder_dialog(self):
        selected = webview.windows[0].create_file_dialog(webview.FileDialog.FOLDER)
        if not selected:
            return None
        return self._folder_tree(os.path.abspath(selected[0]))

    def create_folder(self, parent, name):
        """Create a folder inside an opened folder (New Folder button)."""
        if not isinstance(parent, str) or not isinstance(name, str) or not parent or not name:
            return {'status': 'error', 'message': 'Parent and folder name are required.'}
        if name in ('.', '..') or '/' in name or '\\' in name or '.git' in name.lower():
            return {'status': 'error', 'message': 'Invalid folder name.'}
        parent_path = self._normalize(parent)
        if not self._is_under_authorized_root(parent_path):
            return {'status': 'error', 'message': 'Parent folder is outside the opened folder.'}
        target = os.path.join(parent_path, name)
        if os.path.exists(target):
            return {'status': 'error', 'message': 'A folder with that name already exists.'}
        try:
            os.makedirs(target, exist_ok=False)
        except OSError as error:
            return {'status': 'error', 'message': str(error)}
        self._authorize(target)
        result = self._folder_tree(target, authorize_root=False)
        result['status'] = 'success'
        return result

    def create_file(self, parent, name):
        """Create an empty file inside an opened project folder."""
        if not isinstance(parent, str) or not isinstance(name, str) or not parent or not name:
            return {'status': 'error', 'message': 'Parent and file name are required.'}
        if name in ('.', '..') or '/' in name or '\\' in name or '.git' in name.lower():
            return {'status': 'error', 'message': 'Invalid file name.'}
        parent_path = self._normalize(parent)
        if not self._is_under_authorized_root(parent_path) or not os.path.isdir(parent_path):
            return {'status': 'error', 'message': 'Parent folder is outside the opened folder.'}
        target = os.path.join(parent_path, name)
        try:
            with open(target, 'x', encoding='utf-8', newline=''):
                pass
        except FileExistsError:
            return {'status': 'error', 'message': 'An item with that name already exists.'}
        except OSError as error:
            return {'status': 'error', 'message': str(error)}
        self._authorize(target)
        return {'status': 'success', 'path': target}

    def save_file_dialog(self, suggested_name='untitled.txt'):
        selected = webview.windows[0].create_file_dialog(
            webview.FileDialog.SAVE,
            save_filename=os.path.basename(suggested_name or 'untitled.txt'),
            file_types=('Text and source files (*.*)', 'All files (*.*)')
        )
        return self._authorize(selected[0]) if selected else None

    def write_file(self, path, content):
        if not isinstance(path, str) or not self._is_authorized(path):
            return {'status': 'error', 'message': 'Choose the destination through Save As first.'}
        if not isinstance(content, str):
            return {'status': 'error', 'message': 'File content must be text.'}
        try:
            if self._is_under_authorized_root(path):
                os.makedirs(os.path.dirname(self._normalize(path)), exist_ok=True)
            with open(path, 'w', encoding='utf-8', newline='') as target:
                target.write(content)
            return {'status': 'success', 'path': path}
        except OSError as error:
            return {'status': 'error', 'message': str(error)}

    def delete_file(self, path):
        if not isinstance(path, str) or not self._is_authorized(path):
            return {'status': 'error', 'message': 'File was not selected by the user.'}
        try:
            os.remove(path)
            with self._lock:
                self._authorized_files.discard(self._normalize(path))
            return {'status': 'success'}
        except OSError as error:
            return {'status': 'error', 'message': str(error)}

    def delete_path(self, path):
        """Move a project file or folder to the operating system trash."""
        if not isinstance(path, str) or not path:
            return {'status': 'error', 'message': 'A path is required.'}
        normalized = self._normalize(path)
        parts = [part.lower() for part in normalized.replace('\\', '/').split('/')]
        if '.git' in parts:
            return {'status': 'error', 'message': 'Deleting .git paths is restricted.'}
        with self._lock:
            roots = set(self._authorized_roots)
        if normalized in roots or not self._is_under_authorized_root(normalized):
            return {'status': 'error', 'message': 'Path is outside the opened project.'}
        if not os.path.lexists(normalized):
            return {'status': 'error', 'message': 'Path was not found.'}
        try:
            move_to_system_trash(normalized)
            return {'status': 'success', 'path': normalized}
        except Exception as error:
            return {'status': 'error', 'message': str(error)}

    def read_file(self, path):
        if not isinstance(path, str) or not self._is_authorized(path):
            return {'status': 'error', 'message': 'File was not selected by the user.'}
        try:
            with open(path, 'r', encoding='utf-8') as source:
                return {'status': 'success', 'content': source.read()}
        except (OSError, UnicodeError) as error:
            return {'status': 'error', 'message': str(error)}

    def move_path(self, source, destination):
        """Move an authorized file/folder into an opened folder (drag-and-drop)."""
        if not isinstance(source, str) or not isinstance(destination, str) or not source or not destination:
            return {'status': 'error', 'message': 'Source and destination are required.'}
        source_path = os.path.abspath(source)
        destination_path = os.path.abspath(destination)
        source_key = self._normalize(source_path)
        destination_key = self._normalize(destination_path)
        if not self._is_authorized(source_key) and not self._is_under_authorized_root(source_key):
            return {'status': 'error', 'message': 'Source was not selected by the user.'}
        if not self._is_authorized(destination_key) and not self._is_under_authorized_root(destination_key):
            return {'status': 'error', 'message': 'Destination is outside the opened folder.'}
        if source_key == destination_key:
            return {'status': 'success', 'source': source_path, 'destination': destination_path}
        if not os.path.exists(source_path):
            return {'status': 'error', 'message': 'Source was not found.'}
        if os.path.isdir(source_path) and destination_path.startswith(source_path + os.sep):
            return {'status': 'error', 'message': 'A folder cannot be moved inside itself.'}
        if os.path.exists(destination_path):
            return {'status': 'error', 'message': 'An item already exists at the destination.'}
        destination_parent = os.path.dirname(destination_path)
        if destination_parent and not os.path.isdir(destination_parent):
            return {'status': 'error', 'message': 'Destination folder was not found.'}
        try:
            shutil.move(source_path, destination_path)
            with self._lock:
                updated_files = set()
                for item in self._authorized_files:
                    if item == source_key or item.startswith(source_key.rstrip(os.sep) + os.sep):
                        suffix = item[len(source_key):].lstrip(os.sep)
                        updated_files.add(os.path.join(destination_key, suffix) if suffix else destination_key)
                    else:
                        updated_files.add(item)
                self._authorized_files = updated_files
                if os.path.isfile(destination_path):
                    self._authorized_files.add(destination_key)
            return {'status': 'success', 'source': source_path, 'destination': destination_path}
        except OSError as error:
            return {'status': 'error', 'message': str(error)}

if __name__ == "__main__":
    desktop_api = DesktopFileApi()
    window = webview.create_window(
        title="Boron Code",
        url=app,
        width=1920,
        height=1080,
        resizable=True,
        js_api=desktop_api,
    )
    # Retry applying the last theme once the native window handle is ready.
    window.events.loaded += lambda: (
        apply_titlebar_theme(*desktop_api._last_titlebar_theme)
        if desktop_api._last_titlebar_theme else None
    )
    try:
        from app.app import workspace_watcher

        window.events.closing += lambda: workspace_watcher.stop()
    except Exception:
        pass
    webview.start()