"""
Regression test: C compiler/interpreter workflow (system compiler preferred, TinyCC fallback).

Covers:
- system compiler discovery is preferred (find_c_compiler path)
- bundled TinyCC is used only as fallback when no system compiler is found
- real TinyCC execution works (`tcc -run`) when TinyCC is selected
- run_c_file() compile+run capture workflow
- /run-c-in-terminal prefers system compiler (compile then run exe) and falls back to TinyCC
- /run-file for .c routes to terminal C workflow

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
    real_find_c_compiler = appmod.find_c_compiler
    real_find_bundled_tcc = appmod.find_bundled_tcc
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

        # 1) Discovery: system compiler finder exists and bundled TinyCC is discoverable.
        system_compiler = real_find_c_compiler()
        bundled_tcc = real_find_bundled_tcc()
        if not bundled_tcc or not os.path.isfile(bundled_tcc):
            fail("bundled TinyCC not found (expected fallback to exist)")
        ok(f"bundled TinyCC available: {bundled_tcc}")
        if system_compiler:
            ok(f"system C compiler discovered: {system_compiler}")
        else:
            ok("no system C compiler discovered (will test bundled fallback path)")

        # 2) Real TinyCC execution (actual fallback compiler workflow)
        proc = subprocess.run(
            [bundled_tcc, "-run", src],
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

        # 3) Compile+run capture workflow via run_c_file()
        with appmod.app.app_context():
            response = appmod.run_c_file(src)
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

        client = appmod.app.test_client()

        # 4) Preferred system compiler path (mocked gcc): compile to exe, then run exe in terminal.
        calls = {}

        def fake_popen(cwd, run_command=None):
            calls["cwd"] = cwd
            calls["run_command"] = run_command
            calls["terminal"] = ["cmd", "/k", "echo test"]
            return (["cmd", "/k", "echo test"], None)

        appmod.popen_terminal = fake_popen
        fake_gcc = os.path.join(td, "gcc.exe" if os.name == "nt" else "gcc")
        with open(fake_gcc, "w", encoding="utf-8") as f:
            f.write("fake")
        appmod.find_c_compiler = lambda: fake_gcc
        appmod.find_bundled_tcc = lambda: bundled_tcc

        real_run = appmod.subprocess.run

        def fake_compile_run(cmd, capture_output=True, text=True, timeout=60, shell=False, cwd=None):
            # simulate successful compilation by creating the output file
            out_path = cmd[-1]
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            with open(out_path, "wb") as f:
                f.write(b"exe")
            class R:
                returncode = 0
                stdout = ""
                stderr = "warning: fake compiler warning"
            return R()

        appmod.subprocess.run = fake_compile_run
        try:
            resp = client.post("/run-c-in-terminal", json={"path": src, "activePath": src, "folderPath": td})
            data = resp.get_json() or {}
        finally:
            appmod.subprocess.run = real_run

        if resp.status_code != 200 or data.get("status") != "success":
            fail(f"/run-c-in-terminal (system compiler) bad response: {resp.status_code} {data}")
        cmd = calls.get("run_command")
        if not isinstance(cmd, list) or len(cmd) != 1:
            fail(f"/run-c-in-terminal should run compiled exe when gcc/clang is selected: {calls}")
        if not str(cmd[0]).lower().endswith(".exe" if os.name == "nt" else "hello"):
            fail(f"compiled output command unexpected: {cmd}")
        if data.get("usedBundledTcc") is not False:
            fail(f"system compiler path should not mark bundled TinyCC: {data}")
        if "compiled" not in (data.get("message") or "").lower():
            fail(f"system compiler path message unexpected: {data}")
        ok("/run-c-in-terminal prefers system compiler (compiles then runs executable)")

        # 5) Fallback path: no system compiler found => bundled TinyCC -run.
        calls.clear()
        appmod.find_c_compiler = lambda: ""
        appmod.find_bundled_tcc = lambda: bundled_tcc
        resp2 = client.post("/run-c-in-terminal", json={"path": src, "activePath": src, "folderPath": td})
        data2 = resp2.get_json() or {}
        if resp2.status_code != 200 or data2.get("status") != "success":
            fail(f"/run-c-in-terminal (TinyCC fallback) bad response: {resp2.status_code} {data2}")
        cmd2 = calls.get("run_command")
        if not isinstance(cmd2, list) or len(cmd2) < 3 or cmd2[1] != "-run":
            fail(f"fallback should use TinyCC -run: {calls}")
        if os.path.normcase(os.path.abspath(cmd2[-1])) != os.path.normcase(os.path.abspath(src)):
            fail(f"TinyCC fallback target mismatch: {cmd2}")
        if data2.get("usedBundledTcc") is not True:
            fail(f"TinyCC fallback should report usedBundledTcc: {data2}")
        if "tinycc" not in (data2.get("message") or "").lower():
            fail(f"TinyCC fallback message unexpected: {data2}")
        ok("/run-c-in-terminal falls back to bundled TinyCC when no system compiler is found")

        # 6) /run-file for .c routes to terminal workflow (uses current compiler selection).
        calls.clear()
        appmod.find_c_compiler = lambda: ""
        appmod.find_bundled_tcc = lambda: bundled_tcc
        resp3 = client.post("/run-file", json={"path": src, "activePath": src, "folderPath": td})
        data3 = resp3.get_json() or {}
        if resp3.status_code != 200 or data3.get("status") != "success":
            fail(f"/run-file (.c) bad response: {resp3.status_code} {data3}")
        cmd3 = calls.get("run_command")
        if not isinstance(cmd3, list) or cmd3[1:2] != ["-run"]:
            fail(f"/run-file (.c) did not route to terminal C command: {calls}")
        ok("/run-file routes .c files to C terminal workflow")

        # 7) missing file rejected
        appmod.find_c_compiler = real_find_c_compiler
        appmod.find_bundled_tcc = real_find_bundled_tcc
        resp4 = client.post("/run-c-in-terminal", json={"path": os.path.join(td, "nope.c")})
        data4 = resp4.get_json() or {}
        if resp4.status_code != 400:
            fail(f"missing .c path should be 400: {resp4.status_code} {data4}")
        ok("invalid/missing C path is rejected")

        # 8) no compiler at all
        appmod.find_c_compiler = lambda: ""
        appmod.find_bundled_tcc = lambda: ""
        resp5 = client.post("/run-c-in-terminal", json={"path": src})
        data5 = resp5.get_json() or {}
        if resp5.status_code != 500 or data5.get("status") != "interpreter-missing":
            fail(f"no-compiler case wrong: {resp5.status_code} {data5}")
        ok("missing C compiler returns interpreter-missing")

        print("PASS")
    finally:
        appmod.popen_terminal = real_popen
        appmod.find_c_compiler = real_find_c_compiler
        appmod.find_bundled_tcc = real_find_bundled_tcc
        try:
            appmod.subprocess.run = real_run
        except Exception:
            pass
        shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    main()

