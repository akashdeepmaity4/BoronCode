"""Flat settings file and workspace path handling for Boron Code."""

import json
import os
import sys
import tempfile
import threading

if sys.platform == 'win32':
    OS_KIND = 'win32'
elif sys.platform == 'darwin':
    OS_KIND = 'darwin'
else:
    OS_KIND = 'linux'

THEME_VALUES = frozenset({'dark', 'light', 'amoled'})
WINDOWS_EXECUTABLE_EXTENSIONS = frozenset({'.exe', '.com', '.bat', '.cmd', '.msi', '.scr'})

DEFAULT_CONFIG = {
    'storage_path': '',  # Filled with the selected config directory below.
    'theme': 'dark',
    'font_size': 15,
    'bold': False,
}

_LOCK = threading.RLock()


class ConfigPathError(RuntimeError):
    """Neither the app directory nor the OS config directory is writable."""


def _is_writable_dir(path):
    try:
        if not os.path.isdir(path):
            return False
        fd, tmp = tempfile.mkstemp(prefix='.boron-cfg-', dir=path)
        os.close(fd)
        os.remove(tmp)
        return True
    except OSError:
        return False


def _primary_config_dir():
    """Return the app-adjacent config directory before writeability fallback."""
    if getattr(sys, 'frozen', False):
        executable = os.path.abspath(sys.executable)
        if OS_KIND == 'darwin':
            executable = os.path.realpath(executable)
            current = executable
            while current and current != os.path.dirname(current):
                if (os.path.basename(current).lower() == 'macos'
                        and os.path.basename(os.path.dirname(current)).lower() == 'contents'):
                    bundle_dir = os.path.dirname(os.path.dirname(current))
                    return os.path.dirname(bundle_dir)
                current = os.path.dirname(current)
        return os.path.dirname(executable)

    launcher_path = os.path.realpath(os.path.join(os.path.dirname(__file__), '..', 'launcher.py'))
    return os.path.dirname(launcher_path)


def _user_config_dir():
    """Return the platform config base used only when the app folder is read-only."""
    if OS_KIND == 'win32':
        return os.path.abspath(os.environ.get('APPDATA') or os.path.expanduser('~'))
    if OS_KIND == 'darwin':
        return os.path.expanduser('~/Library/Application Support')
    xdg = os.environ.get('XDG_CONFIG_HOME', '').strip()
    if xdg:
        xdg = os.path.expanduser(xdg)
    return xdg if os.path.isabs(xdg) else os.path.expanduser('~/.config')


def default_config_dir():
    """Choose the app directory, falling back to the OS config base if needed."""
    primary = _primary_config_dir()
    if _is_writable_dir(primary):
        return os.path.realpath(primary)

    fallback = _user_config_dir()
    try:
        os.makedirs(fallback, exist_ok=True)
    except OSError as error:
        raise ConfigPathError(
            f'Cannot create fallback config directory {fallback}: {error}'
        ) from error
    if not _is_writable_dir(fallback):
        raise ConfigPathError(
            f'Neither app directory {primary} nor OS config directory {fallback} is writable.'
        )
    return os.path.realpath(fallback)


PRIMARY_CONFIG_DIR = _primary_config_dir()


def _legacy_config_paths():
    """Return only the per-user paths used by earlier releases."""
    paths = [os.path.join(PRIMARY_CONFIG_DIR, 'config.json')]
    if OS_KIND == 'win32':
        appdata = os.environ.get('APPDATA') or os.path.expanduser('~')
        paths.append(os.path.join(appdata, 'BoronCode', 'config.json'))
    elif OS_KIND == 'darwin':
        paths.append(os.path.join(os.path.expanduser('~/Library/Application Support'),
                                  'BoronCode', 'config.json'))
    else:
        xdg = os.environ.get('XDG_CONFIG_HOME', '').strip()
        if xdg:
            xdg = os.path.expanduser(xdg)
        base = xdg if os.path.isabs(xdg) else os.path.expanduser('~/.config')
        paths.append(os.path.join(base, 'BoronCode', 'config.json'))
        # Older AppImage builds stored settings beside the image itself rather
        # than beside sys.executable inside the mounted image. Keep that file
        # as a migration source while new writes follow the selected rule.
        appimage = os.environ.get('APPIMAGE', '').strip()
        if appimage:
            paths.append(os.path.join(os.path.dirname(os.path.realpath(appimage)), 'config.json'))
    return paths


CONFIG_DIR = default_config_dir()
CONFIG_PATH = os.path.join(CONFIG_DIR, 'config.json')
EXECUTABLE_BASENAME = os.path.basename(sys.executable)
DEFAULT_CONFIG['storage_path'] = os.path.realpath(CONFIG_DIR)


def _int_in_range(value, low, high, fallback):
    if isinstance(value, bool):
        return fallback
    try:
        number = int(value)
    except (TypeError, ValueError):
        return fallback
    return max(low, min(high, number))


def _is_filesystem_root(path):
    path = os.path.abspath(path)
    if os.path.dirname(path) == path:
        return True
    drive, tail = os.path.splitdrive(path)
    return bool(drive and tail in (os.sep, '/', '\\'))


