"""
Regression test: Python interpreter resolution + run workflow (start to finish).

Covers:
- interpreter discovery (find_python_interpreter / PATH/common locations)
- real execution of a .py script with the discovered interpreter
- /run-file endpoint launches the script in a terminal (no 15s capture/timeout path)
- frozen fallback command shape uses --boron-run-python (PyInstaller bundling case)
- missing-interpreter error when no Python is available

Run from repo root:
  python reg-tests/test-pyins.py
"""
from __future__ import annotations

import json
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
    td = tempfile.mkdtemp(prefix="boron-pyreg-")
    real_popen = appmod.popen_terminal
    try:
        script = os.path.join(td, "hello.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write(
                "import sys\n"
                "print('BORON_PY_OK')\n"
                "print('ARGS=' + '|'.join(sys.argv[1:]))\n"
            )

        # 1) Interpreter discovery
        interpreter = appmod.find_python_interpreter()
        if not interpreter:
            # Fallback model allows current interpreter when running from source.
            if os.path.isfile(sys.executable):
                interpreter = sys.executable
                ok("find_python_interpreter() empty, but current sys.executable exists (source fallback)")
            else:
                fail("no python interpreter found by find_python_interpreter() and sys.executable is not a file")
        else:
            if not os.path.isfile(interpreter):
                fail(f"find_python_interpreter() returned non-existent path: {interpreter}")
            ok(f"interpreter discovered: {interpreter}")

        # 2) Real execution with discovered interpreter (actual Python workflow)
        proc = subprocess.run(
            [interpreter, script, "arg1"],
            capture_output=True,
            text=True,
            timeout=30,
            shell=False,
        )
        out = (proc.stdout or "") + (proc.stderr or "")
        if proc.returncode != 0:
            fail(f"real interpreter execution failed (rc={proc.returncode}): {out}")
        if "BORON_PY_OK" not in proc.stdout:
            fail(f"real interpreter execution missing marker. stdout={proc.stdout!r} stderr={proc.stderr!r}")
        if "ARGS=arg1" not in proc.stdout:
            fail(f"real interpreter execution missing args marker. stdout={proc.stdout!r}")
        ok("real python script executed with discovered interpreter")

        # 3) /run-file endpoint should launch in terminal (no 15s capture path)
        calls = {}

        def fake_popen(cwd, run_command=None):
            calls["cwd"] = cwd
            calls["run_command"] = run_command
            return (["cmd", "/k", "echo test"], None)

        appmod.popen_terminal = fake_popen
        client = appmod.app.test_client()
        resp = client.post("/run-file", json={"path": script, "activePath": script, "folderPath": td})
        data = resp.get_json() or {}
        if resp.status_code != 200:
            fail(f"/run-file returned {resp.status_code}: {data}")
        if data.get("status") != "success":
            fail(f"/run-file status not success: {data}")
        if not data.get("message"):
            fail(f"/run-file missing terminal launch message: {data}")
        cmd = calls.get("run_command")
        if not isinstance(cmd, list) or len(cmd) < 2:
            fail(f"/run-file did not launch terminal command: calls={calls}")
        if os.path.normcase(os.path.abspath(cmd[-1])) != os.path.normcase(os.path.abspath(script)):
            fail(f"/run-file command does not target script: {cmd}")
        ok("/run-file returns terminal launch response and targets script")

        # Execute the command the endpoint would launch (end-to-end run)
        proc2 = subprocess.run(cmd, capture_output=True, text=True, timeout=30, shell=False)
        if proc2.returncode != 0:
            fail(f"endpoint-selected command failed (rc={proc2.returncode}): {proc2.stdout}\n{proc2.stderr}")
        if "BORON_PY_OK" not in (proc2.stdout or ""):
            fail(f"endpoint-selected command missing marker: stdout={proc2.stdout!r} stderr={proc2.stderr!r}")
        ok("endpoint-selected python command executes successfully")

        # 4) Frozen fallback model: no interpreter found -> use sys.executable --boron-run-python
        calls.clear()
        real_find = appmod.find_python_interpreter
        old_frozen = getattr(appmod.sys, "frozen", False)
        old_exe = appmod.sys.executable
        try:
            appmod.find_python_interpreter = lambda: ""
            appmod.sys.frozen = True
            appmod.sys.executable = r"C:\fake\BoronCode.exe"
            resp2 = client.post("/run-file", json={"path": script})
            data2 = resp2.get_json() or {}
            if resp2.status_code != 200 or data2.get("status") != "success":
                fail(f"frozen fallback response bad: {resp2.status_code} {data2}")
            cmd2 = calls.get("run_command") or []
            if cmd2[:2] != [r"C:\fake\BoronCode.exe", "--boron-run-python"]:
                fail(f"frozen fallback command shape wrong: {cmd2}")
            if not cmd2 or os.path.normcase(os.path.abspath(cmd2[-1])) != os.path.normcase(os.path.abspath(script)):
                fail(f"frozen fallback script path wrong: {cmd2}")
            if "bundled interpreter" not in (data2.get("warning") or "").lower():
                fail(f"frozen fallback warning missing: {data2}")
            ok("frozen fallback uses sys.executable --boron-run-python with warning")
        finally:
            appmod.find_python_interpreter = real_find
            appmod.sys.frozen = old_frozen
            appmod.sys.executable = old_exe

        # 5) No interpreter anywhere -> interpreter-missing
        calls.clear()
        real_find = appmod.find_python_interpreter
        old_frozen = getattr(appmod.sys, "frozen", False)
        old_exe = appmod.sys.executable
        old_isfile = appmod.os.path.isfile
        try:
            appmod.find_python_interpreter = lambda: ""
            if hasattr(appmod.sys, "frozen"):
                delattr(appmod.sys, "frozen")
            appmod.sys.executable = r"C:\fake\nopython"
            appmod.os.path.isfile = lambda p: False if p == r"C:\fake\nopython" else old_isfile(p)
            resp3 = client.post("/run-file", json={"path": script})
            data3 = resp3.get_json() or {}
            if resp3.status_code != 500:
                fail(f"missing-interpreter status wrong: {resp3.status_code} {data3}")
            if data3.get("status") != "interpreter-missing":
                fail(f"missing-interpreter payload wrong: {data3}")
            if calls:
                fail(f"missing-interpreter should not launch terminal: {calls}")
            ok("missing python interpreter returns interpreter-missing")
        finally:
            appmod.find_python_interpreter = real_find
            if old_frozen:
                appmod.sys.frozen = old_frozen
            elif hasattr(appmod.sys, "frozen"):
                delattr(appmod.sys, "frozen")
            appmod.sys.executable = old_exe
            appmod.os.path.isfile = old_isfile

        print("PASS")
    finally:
        appmod.popen_terminal = real_popen
        shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    main()
