"""
Native filesystem watching for the Boron Code workspace.

Uses watchdog's platform observer (ReadDirectoryChangesW on Windows,
FSEvents on macOS, inotify on Linux) instead of polling the directory
tree. Only one workspace is watched at a time; starting a new workspace
stops the previous observer, and :meth:`WorkspaceFileWatcher.stop`
releases it so no file handles or threads are leaked when the workspace
closes or the process exits.

Events are normalized to workspace-relative POSIX paths, heavy/noisy
directories are ignored, and rapid bursts are debounced into a single
batch so bulk operations (``git checkout``, multi-file deletes) do not
flood subscribers. If watchdog is not installed the watcher degrades
gracefully: ``available`` is False and no polling fallback is used.
"""

import os
import queue
import threading
import time

try:  # watchdog is optional at import time so the app still starts.
    from watchdog.events import FileSystemEventHandler
    from watchdog.observers import Observer
except Exception:  # pragma: no cover - exercised only without watchdog
    FileSystemEventHandler = object
    Observer = None


IGNORED_DIR_NAMES = frozenset({
    '.git',
    'node_modules',
    'dist',
    'build',
    '__pycache__',
    '.venv',
    'venv',
    '.mypy_cache',
    '.pytest_cache',
    '.tox',
    '.eggs',
    'target',
    '.next',
    '.cache',
})

DEFAULT_DEBOUNCE_SECONDS = 0.075


def normalize_path(path):
    """Return *path* with forward slashes and no trailing slash."""
    if path is None:
        return ''
    normalized = str(path).replace('\\', '/')
    if normalized not in ('/', ''):
        normalized = normalized.rstrip('/')
    return normalized


def _native_abs(path, root=None):
    text = str(path)
    if not os.path.isabs(text) and root:
        text = os.path.join(root, text)
    return os.path.normpath(os.path.abspath(text))


def _path_key(path):
    """Comparison key: separator- and (on Windows) case-insensitive."""
    normalized = normalize_path(path)
    if os.name == 'nt':
        normalized = normalized.lower()
    return normalized


def _relative_posix(abs_path, root):
    """POSIX path of *abs_path* relative to *root*, or None if outside."""
    if not root:
        return None
    relative = os.path.relpath(abs_path, root)
    if relative == '.':
        return ''
    if relative == '..' or relative.startswith('..' + os.sep):
        return None
    return normalize_path(relative)


def is_ignored_path(path, root=None):
    """True if any component of *path* (relative to *root*) is ignored."""
    if root:
        relative = _relative_posix(_native_abs(path, root), _native_abs(root))
        if relative is None:
            return True
        candidate = relative
    else:
        candidate = normalize_path(path)
    parts = [part for part in candidate.split('/') if part not in ('', '.')]
    return any(part.lower() in IGNORED_DIR_NAMES for part in parts)


class _WatchdogEventHandler(FileSystemEventHandler):
    """Translate watchdog events into :class:`WorkspaceFileWatcher` calls."""

    def __init__(self, watcher, generation):
        super().__init__()
        self._watcher = watcher
        self._generation = generation

    def on_any_event(self, event):
        # Content modifications do not change the tree structure; the
        # editor's own writes would otherwise echo straight back here.
        if event.event_type == 'modified':
            return
        self._watcher.handle_event(
            event.event_type,
            event.src_path,
            getattr(event, 'dest_path', None),
            bool(getattr(event, 'is_directory', getattr(event, 'is_dir', False))),
            generation=self._generation,
        )


