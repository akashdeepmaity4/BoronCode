# TinyCC 0.9.27 (Windows x64) fallback compiler

- `tcc.exe` is the standalone TinyCC 0.9.27 Windows x64 compiler. BoronCode launches it as a separate process with `shell=False`; it does **not** compile or link `libtcc` into a Python C-extension.
- `libtcc.dll`, `include/`, `lib/`, `doc/`, `examples/`, and `libtcc/` are the runtime files TCC needs beside `tcc.exe`. The original binary zip was used only to stage them and has been removed; keep this folder intact.
- SHA256 of the bundled `tcc.exe`: `E9CB3E89E20A9EFEAD83CC9E6B100314275634C2F705056DA71F424EA9B0CDF0` (identical to the official 0.9.27 win64 binary).
- `COPYING` contains the complete GNU Lesser General Public License, version 2.1 text.
- `SHA256SUMS.txt` lists hashes for the compiler, DLL, license, and source archive.

## Source-code offer (required for LGPL-2.1)

`tcc-0.9.27.tar.bz2` in this folder is the matching official source archive for the bundled `tcc.exe`. It is included in the repo and must also be attached to the GitHub Release alongside the binary.

- Source archive SHA256: `DE23AF78FCA90CE32DFF2DD45B3432B2334740BB9BB7B05BF60FDBFC396CEB9C`
- Official source: <https://download.savannah.gnu.org/releases/tinycc/tcc-0.9.27.tar.bz2>
