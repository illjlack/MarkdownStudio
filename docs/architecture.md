# Integration boundaries

Actual MDS 0.5.4 renderer sources are vendored from exact commit
6538abb3dd2d1497344280da26babf4b911f621c. CSS and rich block implementation
are retained. Local adapter changes: editor.js allows host-managed history,
explicit input settlement and programmatic host patches with selection
mapping; diagram-tools.js optionally offers a Save PNG action when clipboard
image capability is unavailable. Standalone MDS remains unchanged.

The extension uses CustomTextEditorProvider with priority option. VS Code
TextDocument is committed source and save/history owner. Each committed
CodeMirror edit immediately posts a minimal LF/UTF-16 patch, serial sequence
and latest observed base version; the host keeps an acknowledged source
snapshot, validates it against the current document, converts positions to
VS Code line/character and uses WorkspaceEdit. CRLF is preserved by document
EOL. Native document change events update the projection without echoing
edits. An own-edit ack does not rebuild CodeMirror. Stale or inconsistent
edits cannot be automatically replayed over a changed document. Conflicting
local Markdown is retained as a bounded in-memory shadow, with explicit
untitled recovery and clipboard copy; recovery locks further input until
confirmed. Normal panel disposal processes already received edits rather
than cancelling them. VS Code owns dirty state; no separate persisted
document/draft storage is installed. VS Code's extension API cannot veto a
forced process shutdown or observe uncommitted IME candidate text after
renderer destruction, so staged inputs must be committed before closing.

The Webview receives bundled CSS/script only via extension dist resource
roots; strict CSP forbids connections and remote resources. Markdown raw
HTML is not executed. Host resources are derived from the actual opened
local document, parse-verified references, canonical parent identity,
bounded regular file reads, signature/dimension checks; no arbitrary paths
or network fetching. Host exports/downloads use an explicit Save dialog,
validate type/size, prevent overwrite of open documents, and acquire
explicit confirmation for existing files. Asset requests don't block the
text edit queue; stale version results are dropped. PNG clipboard uses
Webview browser capability, with safe local PNG save fallback.

Tests: pure normalized coordinate/patch properties, local filesystem
resource policy, actual provider activation with deterministic VS Code
API-shaped race harness, actual compiled webview and provider transport
in pinned Chromium. A real desktop extension host gate is separate.
