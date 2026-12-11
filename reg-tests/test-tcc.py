"""
Regression test: C compiler/interpreter workflow (TinyCC/TCC) start to finish.

Covers:
- TinyCC runner discovery (find_tcc_runner / bundled static/vendor/TinyCC/tcc.exe)
- real compile+run workflow via run_c_file() (captures stdout/stderr)
- /run-c-in-terminal endpoint selects TinyCC `-run` command (terminal launch mocked)
- /run-file for .c routes to the terminal C workflow (terminal launch mocked)

Run from repo root:
  python reg-tests/test-tcc.py
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import app as appmod  # noqa: E402


def fail(msg: str) -> None:
    print(f"FAIL: {msg}")
    sys.exit(1)


def ok(msg: str) -> None:
    print(f"ok - {msg}")


def main() -> None:
    td = tempfile.mkdtemp(prefix="boron-creg-")
    real_popen = appmod.popen_terminal
    try:
        src = os.path.join(td, "hello.c")
        with open(src, "w", encoding="utf-8", newline="\n") as f:
            f.write(
                '#include <stdio.h>\n'
                "int main(void) {\n"
                '    printf("BORON_C_OK\n");\n'
                "    return 0;\n"
                "}\n"
            )

        # 1) TCC runner discovery (bundled or system tcc)
        runner = appmod.find_tcc_runner()
        if not runner:
            fail("find_tcc_runner() did not find TinyCC/tcc")
        if not os.path.isfile(runner):
            fail(f"find_tcc_runner() returned non-existent path: {runner}")
        ok(f"tcc runner discovered: {runner}")

        # 2) Real TinyCC execution (actual compiler/interpreter workflow)
        proc = subprocess.run(
            [runner, "-run", src],
            capture_output=True,
            text=True,
            timeout=30,
            shell=False,
        )
        out = (proc.stdout or "") + (proc.stderr or "")
        if proc.returncode != 0:
            fail(f"tcc -run failed (rc={proc.returncode}): {out}")
        if "BORON_C_OK" not in (proc.stdout or ""):
            fail(f"tcc -run missing marker. stdout={proc.stdout!r} stderr={proc.stderr!r}")
        ok("tcc -run executes C source end-to-end")

        # 3) Compile+run capture workflow via run_c_file() (used by backend C execution)
        with appmod.app.app_context():
            response = appmod.run_c_file(src)
            # Flask may return (response, status) or response
            if isinstance(response, tuple):
                flask_resp, status = response
            else:
                flask_resp, status = response, response.status_code
            data = flask_resp.get_json() or {}
        if status != 200:
            fail(f"run_c_file() returned {status}: {data}")
        if data.get("status") != "success":
            fail(f"run_c_file() status not success: {data}")
        if "BORON_C_OK" not in (data.get("stdout") or ""):
            fail(f"run_c_file() missing stdout marker: {data}")
        ok("run_c_file() compiles and runs C source (capture workflow)")

        # 4) Terminal C workflow endpoint selects TCC -run command (mock popen, no real terminal)
        calls = {}

        def fake_popen(cwd, run_command=None):
            calls["cwd"] = cwd
            calls["run_command"] = run_command
            calls["terminal"] = ["cmd", "/k", "echo test"]
            return (["cmd", "/k", "echo test"], None)

        appmod.popen_terminal = fake_popen
        client = appmod.app.test_client()

        resp = client.post("/run-c-in-terminal", json={"path": src, "activePath": src, "folderPath": td})
        data = resp.get_json() or {}
        if resp.status_code != 200 or data.get("status") != "success":
            fail(f"/run-c-in-terminal bad response: {resp.status_code} {data}")
        cmd = calls.get("run_command")
        if not isinstance(cmd, list) or len(cmd) < 3:
            fail(f"/run-c-in-terminal did not launch expected command: {calls}")
        if cmd[1] != "-run":
            fail(f"/run-c-in-terminal command missing -run: {cmd}")
        if os.path.normcase(os.path.abspath(cmd[-1])) != os.path.normcase(os.path.abspath(src)):
            fail(f"/run-c-in-terminal command target mismatch: {cmd}")
        if not os.path.isfile(cmd[0]):
            fail(f"/run-c-in-terminal runner does not exist: {cmd[0]}")
        ok("/run-c-in-terminal selects TinyCC -run terminal command")

        # 5) /run-file for .c routes to terminal workflow (same contract)
        calls.clear()
        resp2 = client.post("/run-file", json={"path": src, "activePath": src, "folderPath": td})
        data2 = resp2.get_json() or {}
        if resp2.status_code != 200 or data2.get("status") != "success":
            fail(f"/run-file (.c) bad response: {resp2.status_code} {data2}")
        cmd2 = calls.get("run_command")
        if not isinstance(cmd2, list) or cmd2[1:2] != ["-run"]:
            fail(f"/run-file (.c) did not route to tcc -run terminal command: {calls}")
        ok("/run-file routes .c files to TinyCC terminal workflow")

        # 6) missing file rejected
        resp3 = client.post("/run-c-in-terminal", json={"path": os.path.join(td, "nope.c")})
        data3 = resp3.get_json() or {}
        if resp3.status_code != 400:
            fail(f"missing .c path should be 400: {resp3.status_code} {data3}")
        ok("invalid/missing C path is rejected")

        print("PASS")
    finally:
        appmod.popen_terminal = real_popen
        shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    main()
