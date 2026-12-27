'use strict';

// VS Code Position.character and CodeMirror offsets are UTF-16. Wire
// coordinates deliberately exclude the additional CR in CRLF documents.
const MAX_TEXT_BYTES = 24 * 1024 * 1024;

function normalize(text) {
  if (typeof text !== 'string') throw new TypeError('Expected document text');
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

function isSafeRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function isHigh(unit) { return unit >= 0xd800 && unit <= 0xdbff; }
function isLow(unit) { return unit >= 0xdc00 && unit <= 0xdfff; }

function wellFormed(text) {
  if (typeof text.isWellFormed === 'function') return text.isWellFormed();
  for (let i = 0; i < text.length; ++i) {
    const unit = text.charCodeAt(i);
    if (isHigh(unit)) {
      if (!isLow(text.charCodeAt(++i))) return false;
    } else if (isLow(unit)) return false;
  }
  return true;
}

function fitsByteBudget(text) {
  if (text.length > MAX_TEXT_BYTES) return false;
  // Even a three-byte BMP character fits in this fast path. Near the cap,
  // count without allocating an additional large UTF-8 buffer.
  if (text.length <= Math.floor(MAX_TEXT_BYTES / 3)) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; ++i) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (isHigh(unit)) { bytes += 4; ++i; }
    else bytes += 3;
    if (bytes > MAX_TEXT_BYTES) return false;
  }
  return true;
}

function validateText(text) {
  return typeof text === 'string' && text.length <= MAX_TEXT_BYTES &&
    !text.includes('\r') && !text.includes('\0') && wellFormed(text) && fitsByteBudget(text);
}

function boundary(text, offset) {
  return isSafeRevision(offset) && offset <= text.length &&
    !(offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset)));
}

function patchShape(patch) {
  return patch !== null && typeof patch === 'object' && !Array.isArray(patch) &&
    isSafeRevision(patch.from) && isSafeRevision(patch.to) && patch.from <= patch.to &&
    validateText(patch.insert);
}

function candidateText(base, patch) {
  if (!validateText(base) || !patchShape(patch) || !boundary(base, patch.from) || !boundary(base, patch.to)) return null;
  if (base.length - (patch.to - patch.from) + patch.insert.length > MAX_TEXT_BYTES) return null;
  const result = base.slice(0, patch.from) + patch.insert + base.slice(patch.to);
  return validateText(result) ? result : null;
}

// Both complete document versions have already been validated in the client.
// The host independently reconstructs and validates each received patch.
function matchesEdit(before, after, patch) {
  return patchShape(patch) && boundary(before,patch.from) && boundary(before,patch.to) &&
    before.length - (patch.to - patch.from) + patch.insert.length === after.length &&
    after.startsWith(before.slice(0,patch.from)) && after.startsWith(patch.insert,patch.from) &&
    after.endsWith(before.slice(patch.to));
}

function validatePatch(base, patch) { return candidateText(base, patch) !== null; }

function applyPatch(base, patch) {
  const result = candidateText(base, patch);
  if (result === null) throw new TypeError('Invalid Markdown text edit');
  return result;
}

// Minimal contiguous replacement, extended when necessary to avoid
// splitting a surrogate pair shared only in part by two emojis.
function diff(before, after) {
  if (!validateText(before) || !validateText(after)) throw new TypeError('Invalid Markdown text');
  if (before === after) return null;
  let from = 0;
  const shared = Math.min(before.length, after.length);
  while (from < shared && before.charCodeAt(from) === after.charCodeAt(from)) ++from;
  while (!boundary(before, from) || !boundary(after, from)) --from;
  let to = before.length;
  let end = after.length;
  while (to > from && end > from && before.charCodeAt(to - 1) === after.charCodeAt(end - 1)) { --to; --end; }
  while (!boundary(before, to) || !boundary(after, end)) { ++to; ++end; }
  return { from, to, insert: after.slice(from, end) };
}

function positionAtLF(text, offset) {
  if (!validateText(text) || !boundary(text, offset)) throw new TypeError('Invalid Markdown text position');
  let line = 0;
  let last = -1;
  for (let index = text.indexOf('\n'); index >= 0 && index < offset; index = text.indexOf('\n', index + 1)) {
    ++line;
    last = index;
  }
  return { line, character: offset - last - 1 };
}

function mapOffset(offset, patch, assoc = 1) {
  if (!isSafeRevision(offset) || (assoc !== -1 && assoc !== 1) || !patchShape(patch)) throw new TypeError('Invalid Markdown text mapping');
  if (offset < patch.from || (offset === patch.from && assoc < 0)) return offset;
  if (offset > patch.to || (offset === patch.to && assoc > 0)) {
    const mapped = offset + patch.insert.length - (patch.to - patch.from);
    if (!isSafeRevision(mapped)) throw new TypeError('Invalid mapped position');
    return mapped;
  }
  return assoc < 0 ? patch.from : patch.from + patch.insert.length;
}

module.exports = { MAX_TEXT_BYTES, normalize, validateText, matchesEdit, diff, validatePatch, applyPatch, positionAtLF, mapOffset, isSafeRevision };
