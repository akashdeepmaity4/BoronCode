# editor assets

- `codejar/codejar.js` is CodeJar 4.3.0, loaded only after Monaco has failed from all configured CDNs.
- `prism/prism-fallback.min.js` is a Prism 1.30.0 bundle containing the grammars and dependencies mapped in `prism/monaco-prism-map.json`.
- Language IDs without a direct Prism grammar use plain text. The fallback editor has fixed colors; the theme and syntax-color controls apply to Monaco only.
- `TinyCC/` holds a standalone TinyCC 0.9.27 Windows x64 fallback compiler used only when no system C compiler is found. `tcc.exe` is launched as a separate process; `libtcc` is not embedded in Python. See `TinyCC/README.md` for the full LGPL-2.1 license text and the included matching source archive.
- License files are included beside each library.
