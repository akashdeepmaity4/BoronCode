"""Regression tests for portable config, storage selection, and tree filtering.

Run from the repository root with the project's Python interpreter:
    python reg-tests/test-config.py
"""
from __future__ import annotations

import json
import ntpath
import os
import posixpath
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import app as appmod  # noqa: E402
from app import config as configmod  # noqa: E402
import launcher as launchermod  # noqa: E402


class ConfigRegressionTests(unittest.TestCase):
    def test_primary_config_locations_by_os_and_launch_mode(self):
        launcher_dir = os.path.dirname(os.path.realpath(os.path.join(os.path.dirname(configmod.__file__), '..', 'launcher.py')))
        with patch.object(configmod.sys, 'frozen', False, create=True):
            with patch.object(configmod, 'OS_KIND', 'win32'):
                self.assertEqual(configmod._primary_config_dir(), launcher_dir)

        with (
            patch.object(configmod.os, 'path', ntpath),
            patch.object(configmod, 'OS_KIND', 'win32'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', r'C:\Portable\CustomName.exe'),
        ):
            self.assertEqual(configmod._primary_config_dir(), r'C:\Portable')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'linux'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/opt/custom-app/bin/launch'),
            patch.dict(os.environ, {'APPIMAGE': '/some/other/image.AppImage'}),
        ):
            self.assertEqual(configmod._primary_config_dir(), '/opt/custom-app/bin')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'darwin'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/Applications/Boron.app/Contents/MacOS/renamed-binary'),
        ):
            self.assertEqual(configmod._primary_config_dir(), '/Applications')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'darwin'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/opt/portable/boron'),
        ):
            self.assertEqual(configmod._primary_config_dir(), '/opt/portable')

    def test_user_config_fallback_by_os(self):
        with (
            patch.object(configmod.os, 'path', ntpath),
            patch.object(configmod, 'OS_KIND', 'win32'),
            patch.dict(os.environ, {'APPDATA': r'C:\Users\Tester\AppData\Roaming'}),
        ):
            self.assertEqual(configmod._user_config_dir(), r'C:\Users\Tester\AppData\Roaming')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'linux'),
            patch.dict(os.environ, {'HOME': '/home/test', 'XDG_CONFIG_HOME': '/mnt/usercfg'}),
        ):
            self.assertEqual(configmod._user_config_dir(), '/mnt/usercfg')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'linux'),
            patch.dict(os.environ, {'HOME': '/home/test', 'XDG_CONFIG_HOME': ''}),
        ):
            self.assertEqual(configmod._user_config_dir(), '/home/test/.config')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'darwin'),
            patch.dict(os.environ, {'HOME': '/Users/test'}),
        ):
            self.assertEqual(configmod._user_config_dir(), '/Users/test/Library/Application Support')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod, 'OS_KIND', 'linux'),
            patch.dict(os.environ, {
                'HOME': '/home/test',
                'XDG_CONFIG_HOME': '/home/test/.config',
                'APPIMAGE': '/home/test/Apps/Boron.AppImage',
            }),
        ):
            legacy = configmod._legacy_config_paths()
            self.assertIn('/home/test/Apps/config.json', legacy)

    def test_read_only_primary_uses_os_fallback_and_migrates_existing_sidecar(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-fallback-') as temp:
            primary = os.path.join(temp, 'readonly-app')
            fallback = os.path.join(temp, 'user-config')
            os.makedirs(primary)
            primary_config = os.path.join(primary, 'config.json')
            with open(primary_config, 'w', encoding='utf-8') as stream:
                json.dump({'theme': 'light', 'font_size': 22}, stream)

            def writable(path):
                return os.path.abspath(path) == os.path.abspath(fallback)

            with (
                patch.object(configmod, '_primary_config_dir', return_value=primary),
                patch.object(configmod, '_user_config_dir', return_value=fallback),
                patch.object(configmod, '_is_writable_dir', side_effect=writable),
            ):
                self.assertEqual(configmod.default_config_dir(), os.path.realpath(fallback))

            with (
                patch.object(configmod, 'PRIMARY_CONFIG_DIR', primary),
                patch.object(configmod, '_legacy_config_paths', return_value=[primary_config]),
            ):
                loaded = configmod.load_config(os.path.join(fallback, 'config.json'))

            self.assertEqual(loaded, {
                'storage_path': os.path.realpath(fallback),
                'theme': 'light',
                'font_size': 22,
                'bold': False,
            })
            with open(os.path.join(fallback, 'config.json'), encoding='utf-8') as stream:
                saved = json.load(stream)
            self.assertEqual(set(saved), {'storage_path', 'theme', 'font_size', 'bold'})

    def test_missing_config_generates_exact_defaults_in_its_folder(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-default-') as temp:
            path = os.path.join(temp, 'config.json')
            with patch.object(configmod, '_legacy_config_paths', return_value=[]):
                loaded = configmod.load_config(path)
            expected = {
                'storage_path': os.path.realpath(temp),
                'theme': 'dark',
                'font_size': 15,
                'bold': False,
            }
            self.assertEqual(loaded, expected)
            with open(path, encoding='utf-8') as stream:
                self.assertEqual(json.load(stream), expected)

    def test_legacy_schema_migrates_to_flat_keys_and_partial_file_gets_defaults(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-migrate-') as temp:
            workspace = os.path.join(temp, 'workspace')
            os.makedirs(workspace)
            path = os.path.join(temp, 'config.json')
            with open(path, 'w', encoding='utf-8') as stream:
                json.dump({
                    'workspaceRoot': workspace,
                    'theme': 'theme-light',
                    'fontSettings': {'fontSize': 23, 'bold': True, 'italic': True},
                    'syntaxColors': {'keyword': '#123456'},
                    'unknown': 'drop me',
                }, stream)
            loaded = configmod.load_config(path)
            self.assertEqual(loaded, {
                'storage_path': os.path.realpath(workspace),
                'theme': 'light',
                'font_size': 23,
                'bold': True,
            })
            self.assertEqual(set(loaded), {'storage_path', 'theme', 'font_size', 'bold'})

            with open(path, 'w', encoding='utf-8') as stream:
                json.dump({'theme': 'amoled'}, stream)
            partial = configmod.load_config(path)
            self.assertEqual(partial, {
                'storage_path': os.path.realpath(temp),
                'theme': 'amoled',
                'font_size': 15,
                'bold': False,
            })

    def test_bad_values_are_clamped_and_invalid_paths_default_to_config_folder(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-invalid-') as temp:
            path = os.path.join(temp, 'config.json')
            with open(path, 'w', encoding='utf-8') as stream:
                json.dump({
                    'storage_path': os.path.join(temp, 'missing'),
                    'theme': ['not', 'hashable'],
                    'font_size': 200,
                    'bold': 'yes',
                    'workspaceRoot': '/tmp/legacy-should-not-win-over-invalid-new-key',
                    'extra': True,
                }, stream)
            loaded = configmod.load_config(path)
            self.assertEqual(loaded, {
                'storage_path': os.path.realpath(temp),
                'theme': 'dark',
                'font_size': 72,
                'bold': False,
            })

    def test_storage_path_rejects_relative_root_and_unwritable_paths(self):
        with tempfile.TemporaryDirectory(prefix='boron-storage-path-') as temp:
            with self.assertRaisesRegex(ValueError, 'absolute'):
                configmod.validate_storage_path('relative/path')
            with (
                patch.object(configmod, 'OS_KIND', 'linux'),
                patch.object(configmod.os, 'path', posixpath),
            ):
                with self.assertRaisesRegex(ValueError, 'roots'):
                    configmod.validate_storage_path('/')
            with patch.object(configmod, '_is_writable_dir', return_value=False):
                with self.assertRaisesRegex(ValueError, 'not writable'):
                    configmod.validate_storage_path(temp)

    def test_corrupt_json_is_repaired_to_defaults(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-corrupt-') as temp:
            path = os.path.join(temp, 'config.json')
            with open(path, 'wb') as stream:
                stream.write(b'{bad json')
            with patch.object(configmod, '_legacy_config_paths', return_value=[]):
                loaded = configmod.load_config(path)
            self.assertEqual(loaded['storage_path'], os.path.realpath(temp))
            self.assertEqual(loaded['theme'], 'dark')
            self.assertEqual(loaded['font_size'], 15)
            self.assertFalse(loaded['bold'])

    def test_config_api_persists_storage_and_notifies_watcher(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-api-') as temp:
            config_path = os.path.join(temp, 'sidecar', 'config.json')
            workspace = os.path.join(temp, 'picked-workspace')
            os.makedirs(workspace)
            old_path = configmod.CONFIG_PATH
            old_app_path = appmod.CONFIG_PATH
            old_config = appmod.CONFIG
            old_root = appmod.WORKSPACE_ROOT
            configmod.CONFIG_PATH = config_path
            appmod.CONFIG_PATH = config_path
            appmod.CONFIG = configmod._validate(configmod.DEFAULT_CONFIG, os.path.dirname(config_path))
            appmod.WORKSPACE_ROOT = appmod.CONFIG['storage_path']
            try:
                client = appmod.app.test_client()
                page = client.get('/')
                self.assertEqual(page.status_code, 200)
                page_text = page.get_data(as_text=True)
                for marker in ('configStoragePathInput', '__BORON_EXECUTABLE_NAME__', '__BORON_OS_KIND__'):
                    self.assertIn(marker, page_text)

                with patch.object(appmod.workspace_watcher, 'start') as watcher_start:
                    response = client.post('/config', json={'storage_path': workspace})
                    self.assertEqual(response.status_code, 200)
                    data = response.get_json()
                    self.assertEqual(data['config']['storage_path'], os.path.realpath(workspace))
                    self.assertEqual(data['storage_path'], os.path.realpath(workspace))
                    self.assertTrue(data['rootChanged'])
                    watcher_start.assert_called_with(os.path.realpath(workspace))

                invalid = client.post('/config', json={'storage_path': os.path.abspath(os.sep)})
                self.assertEqual(invalid.status_code, 400)
                relative = client.post('/config', json={'storage_path': 'relative-folder'})
                self.assertEqual(relative.status_code, 400)

                on_disk = client.get('/config').get_json()['config']
                self.assertEqual(on_disk['storage_path'], os.path.realpath(workspace))
                self.assertEqual(set(on_disk), {'storage_path', 'theme', 'font_size', 'bold'})
            finally:
                configmod.CONFIG_PATH = old_path
                appmod.CONFIG_PATH = old_app_path
                appmod.CONFIG = old_config
                appmod.WORKSPACE_ROOT = old_root

    def test_workspace_listing_hides_config_executable_and_git_and_returns_metadata(self):
        with tempfile.TemporaryDirectory(prefix='boron-tree-filter-') as temp:
            config_file = os.path.join(temp, 'config.json')
            exe_file = os.path.join(temp, 'Boron.exe')
            other_exe = os.path.join(temp, 'other.EXE')
            git_dir = os.path.join(temp, '.git')
            gitignore_file = os.path.join(temp, '.gitignore')
            visible_file = os.path.join(temp, 'notes.txt')
            for path in (config_file, exe_file, other_exe, gitignore_file, visible_file):
                with open(path, 'w', encoding='utf-8') as stream:
                    stream.write('data')
            os.mkdir(git_dir)
            old_root = appmod.WORKSPACE_ROOT
            old_exe_name = appmod.EXECUTABLE_BASENAME
            old_os_kind = appmod.OS_KIND
            old_config_os_kind = configmod.OS_KIND
            try:
                appmod.WORKSPACE_ROOT = temp
                appmod.EXECUTABLE_BASENAME = 'Boron.exe'
                appmod.OS_KIND = 'win32'
                configmod.OS_KIND = 'win32'
                client = appmod.app.test_client()
                response = client.get('/list-workspace')
                self.assertEqual(response.status_code, 200)
                entries = response.get_json()['entries']
                self.assertEqual([entry['name'] for entry in entries], ['.gitignore', 'notes.txt'])
                self.assertTrue(all(entry['is_executable'] is False for entry in entries))
                self.assertTrue(appmod.should_hide_tree_item('CONFIG.JSON', config_file))
                self.assertTrue(appmod.should_hide_tree_item('boron.EXE', exe_file))
                self.assertTrue(appmod.should_hide_tree_item('other.EXE', other_exe))
                self.assertTrue(appmod.should_hide_tree_item('.git', git_dir))
                self.assertFalse(appmod.should_hide_tree_item('.gitignore', gitignore_file))
            finally:
                appmod.WORKSPACE_ROOT = old_root
                appmod.EXECUTABLE_BASENAME = old_exe_name
                appmod.OS_KIND = old_os_kind
                configmod.OS_KIND = old_config_os_kind

    def test_desktop_folder_tree_applies_host_filter_before_returning_nodes(self):
        with tempfile.TemporaryDirectory(prefix='boron-desktop-tree-') as temp:
            for name in ('config.json', 'Boron.exe', 'other.EXE', '.gitignore', 'notes.txt'):
                with open(os.path.join(temp, name), 'w', encoding='utf-8') as stream:
                    stream.write('data')
            os.mkdir(os.path.join(temp, '.git'))
            old_exe_name = appmod.EXECUTABLE_BASENAME
            old_os_kind = appmod.OS_KIND
            try:
                appmod.EXECUTABLE_BASENAME = 'Boron.exe'
                appmod.OS_KIND = 'win32'
                tree = launchermod.DesktopFileApi()._folder_tree(temp)['tree']
                self.assertEqual(set(tree), {'.gitignore', 'notes.txt'})
                self.assertFalse(tree['notes.txt']['__is_executable__'])
                self.assertTrue(appmod.is_executable_path(os.path.join(temp, 'other.EXE')))
            finally:
                appmod.EXECUTABLE_BASENAME = old_exe_name
                appmod.OS_KIND = old_os_kind

    def test_posix_executable_metadata_uses_host_execute_permission(self):
        with tempfile.TemporaryDirectory(prefix='boron-executable-') as temp:
            executable = os.path.join(temp, 'tool.sh')
            regular = os.path.join(temp, 'script.py')
            for path in (executable, regular):
                with open(path, 'w', encoding='utf-8') as stream:
                    stream.write('#!/bin/sh\n')
            os.chmod(executable, 0o755)
            os.chmod(regular, 0o644)
            with (
                patch.object(appmod, 'OS_KIND', 'linux'),
                patch.object(appmod.os, 'access', side_effect=lambda path, mode: path == executable),
            ):
                self.assertTrue(appmod.is_executable_path(executable))
                self.assertFalse(appmod.is_executable_path(regular))
                self.assertTrue(appmod.should_hide_tree_item('tool.sh', executable))
                self.assertFalse(appmod.should_hide_tree_item('script.py', regular))


if __name__ == '__main__':
    unittest.main(verbosity=2)
