// Conservative GFM table editing. Offsets always refer to the original
// Markdown string (UTF-16, as CodeMirror uses), not rendered HTML. Never
// reserialize a table or guess the source of padded/truncated GFM cells.
const MAX_DIRECT_CELLS = 1800;
const MAX_CELL_CHARS = 16384;
const MAX_TABLE_CHARS = 128 * 1024;
const whitespace = char => char === ' ' || char === '\t';

function pipeOffsets(line) {
  const pipes = [];
  let escapes = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\') { escapes++; continue; }
    if (char === '|' && escapes % 2 === 0) pipes.push(i);
    escapes = 0;
  }
  return pipes;
}

function rowModel(line, offset) {
  // Markdown-it's pinned GFM table tokenizer handles a pipe immediately
  // preceded by backslash differently from the parity rule for some even
  // runs. Reject that ambiguous boundary, even if the rendered row count
  // happens to match due to padding/truncation.
  if (/(?:^|[^\\])(?:\\\\)+\|/.test(line)) return null;
  const pipes = pipeOffsets(line);
  if (pipes.length < 2) return null;
  // Explicit outer delimiters only. A valid GFM table can omit these, but
  // direct editing must have unambiguous and immutable cell boundaries.
  if (!/^ {0,3}$/.test(line.slice(0, pipes[0])) ||
      !/^[ \t]*$/.test(line.slice(pipes.at(-1) + 1))) return null;
  const cells = [];
  for (let i = 0; i + 1 < pipes.length; i++) {
    const start = pipes[i] + 1, end = pipes[i + 1];
    let from = start, to = end;
    while (from < to && whitespace(line[from])) from++;
    while (to > from && whitespace(line[to - 1])) to--;
    if (from === to) {
      // An empty cell's padding is original data too. Insert at a stable
      // midpoint instead of deleting or normalizing any whitespace.
      from = to = start + Math.floor((end - start) / 2);
    }
    if (to - from > MAX_CELL_CHARS) return null;
    cells.push({
      from: offset + from, to: offset + to,
      value: line.slice(from, to),
      start: offset + start, end: offset + end,
    });
  }
  return cells;
}

export function parseEditableTable(source) {
  if (typeof source !== 'string' || source.length > MAX_TABLE_CHARS || /\r|\0/.test(source)) return null;
  const lines = source.split('\n');
  if (lines.length < 2 || lines.some(line => line.length === 0)) return null;
  let offset = 0, columns;
  const rows = [];
  let alignment;
  for (let i = 0; i < lines.length; i++) {
    const row = rowModel(lines[i], offset);
    if (!row || !row.length) return null;
    columns ??= row.length;
    if (row.length !== columns || columns * (lines.length - 1) > MAX_DIRECT_CELLS) return null;
    if (i === 1) {
      if (row.some(cell => !/^:?-+:?$/.test(cell.value))) return null;
      alignment = lines[i];
    } else {
      rows.push(row);
    }
    offset += lines[i].length + 1;
  }
  return { source, rows, columns, alignment };
}

export function prepareCellChange(model, row, column, value) {
  const cell = model?.rows?.[row]?.[column];
  if (!cell || typeof value !== 'string') return { error: '单元格源位置已失效，请重新打开。' };
  if (/\r|\n|\0/.test(value)) return { error: '单元格仅支持单行内容，请编辑原文处理复杂表格。' };
  if (value.length > MAX_CELL_CHARS) return { error: '单元格过长，请编辑原文。' };
  if (pipeOffsets(value).length) return { error: '单元格内的竖线请写成 \\|，避免增加列。' };
  const source = model.source.slice(0, cell.from) + value + model.source.slice(cell.to);
  const next = parseEditableTable(source);
  if (!next || next.columns !== model.columns || next.rows.length !== model.rows.length ||
      next.alignment !== model.alignment) {
    return { error: '此修改会改变表格分隔符或列数，请编辑原文。' };
  }
  // A source splice guarantees all bytes outside the edited range remain
  // unchanged; verify they still parse to the same cells as an extra guard.
  for (let r = 0; r < model.rows.length; r++) {
    for (let c = 0; c < model.columns; c++) {
      if (r === row && c === column) continue;
      if (next.rows[r][c].value !== model.rows[r][c].value) {
        return { error: '此修改会影响其他单元格，请编辑原文。' };
      }
    }
  }
  return { from: cell.from, to: cell.to, insert: value, source, model: next, changed: source !== model.source };
}
