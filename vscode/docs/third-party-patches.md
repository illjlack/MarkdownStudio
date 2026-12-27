# Third-party compatibility patch

## CodeMirror DOMReader EOF widget traversal

- Dependency: `@codemirror/view` **6.44.4**, official npm archive: https://registry.npmjs.org/@codemirror/view/-/view-6.44.4.tgz
- Upstream source repository: https://code.haverbeke.berlin/codemirror/view
- Upstream license: MIT, Copyright (C) 2018–2021 by Marijn Haverbeke and others; the package's unmodified LICENSE remains included in installed dependencies.
- As checked against the npm registry, 6.44.4 is the latest published release. No newer published bug-fix version was available for this defect.

Reproduction in real Chromium: in live editing, mount several inactive rich image widgets, click in the document, use Ctrl+End and insert multiline text. The native DOM mutation appeared visually, but the source did not update; the browser threw `RangeError: Invalid array length` in `DOMReader.isAtDocEnd → readRange → DOMChange → DOMObserver.flush`. Reproduced independently in the editor and the application/export workflow.

In the official compiled ESM `dist/index.js` (around line 4251) and CJS `dist/index.cjs` (around line 4255), method `DOMReader.isAtDocEnd(node)` walks following sibling widgets, appending each tile to an array. When it encounters a widget, the original loop never advances `cur`; it repeatedly appends the same widget until the array overflows. Our patch inserts **one line** immediately after the push:

```diff
             if (tile)
                 (widgets || (widgets = [])).push(tile);
+            cur = next;
```

This advances to the next visited sibling; all non-widget checks, override DOM text checks, native composition handling, and source/history behavior remain unchanged. No bundled editor-private API or DOM input interception is introduced.

`scripts/patch-codemirror.cjs` verifies the exact package pin, official lockfile archive integrity, and both official installed-file SHA-256 hashes. It requires one exact upstream anchor, verifies the result hash, and applies only to that known release; already-patched identical files are accepted. Unexpected versions or bytes fail closed. The project applies it after install and checks/applies again before bundling.

| File | Unmodified SHA-256 | Patched SHA-256 |
| --- | --- | --- |
| dist/index.js | 24357f9c0ded9bf4b96d544f9ba27e9ed37f1e5d27145b9cd24e0c4a6fb6d861 | 8a31aeb20c52b93a6a6a9961bacf23ce8b113080982c576dda6145f7e3a65738 |
| dist/index.cjs | 56e57e402e35781cb7b5c061fad3aea21078d3fa3ae10ebb08336e232206b0ca | fdbe810f2f3618e8a2074918fbb5e5c76944f7e8ee5af3d6ca1f61b6bc61d7e3 |

Retire this workaround when a pinned published upstream release has an equivalent correct traversal and passes the real browser EOF/source/export, rich block navigation, undo/history, and Chinese composition regressions. Do not simply alter installed node_modules or silently bypass a failed patch check.

## Editor integration: exact line boundaries (not a dependency patch)

The live editor keeps both boundary positions of each rich block replacement noninclusive. Native DOM reconciliation traversing an inclusive block widget can omit its following physical blank line; the noninclusive configuration keeps the original line separators. Regression tests compare the entire Markdown source, not just a newly inserted marker.

Chromium also emits a cancelable, non-composing `beforeinput` of type `insertText` with an exact multiline data payload, which otherwise can collapse the leading inserted newline at an existing trailing empty source line, even in plain source mode. The editor handles only that committed multiline input as a normal CodeMirror replacement transaction; if a browser supplies target ranges they must match the current selection. Ordinary key input, Enter, paste, drop, deletion, spellcheck/replacement input and IME composition remain on the normal CodeMirror paths.

## ELK layout source code

The source code for [elkjs 0.9.3](https://github.com/kieler/elkjs/tree/a8304cf79fde75bc2ab1a89d28320f53f8637436) and the [Eclipse Layout Kernel](https://github.com/eclipse/elk) is available under the Eclipse Public License 2.0.
