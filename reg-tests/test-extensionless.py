"""
Regression test: extension-less file opening.

Covers:
- first 50 bytes sniff for NUL bytes and non-printable control characters
- explicit warning/refusal for binary extension-less files via /read-file and DesktopFileApi
- plain-text default for valid UTF-8 extension-less files (including dotfiles)
- files with extensions keep their previous read behavior

Run from repo root:
  python reg-tests/test-extensionless.py
"""
from __future__ import annotations

import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import app as appmod  # noqa: E402
import launcher  # noqa: E402


def fail(msg: str) -> None:
    print(f"FAIL: {msg}")
    sys.exit(1)


def ok(msg: str) -> None:
    print(f"ok - {msg}")


def main() -> None:
    td = tempfile.mkdtemp(prefix="boron-extless-")
    real_workspace_root = appmod.WORKSPACE_ROOT
    try:
        appmod.WORKSPACE_ROOT = td
        client = appmod.app.test_client()
        api = launcher.DesktopFileApi()

        def write(name: str, data: bytes) -> str:
            path = os.path.join(td, name)
            with open(path, 'wb') as f:
                f.write(data)
            api._authorize(path)
            return path

        # Direct helper checks.
        if appmod.has_file_extension('Makefile') or not appmod.has_file_extension('notes.txt'):
            fail('has_file_extension misclassified a plain filename')
        if appmod.has_file_extension('.gitignore'):
            fail('dotfiles should be treated as extension-less')
        if not appmod.looks_like_binary(b'hello\x00world'):
            fail('NUL byte was not detected as binary')
        if not appmod.looks_like_binary(b'hello\x01world'):
            fail('C0 control byte was not detected as binary')
        if not appmod.looks_like_binary(b'hello\x7fworld'):
            fail('DEL byte was not detected as binary')
        if not appmod.looks_like_binary('hello\u0085world'.encode('utf-8')):
            fail('C1 control character was not detected as binary')
        if appmod.looks_like_binary('hello\tworld\r\né☃\ufeff'.encode('utf-8')):
            fail('printable UTF-8 text was misclassified as binary')
        ok('binary sniffing detects NUL/control chars and accepts UTF-8 text')

        # Valid extension-less file -> opened as plain text.
        plain = write('Makefile', 'all:\n\techo café\n'.encode('utf-8'))
        res = client.post('/read-file', json={'path': 'Makefile'})
        if res.status_code != 200 or res.get_json()['content'] != 'all:\n\techo café\n':
            fail(f'plain extension-less file failed via /read-file: {res.status_code} {res.get_json()}')
        desktop = api.read_file(plain)
        if desktop.get('status') != 'success' or desktop['content'] != 'all:\n\techo café\n':
            fail(f'plain extension-less file failed via DesktopFileApi: {desktop}')
        ok('valid extension-less file opens as plain text')

        # Dotfile -> plain text.
        write('.gitignore', b'*.pyc\n')
        res = client.post('/read-file', json={'path': '.gitignore'})
        if res.status_code != 200 or res.get_json()['content'] != '*.pyc\n':
            fail('dotfile did not open as plain text')
        ok('dotfile opens as plain text')

        # Binary extension-less files -> explicit warning, refused.
        for label, payload in (
            ('with-nul', b'MZ\x90\x00\x03'),
            ('control', b'plain text\x02more text'),
            ('with-del', b'plain text\x7fmore text'),
            ('png-header', b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'),
        ):
            path = write(label, payload)
            res = client.post('/read-file', json={'path': label})
            body = res.get_json()
            if res.status_code != 400 or not body.get('binary') or 'binary content detected' not in body.get('message', ''):
                fail(f'{label}: /read-file did not refuse binary file: {res.status_code} {body}')
            desktop = api.read_file(path)
            if desktop.get('status') != 'error' or not desktop.get('binary'):
                fail(f'{label}: DesktopFileApi did not refuse binary file: {desktop}')
        ok('binary extension-less files are refused with an explicit warning')

        # Binary after the first 50 bytes is outside the sniff window.
        tail_binary = b'hello text\n' + b' ' * 100 + b'\x00\x01'
        write('late-binary', tail_binary)
        res = client.post('/read-file', json={'path': 'late-binary'})
        if res.status_code != 200 or res.get_json()['content'] != tail_binary.decode('utf-8'):
            fail(f'file with binary past 50 bytes should open as plain text: {res.status_code}')
        ok('only the first 50 bytes are inspected')

        # Files with an extension are unchanged (no extension-less refusal).
        write('binary.bin', b'\x00\x01\x02')
        res = client.post('/read-file', json={'path': 'binary.bin'})
        if res.status_code == 400 and res.get_json().get('binary'):
            fail('extension-less refusal should not apply to files with extensions')
        ok('files with extensions keep existing behavior')
    finally:
        appmod.WORKSPACE_ROOT = real_workspace_root


if __name__ == '__main__':
    main()