def validate_storage_path(value):
    """Canonicalize a usable workspace directory; refuse roots/non-writable paths."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError('Choose a non-empty absolute folder path.')
    if not os.path.isabs(os.path.expanduser(value.strip())):
        raise ValueError('Storage path must be an absolute folder path.')
    candidate = os.path.realpath(os.path.abspath(os.path.expanduser(value.strip())))
    if not os.path.isdir(candidate):
        raise ValueError('The selected storage folder does not exist or is not a directory.')
    if _is_filesystem_root(candidate):
        raise ValueError('Filesystem and drive roots cannot be used as the storage folder.')
    if not _is_writable_dir(candidate):
        raise ValueError('The selected storage folder is not writable.')
    return candidate


def _legacy_theme(value):
    if not isinstance(value, str):
        return value
    legacy_map = {
        'theme-dark': 'dark',
        'theme-light': 'light',
        'theme-amoled': 'amoled',
    }
    return legacy_map.get(value, value)


def _validate(raw, config_dir=None):
    """Return exact flat-schema settings, migrating compatible legacy values."""
    data = raw if isinstance(raw, dict) else {}
    base_dir = os.path.realpath(config_dir or CONFIG_DIR)
    legacy_font = data.get('fontSettings') if isinstance(data.get('fontSettings'), dict) else {}

    storage_value = data.get('storage_path')
    if storage_value is None:
        storage_value = data.get('workspaceRoot', base_dir)
    try:
        storage_path = validate_storage_path(storage_value)
    except (OSError, ValueError):
        storage_path = base_dir

    theme_value = _legacy_theme(data.get('theme', 'dark'))
    theme = theme_value if isinstance(theme_value, str) and theme_value in THEME_VALUES else 'dark'
    font_size = _int_in_range(
        data.get('font_size', legacy_font.get('fontSize', 15)), 8, 72, 15)
    bold_value = data.get('bold', legacy_font.get('bold', False))
    bold = bold_value if isinstance(bold_value, bool) else False

    return {
        'storage_path': storage_path,
        'theme': theme,
        'font_size': font_size,
        'bold': bold,
    }


def _write(path, config):
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.config-', suffix='.json', dir=parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(config, f, indent=2, ensure_ascii=False)
            f.write('\n')
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def _ensure_writable_config_dir(path):
    """Create and verify the sidecar directory before the app starts."""
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    if not _is_writable_dir(parent):
        raise OSError('directory is not writable')


def _load_legacy_config(target_path):
    """Return a validated legacy config, or None if no usable file exists."""
    target = os.path.normcase(os.path.abspath(target_path))
    for candidate in _legacy_config_paths():
        candidate = os.path.abspath(candidate)
        if os.path.normcase(candidate) == target or not os.path.isfile(candidate):
            continue
        try:
            with open(candidate, 'r', encoding='utf-8') as f:
                raw = json.load(f)
        except (ValueError, UnicodeDecodeError):
            continue
        except OSError as error:
            raise ConfigPathError(
                f'Cannot read existing Boron Code settings at {candidate}: {error}'
            ) from error
        if isinstance(raw, dict):
            return _validate(raw, os.path.dirname(os.path.abspath(target_path)))
    return None


def load_config(path=None):
    """Read (and generate if missing) config.json, returning effective settings."""
    path = os.path.abspath(path or CONFIG_PATH)
    with _LOCK:
        try:
            _ensure_writable_config_dir(path)
            if not os.path.isfile(path):
                config = _load_legacy_config(path) or _validate({}, os.path.dirname(path))
                _write(path, config)
                return config
            with open(path, 'r', encoding='utf-8') as f:
                raw = json.load(f)
            config = _validate(raw, os.path.dirname(path))
            # Rewrite when the file was missing keys or had invalid values so
            # what the user sees in config.json stays accurate.
            if raw != config:
                _write(path, config)
            return config
        except (json.JSONDecodeError, UnicodeDecodeError):
            # Recover malformed JSON to defaults without blocking launch.
            config = _validate({}, os.path.dirname(path))
            try:
                _write(path, config)
            except OSError as error:
                raise ConfigPathError(
                    f'Cannot repair Boron Code settings at {path}: {error}'
                ) from error
            return config
        except OSError as error:
            raise ConfigPathError(
                f'Boron Code cannot read or update its sidecar settings file at {path}. '
                'Ensure the app folder and config.json are accessible and writable; move the app '
                f'to a writable folder and relaunch. Details: {error}'
            ) from error


def save_config(patch, path=None):
    """Merge recognized flat keys into config.json, then normalize the result."""
    path = path or CONFIG_PATH
    with _LOCK:
        current = load_config(path)
        merged = {key: (value.copy() if isinstance(value, dict) else value)
                  for key, value in current.items()}
        if isinstance(patch, dict):
            for key, value in patch.items():
                if key in DEFAULT_CONFIG:
                    merged[key] = value
        config = _validate(merged, os.path.dirname(os.path.abspath(path)))
        _write(path, config)
        return config