class WorkspaceFileWatcher:
    """Watch one workspace directory and publish debounced event batches."""

    def __init__(self, debounce_seconds=DEFAULT_DEBOUNCE_SECONDS):
        self._debounce_seconds = debounce_seconds
        self._lock = threading.Lock()
        self._lifecycle_lock = threading.Lock()
        self._subscribers = set()
        self._pending = {}
        self._timer = None
        self._observer = None
        self._root = None
        self._generation = 0

    # -- introspection -------------------------------------------------
    @property
    def available(self):
        return Observer is not None

    @property
    def root(self):
        with self._lock:
            return self._root

    @property
    def is_watching(self):
        with self._lock:
            observer = self._observer
            root = self._root
        return bool(root and observer is not None and observer.is_alive())

    def status(self):
        return {
            'watching': self.is_watching,
            'available': self.available,
            'root': self.root,
        }

    # -- subscriptions ---------------------------------------------------
    def subscribe(self):
        events_queue = queue.Queue()
        with self._lock:
            self._subscribers.add(events_queue)
        return events_queue

    def unsubscribe(self, events_queue):
        with self._lock:
            self._subscribers.discard(events_queue)

    # -- lifecycle ---------------------------------------------------------
    def start(self, root):
        """Start watching *root*, replacing any previously watched root."""
        root_abs = _native_abs(root)
        if Observer is None or not os.path.isdir(root_abs):
            with self._lock:
                self._root = root_abs if os.path.isdir(root_abs) else self._root
            result = self.status()
            result['status'] = 'success'
            result['watching'] = False
            return result

        with self._lifecycle_lock:
            with self._lock:
                if (
                    self._observer is not None
                    and self._observer.is_alive()
                    and self._root is not None
                    and _path_key(self._root) == _path_key(root_abs)
                ):
                    result = self.status()
                    result['status'] = 'success'
                    return result
                self._generation += 1
                generation = self._generation
                old_observer = self._observer
                self._observer = None
                self._root = root_abs
                self._discard_pending_locked()

            if old_observer is not None:
                old_observer.stop()
                old_observer.join(timeout=2)

            observer = Observer()
            observer.schedule(
                _WatchdogEventHandler(self, generation), root_abs, recursive=True
            )
            observer.start()
            with self._lock:
                self._observer = observer

        result = self.status()
        result['status'] = 'success'
        return result

    def stop(self):
        """Stop the observer, cancel any pending batch, and release the root."""
        with self._lifecycle_lock:
            with self._lock:
                self._generation += 1
                old_observer = self._observer
                self._observer = None
                self._root = None
                self._discard_pending_locked()
        if old_observer is not None:
            old_observer.stop()
            old_observer.join(timeout=2)

    close = stop

    def _discard_pending_locked(self):
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        self._pending.clear()

    # -- event ingestion -----------------------------------------------------
    def handle_event(self, event_type, src_path, dest_path=None, is_dir=False, generation=None):
        """Queue one filesystem event. Also used directly by unit tests."""
        kind = str(event_type or '').strip().lower()
        for prefix in ('file_', 'dir_'):
            if kind.startswith(prefix):
                kind = kind[len(prefix):]
                break
        if kind in ('moved', 'move'):
            kind = 'renamed'
        if kind not in ('created', 'deleted', 'renamed') or not src_path:
            return

        with self._lock:
            if generation is not None and generation != self._generation:
                return
            root = self._root

        src_abs = _native_abs(src_path, root)
        dest_abs = _native_abs(dest_path, root) if dest_path else None

        if root:
            src_rel = _relative_posix(src_abs, root)
            dest_rel = _relative_posix(dest_abs, root) if dest_abs else None
            if kind == 'renamed':
                # A rename crossing the workspace boundary is a plain
                # deletion (out) or creation (in) from the tree's view.
                if src_rel is not None and dest_rel is None:
                    kind, dest_abs = 'deleted', None
                elif src_rel is None and dest_rel is not None:
                    kind, src_abs, dest_abs = 'created', dest_abs, None
                elif src_rel is None and dest_rel is None:
                    return
            elif src_rel is None:
                return
            if is_ignored_path(src_abs, root):
                return
            if dest_abs and is_ignored_path(dest_abs, root):
                if kind == 'renamed':
                    kind, dest_abs = 'deleted', None
                else:
                    return

        with self._lock:
            if generation is not None and generation != self._generation:
                return
            root = self._root
            if root:
                src_abs = _native_abs(src_path, root)
                dest_abs = _native_abs(dest_path, root) if dest_path else None
            self._coalesce_locked(kind, src_abs, dest_abs, bool(is_dir), src_path, dest_path)
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(self._debounce_seconds, self._flush)
            self._timer.daemon = True
            self._timer.start()

    def _make_event_locked(self, kind, primary_abs, old_abs, is_dir, raw_primary=None):
        root = self._root
        if root:
            rel = _relative_posix(primary_abs, root)
            path = rel if rel is not None else normalize_path(primary_abs)
            old_rel = _relative_posix(old_abs, root) if old_abs else None
            old_path = old_rel if old_rel is not None else (
                normalize_path(old_abs) if old_abs else None
            )
        else:
            path = normalize_path(raw_primary) if raw_primary else normalize_path(primary_abs)
            old_path = normalize_path(old_abs) if old_abs else None
        event = {
            'type': kind,
            'path': path,
            'absolutePath': normalize_path(primary_abs) if root is None else str(primary_abs),
            'name': os.path.basename(str(primary_abs).rstrip('/\\')),
            'isDir': bool(is_dir),
            '_absPath': str(primary_abs),
            '_key': _path_key(primary_abs),
        }
        if kind == 'renamed':
            event['oldPath'] = old_path
            event['oldAbsolutePath'] = str(old_abs) if old_abs else None
            event['_oldKey'] = _path_key(old_abs) if old_abs else None
            event['_oldAbsPath'] = str(old_abs) if old_abs else None
        return event

    def _coalesce_locked(self, kind, src_abs, dest_abs, is_dir, raw_src=None, raw_dest=None):
        pending = self._pending
        if kind == 'created':
            key = _path_key(src_abs)
            existing = pending.get(key)
            if existing is not None and existing['type'] != 'deleted':
                return  # already created/renamed-to in this window
            pending[key] = self._make_event_locked(
                'created', src_abs, None, is_dir, raw_src
            )
            return

        if kind == 'deleted':
            key = _path_key(src_abs)
            existing = pending.get(key)
            if existing is not None and existing['type'] == 'created':
                del pending[key]  # created and deleted inside one window
                return
            if existing is not None and existing['type'] == 'renamed':
                # Renamed in, then deleted: the original path is gone.
                old_abs = existing.get('_oldAbsPath')
                del pending[key]
                if old_abs and _path_key(old_abs) != key:
                    pending[_path_key(old_abs)] = self._make_event_locked(
                        'deleted', old_abs, None, is_dir
                    )
                return
            pending[key] = self._make_event_locked(
                'deleted', src_abs, None, is_dir, raw_src
            )
            return

        # renamed (src_abs -> dest_abs)
        if not dest_abs:
            return
        src_key = _path_key(src_abs)
        dest_key = _path_key(dest_abs)
        if src_key == dest_key:
            # Case-only rename (Windows): keep one explicit renamed event
            # so clients can update the displayed name/path casing.
            existing = pending.get(dest_key)
            if existing is not None and existing['type'] == 'renamed':
                existing.update(self._make_event_locked(
                    'renamed', dest_abs, existing.get('_oldAbsPath'), is_dir, raw_dest
                ))
            elif existing is not None and existing['type'] == 'created':
                existing.update(self._make_event_locked(
                    'created', dest_abs, None, is_dir, raw_dest
                ))
            else:
                pending[dest_key] = self._make_event_locked(
                    'renamed', dest_abs, src_abs, is_dir, raw_dest
                )
            return

        existing_src = pending.get(src_key)
        if existing_src is not None and existing_src['type'] == 'created':
            del pending[src_key]
            pending[dest_key] = self._make_event_locked(
                'created', dest_abs, None, is_dir, raw_dest
            )
            return
        if existing_src is not None and existing_src['type'] == 'renamed':
            old_abs = existing_src.get('_oldAbsPath')
            del pending[src_key]
            if old_abs and _path_key(old_abs) == dest_key:
                return  # renamed away and back inside one window
            pending[dest_key] = self._make_event_locked(
                'renamed', dest_abs, old_abs, is_dir, raw_dest
            )
            return
        pending[dest_key] = self._make_event_locked(
            'renamed', dest_abs, src_abs, is_dir, raw_dest
        )

    # -- publishing ------------------------------------------------------------
    def _expand_created_directory(self, event, batch_by_key):
        """Synthesize created events for a directory moved/copied in whole.

        Only the affected directory is scanned (ignored subtrees pruned);
        this is not a tree poll and never runs on a timer.
        """
        root = self.root
        abs_path = event.get('_absPath') or event.get('absolutePath')
        if not root or not abs_path or not os.path.isdir(abs_path):
            return
        for current, dirs, files in os.walk(abs_path):
            dirs[:] = sorted(
                name for name in dirs if name.lower() not in IGNORED_DIR_NAMES
            )
            for name in list(dirs) + sorted(files):
                child_abs = os.path.join(current, name)
                key = _path_key(child_abs)
                if key in batch_by_key:
                    continue
                rel = _relative_posix(child_abs, root)
                if rel is None:
                    continue
                child = {
                    'type': 'created',
                    'path': rel,
                    'absolutePath': str(child_abs),
                    'name': name,
                    'isDir': os.path.isdir(child_abs),
                }
                batch_by_key[key] = child

    def _flush(self):
        with self._lock:
            pending = list(self._pending.values())
            self._pending.clear()
            self._timer = None
            subscribers = list(self._subscribers)
            root = self._root
        if not pending:
            return

        batch_by_key = {}
        ordered = []
        for event in pending:
            key = event.get('_key') or _path_key(event.get('absolutePath', ''))
            clean = {k: v for k, v in event.items() if not k.startswith('_')}
            batch_by_key[key] = clean
            ordered.append(clean)
            if clean['type'] == 'created' and clean.get('isDir'):
                before = set(batch_by_key)
                self._expand_created_directory(event, batch_by_key)
                for child_key, child in batch_by_key.items():
                    if child_key not in before and child not in ordered:
                        ordered.append(child)

        payload = {'type': 'batch', 'events': ordered, 'root': root, 'timestamp': time.time()}
        for subscriber in subscribers:
            try:
                subscriber.put_nowait(payload)
            except queue.Full:
                pass
