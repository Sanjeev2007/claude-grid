# Vendored webview libraries

| File | Library | Version | License | Source |
| --- | --- | --- | --- | --- |
| `marked.min.js` | [marked](https://github.com/markedjs/marked) | 15.0.12 | MIT (`marked.LICENSE.md`) | `npm pack marked@15.0.12`, file `marked.min.js` (UMD build, sets `window.marked`) |

SHA-256 of `marked.min.js`: `3e7e7d7feb3e5d58cb6c804f68ab5c24cc7e5eb6270fd6e5cbb9124739217d0c`

Loaded by `reader.html` through the `{{vendorUri}}` placeholder. Do not edit the
file; to upgrade, `npm pack marked@<version>`, copy `package/marked.min.js` and
`package/LICENSE.md` here, and update this table. `reader.js` configures it with
a renderer that escapes raw HTML and allows only http(s)/mailto links, so check
the renderer token API still matches after a major-version bump.
