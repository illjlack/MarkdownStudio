# P0 公共接口

## 文件
- `src/main.cjs`、`src/preload.cjs`：C
- `src/renderer/preview.js`、`src/renderer/reading.css`：A
- `src/renderer/editor.js`：B
- `src/renderer/export.js`、`src/renderer/diagram-tools.js`、`src/renderer/export.css`：D
- `tests/`、`fixtures/`：E
- `src/renderer/app.js`、`src/renderer/index.html`、`src/renderer/app.css`、`scripts/`、`package.json`：F

## A
`async renderMarkdown(text, container, options={})` returns `{outline:[{id,text,level,line}], errors:[]}`. Rendering may await diagrams/assets; before modifying live container ensure `options.isCurrent?.() !== false`. Use per-render staging and safe HTML. Input text only. Use `await options.resolveAsset?.(relativeUrl)` returning data URI or null, never fetch remote. Mermaid inline SVG under `.diagram` with `data-diagram` attribute, natural size; heading IDs stable, source line 1-based. No direct calls to Electron API. CSS scoped under `.reading-content` (main) and diagram styles. Export JS renderer `preview.js` should import `reading.css` and own highlighting/math CSS so build produces unified style.

## B
`createEditor(container,{onChange,onSelectionChange})` returns {getText(),setText(text,{preserveHistory?}={}),focus(),undo(),redo(),find(),gotoLine(line),insertMarkdown(kind),destroy()}. setText programmatic loads must not dispatch change. onChange(text) only user editing. 1-based line callback. InsertMarkdown kind: bold,italic,heading,link,code,table,mermaid,math,quote,list. Commands may accept selection. CRLF/BOM stored by document layer, editor uses LF.

## C
Expose via `window.markdownNative`:
- openFile() -> {path,name,text,bom,eol,mtimeMs} or null
- saveFile({path,text,bom,eol,mtimeMs}) -> file info or {conflict:true}
- saveAs({text,bom,eol,suggestedName}) -> file info or null
- readAsset({docPath,relativePath}) -> local data URI or null, restrict to selected file directory; no remote. Mime allowlist/size cap.
- exportHtml({suggestedName,html}) -> path or null; exportPdf({suggestedName,html}) -> path or null
- copyPng({dataUrl}) -> boolean; copyText(text) -> boolean
- setDocumentState({name,dirty}) -> void; onMenuAction(fn) (new,open,save,saveAs,undo,redo,find,exportHtml,exportPdf,editor,split,reading)
- confirmDiscard() -> boolean (native main dialog)
C handles safe IPC validation, no internet navigation, contextIsolation/sandbox, local authorized paths, save conflict and BOM/EOL, close unsaved confirmation. Main loads dist/index.html from project.

## D
`async exportDocument({container,title,format,native,cssText})` returns saved path or null, using already rendered DOM. Clone with safe local embedded images, strip toolbar/interactive UI, inline CSS/fonts (bundle CSS via app fetch local dist/app.css or passed string), remove scripts/remote sources. Native exportHtml/Pdf methods above. `installDiagramTools(container,native)` returns cleanup function; delegated interaction on `.diagram[data-diagram]` / inline SVG, fit/original, copy PNG/SVG (SVG as source text via copyText unless native image support), zoom modal; cannot mutate MD. `export.css` import from diagram-tools.
