# Direct complex-block editing

The source is still the same CodeMirror Markdown document. Rendered cells,
diagrams and formulas are not serialized back into Markdown.

## Table cells

An inactive, rectangular GFM table with explicit leading/trailing pipe
delimiters can be edited by clicking a rendered cell. The edit field shows
that cell's raw Markdown text.

- **Enter / Shift+Enter**: commit and move down/up.
- **Tab / Shift+Tab**: commit and move to the next/previous cell.
- **Esc**: cancel the current staged edit, retaining the original source.
- Click another cell or leave the field: commit valid input.
- Focused cells also support arrow-key navigation, Enter or F2 to edit.

Each completed edit replaces exactly one verified source range as one
isolated undoable transaction. Outer pipes, alignment row, untouched
whitespace, adjacent rows and surrounding Markdown remain unchanged. Write
a literal pipe as `\|`. A single-cell edit cannot silently create a new
row/column. Multiline input and unescaped pipes are rejected with an
explicit correction message.

Malformed or uneven tables, missing explicit outer pipes, ambiguous escapes,
reference-dependent content and tables with embedded media use the source
editing fallback. The rendered table and the **编辑原文** button remain
available when safely rendered. An empty explicit cell can be filled without
discarding original padding. This is cell editing, not a spreadsheet or a
rich-HTML conversion.

A staged cell draft is committed before a valid save, document capture,
view change or undo; unresolved IME candidates and invalid edits safely block
that action. The native close probe sees pending drafts. Esc never writes the
draft into source. If viewport virtualization unmounts the field, the draft
is retained and restored or safely committed against verified source identity;
it is not silently discarded. Unconfirmed cell text is a draft held in
memory until a cell commit; a forced process kill can lose that **uncommitted
draft**, unlike already committed edits covered by the existing recovery
mechanism. A normal save/close/export/tab switch commits or safely refuses it.
Formatting and file/media insertion are blocked
while the direct cell field is active, with an explanation, rather than
applying to an unrelated Markdown caret.

## Diagrams and formulas

The inactive rendered Mermaid block exposes **编辑流程图**; a display formula
exposes **编辑公式**. Clicking enters the corresponding Markdown source body
instead of starting at the opening delimiter. Inline formulas enter just
inside their delimiter. The raw block uses physical-line Home/End navigation;
moving away renders the new source again. Invalid or complex inputs remain
editable source with an explicit rendering fallback. No diagram/formula visual
model or HTML round-trip is introduced.

## Regression

- `node --test tests/table-cell-model.test.cjs`: cell-offset, padding,
  escaped pipes, empty cells, invalid geometry and renderer ambiguity.
- Set `QA_CHROMIUM_EXE` to a Chromium executable and run
  `node tests/direct-block-edit-browser.cjs`: real DOM cell interactions,
  source-exact commit/cancel/history, native IME simulation, tabs/capture,
  invalid edits, virtualization, diagram/formula source shortcuts and narrow
  viewport focus.
- `node tests/direct-block-app-smoke.cjs`: independently written bundled-app
  test for actual save/export/close probe, toolbar blocking, deferred
  external opens, source-byte fidelity including BOM/EOL metadata, keyboard
  and pointer cell navigation and narrow synthetic DPI.
- `node tests/live-edit-browser.cjs`: existing rich editor/source integrity,
  clipboard, EOF and media regressions (raw table edit via its explicit source
  button).

Physical Windows IME/DPI and desktop save/export must also be verified in the
authorized isolated acceptance environment.
