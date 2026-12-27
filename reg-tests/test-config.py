"""Regression coverage for sidecar settings paths, loading, and HTTP/UI flow.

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


class ConfigRegressionTests(unittest.TestCase):
    def test_source_and_frozen_sidecar_directory_resolution(self):
        launcher = os.path.realpath(os.path.join(os.path.dirname(configmod.__file__), '..', 'launcher.py'))
        with patch.object(configmod.sys, 'frozen', False, create=True):
            self.assertEqual(configmod.default_config_dir(), os.path.dirname(launcher))

        with (
            patch.object(configmod.os, 'path', ntpath),
            patch.object(configmod.sys, 'platform', 'win32'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', r'C:\Portable\BoronCode.exe'),
        ):
            self.assertEqual(configmod.default_config_dir(), r'C:\Portable')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'linux'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/tmp/.mount-boron/usr/bin/python'),
            patch.dict(os.environ, {'APPIMAGE': '/home/test/Apps/BoronCode.AppImage'}),
        ):
            self.assertEqual(configmod.default_config_dir(), '/home/test/Apps')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'linux'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/opt/boron/bin/boron'),
            patch.dict(os.environ, {'APPIMAGE': ''}),
        ):
            self.assertEqual(configmod.default_config_dir(), '/opt/boron/bin')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'darwin'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/Applications/Boron.app/Contents/MacOS/Boron'),
        ):
            self.assertEqual(configmod.default_config_dir(), '/Applications')

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'darwin'),
            patch.object(configmod.sys, 'frozen', True, create=True),
            patch.object(configmod.sys, 'executable', '/opt/Boron/bin/boron'),
        ):
            self.assertEqual(configmod.default_config_dir(), '/opt/Boron/bin')

    def test_legacy_platform_path_resolution(self):
        with (
            patch.object(configmod.os, 'path', ntpath),
            patch.object(configmod.sys, 'platform', 'win32'),
            patch.dict(os.environ, {'APPDATA': r'C:\Users\Tester\AppData\Roaming'}),
        ):
            self.assertEqual(
                configmod._legacy_config_paths(),
                [r'C:\Users\Tester\AppData\Roaming\BoronCode\config.json'],
            )

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'linux'),
            patch.dict(os.environ, {'HOME': '/home/test', 'XDG_CONFIG_HOME': '/home/test/.custom-config'}),
        ):
            self.assertEqual(
                configmod._legacy_config_paths(),
                ['/home/test/.custom-config/BoronCode/config.json'],
            )

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'linux'),
            patch.dict(os.environ, {'HOME': '/home/test', 'XDG_CONFIG_HOME': ''}),
        ):
            self.assertEqual(
                configmod._legacy_config_paths(),
                ['/home/test/.config/BoronCode/config.json'],
            )

        with (
            patch.object(configmod.os, 'path', posixpath),
            patch.object(configmod.sys, 'platform', 'darwin'),
            patch.dict(os.environ, {'HOME': '/Users/test'}),
        ):
            self.assertEqual(
                configmod._legacy_config_paths(),
                ['/Users/test/Library/Application Support/BoronCode/config.json'],
            )

    def test_missing_sidecar_creates_defaults(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-default-') as temp:
            path = os.path.join(temp, 'portable', 'config.json')
            with patch.object(configmod, '_legacy_config_paths', return_value=[]):
                loaded = configmod.load_config(path)
            self.assertEqual(loaded, configmod.DEFAULT_CONFIG)
            with open(path, 'r', encoding='utf-8') as stream:
                self.assertEqual(json.load(stream), configmod.DEFAULT_CONFIG)

    def test_legacy_config_migrates_once_and_sidecar_wins(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-migrate-') as temp:
            sidecar = os.path.join(temp, 'portable', 'config.json')
            legacy = os.path.join(temp, 'old-settings', 'config.json')
            os.makedirs(os.path.dirname(legacy))
            with open(legacy, 'w', encoding='utf-8') as stream:
                json.dump({'theme': 'theme-light', 'sidebarWidth': 375}, stream)

            with patch.object(configmod, '_legacy_config_paths', return_value=[legacy]):
                migrated = configmod.load_config(sidecar)
                self.assertEqual(migrated['theme'], 'theme-light')
                self.assertEqual(migrated['sidebarWidth'], 375)

                with open(legacy, 'w', encoding='utf-8') as stream:
                    json.dump({'theme': 'theme-amoled'}, stream)
                loaded_again = configmod.load_config(sidecar)

            self.assertEqual(loaded_again['theme'], 'theme-light')
            self.assertTrue(os.path.isfile(sidecar))

    def test_syntax_color_map_can_be_replaced_and_cleared(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-colors-') as temp:
            path = os.path.join(temp, 'config.json')
            with patch.object(configmod, '_legacy_config_paths', return_value=[]):
                configmod.load_config(path)
                first = configmod.save_config({'syntaxColors': {'keyword': '#123456'}}, path)
                self.assertEqual(first['syntaxColors'], {'keyword': '#123456'})
                replaced = configmod.save_config({'syntaxColors': {'comment': '#abcdef'}}, path)
                self.assertEqual(replaced['syntaxColors'], {'comment': '#abcdef'})
                cleared = configmod.save_config({'syntaxColors': {}}, path)
                self.assertEqual(cleared['syntaxColors'], {})

    def test_partial_invalid_and_unknown_values_are_normalized(self):
        raw = {
            'theme': 'not-a-theme',
            'syntaxColors': {'keyword': '#ABCDEF', 'comment': 'not-a-color', 'unknownToken': '#123456'},
            'fontSettings': {'fontSize': 99, 'bold': True, 'italic': 'yes'},
            'sidebarWidth': 2,
            'workspaceRoot': '/path/that/does/not/exist',
            'unexpectedKey': 'discard me',
        }
        expected = {
            'theme': 'theme-dark',
            'syntaxColors': {'keyword': '#abcdef'},
            'fontSettings': {'fontSize': 72, 'bold': True, 'italic': False},
            'sidebarWidth': 160,
            'workspaceRoot': '',
        }
        with tempfile.TemporaryDirectory(prefix='boron-config-normalize-') as temp:
            path = os.path.join(temp, 'config.json')
            with open(path, 'w', encoding='utf-8') as stream:
                json.dump(raw, stream)
            loaded = configmod.load_config(path)
            self.assertEqual(loaded, expected)
            with open(path, 'r', encoding='utf-8') as stream:
                self.assertEqual(json.load(stream), expected)

    def test_numeric_settings_clamp_at_both_ends_and_reject_booleans(self):
        cases = (
            ({'fontSettings': {'fontSize': 1}}, 8, 240),
            ({'fontSettings': {'fontSize': 100}}, 72, 240),
            ({'fontSettings': {'fontSize': True}}, 14, 240),
            ({'sidebarWidth': 1}, 14, 160),
            ({'sidebarWidth': 1000}, 14, 800),
            ({'sidebarWidth': False}, 14, 240),
        )
        for patch_data, expected_font_size, expected_sidebar_width in cases:
            with self.subTest(patch=patch_data):
                normalized = configmod._validate(patch_data)
                self.assertEqual(normalized['fontSettings']['fontSize'], expected_font_size)
                self.assertEqual(normalized['sidebarWidth'], expected_sidebar_width)

    def test_corrupt_json_and_bad_encoding_recover_to_defaults(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-recovery-') as temp:
            for name, content in (
                ('broken-json.json', b'{broken'),
                ('bad-encoding.json', b'\xff\xfe\xff'),
            ):
                path = os.path.join(temp, name)
                with open(path, 'wb') as stream:
                    stream.write(content)
                self.assertEqual(configmod.load_config(path), configmod.DEFAULT_CONFIG)
                with open(path, 'r', encoding='utf-8') as stream:
                    self.assertEqual(json.load(stream), configmod.DEFAULT_CONFIG)

    def test_unwritable_sidecar_fails_even_if_file_exists(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-unwritable-') as temp:
            path = os.path.join(temp, 'config.json')
            with open(path, 'w', encoding='utf-8') as stream:
                json.dump(configmod.DEFAULT_CONFIG, stream)
            with patch.object(configmod, '_is_writable_dir', return_value=False):
                with self.assertRaisesRegex(configmod.ConfigPathError, 'move the app'):
                    configmod.load_config(path)

            blocked_parent = os.path.join(temp, 'regular-file')
            with open(blocked_parent, 'w', encoding='utf-8') as stream:
                stream.write('not a directory')
            with self.assertRaises(configmod.ConfigPathError):
                configmod.load_config(os.path.join(blocked_parent, 'config.json'))

    def test_config_http_routes_and_rendered_settings_form(self):
        with tempfile.TemporaryDirectory(prefix='boron-config-http-') as temp:
            config_path = os.path.join(temp, 'sidecar', 'config.json')
            workspace = os.path.join(temp, 'workspace')
            os.makedirs(workspace)

            old_path = configmod.CONFIG_PATH
            old_app_path = appmod.CONFIG_PATH
            old_config = appmod.CONFIG
            old_root = appmod.WORKSPACE_ROOT
            configmod.CONFIG_PATH = config_path
            appmod.CONFIG_PATH = config_path
            appmod.CONFIG = configmod._validate(configmod.DEFAULT_CONFIG)
            appmod.WORKSPACE_ROOT = appmod.DEFAULT_WORKSPACE_ROOT
            try:
                with patch.object(appmod.workspace_watcher, 'start') as watcher_start:
                    client = appmod.app.test_client()

                    page = client.get('/')
                    self.assertEqual(page.status_code, 200)
                    page_text = page.get_data(as_text=True)
                    for marker in (
                        'config-editor-panel', 'configPathText', 'saveConfigFormBtn',
                        'reloadConfigFormBtn', '__BORON_CONFIG__', '__BORON_CONFIG_PATH__',
                    ):
                        self.assertIn(marker, page_text)

                    initial = client.get('/config')
                    self.assertEqual(initial.status_code, 200)
                    self.assertEqual(initial.get_json()['path'], config_path)
                    self.assertEqual(initial.get_json()['config'], configmod.DEFAULT_CONFIG)

                    invalid = client.post('/config', json=['not', 'an object'])
                    self.assertEqual(invalid.status_code, 400)

                    saved = client.post('/config', json={
                        'theme': 'theme-light',
                        'fontSettings': {'fontSize': 22},
                        'syntaxColors': {'keyword': '#AABBCC'},
                    })
                    self.assertEqual(saved.status_code, 200)
                    saved_data = saved.get_json()
                    self.assertEqual(saved_data['status'], 'success')
                    self.assertEqual(saved_data['config']['theme'], 'theme-light')
                    self.assertEqual(saved_data['config']['fontSettings']['fontSize'], 22)
                    self.assertFalse(saved_data['config']['fontSettings']['bold'])
                    self.assertEqual(saved_data['config']['syntaxColors']['keyword'], '#aabbcc')
                    self.assertFalse(saved_data['rootChanged'])

                    cleared = client.post('/config', json={'syntaxColors': {}})
                    self.assertEqual(cleared.status_code, 200)
                    self.assertEqual(cleared.get_json()['config']['syntaxColors'], {})

                    with open(config_path, 'w', encoding='utf-8') as stream:
                        json.dump({
                            'theme': 'theme-amoled',
                            'workspaceRoot': workspace,
                        }, stream)
                    reloaded = client.post('/config/reload')
                    self.assertEqual(reloaded.status_code, 200)
                    reloaded_data = reloaded.get_json()
                    self.assertEqual(reloaded_data['config']['theme'], 'theme-amoled')
                    self.assertEqual(reloaded_data['workspaceRoot'], workspace)
                    self.assertTrue(reloaded_data['rootChanged'])
                    watcher_start.assert_called_with(workspace)

                    saved_to_disk = client.get('/config').get_json()
                    self.assertEqual(saved_to_disk['config']['theme'], 'theme-amoled')
            finally:
                configmod.CONFIG_PATH = old_path
                appmod.CONFIG_PATH = old_app_path
                appmod.CONFIG = old_config
                appmod.WORKSPACE_ROOT = old_root


if __name__ == '__main__':
    unittest.main(verbosity=2)