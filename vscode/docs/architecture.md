# Integration boundaries

Actual MDS 0.5.4 renderer sources are vendored from exact commit
6538abb3dd2d1497344280da26babf4b911f621c. The VS Code fork adapts editor history, input
settlement, host patches, syntax colors, table navigation and diagram sizing.
Webview theme tokens update in CSS without rebuilding the editor state.
Keep block widgets free of vertical margins. CodeMirror measures their
boxes, so unmeasured margins accumulate as pointer-to-line errors. Rich
blocks reuse unchanged whole-line Lezer subtrees per editor. Source shifts
require recomputation of absolute fence positions. The desktop and extension builds share the table model, selection geometry, IME handling, table layout and reading/export modules in shared/renderer. Each host owns its own file lifecycle and undo dispatch.

View switches use the visible Markdown source line, including rows inside
a single table widget, without moving the stored selection. A completed
static reading view can be reused for 60 seconds, up to 1 MiB of text and
12,000 top-level elements. Its panel stays inert and invisible. Leaving
reading releases media, and resource refresh invalidates the scope.
Incoming source changes update the text immediately. Reading batches
those renders for 70 ms, with a 220 ms deadline during continuous typing.
Export flushes any scheduled render and waits for the current result.

The extension runs in the workspace extension host, on the document's
machine. Remote SSH and WSL supply file URIs in that host. Node filesystem
operations remain limited to that host's ordinary files. Never pass the
path component of a client or virtual URI to local filesystem APIs.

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

The provider serializes edits and saves in arrival order. A later save
with a new edit sequence can be sent before the first disk write returns.
Undo and redo wait for host snapshots. A fresh edit invalidates unsent
history commands and their dependent saves, with a status message.
Saving a cell restores its selection through the existing table identity
check. Fresh cell fields route undo to the host until their first input.
After that the native field handles history and stops shortcut propagation
to VS Code. Interrupted drafts never delegate to the host. For a matching
IME undo the field restores only the pre-conversion selection. The browser
owns the text. Selection tracking is scoped to one mounted field and capped
at 32 conversions for values up to 16,384 UTF-16 code units.

While the IME owns the composition the host sees no intermediate spelling.
After compositionend, explicit saves and mode switches can settle the
completed word synchronously before the normal zero-delay flush runs.
External-change checks still treat pending input as busy.

During a validated single-cell commit, the widget uses its measured height
to keep long tables in the viewport. It renders just that cell through the
same GFM parser and sanitizer. Other edits use the full rendering path.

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
