'use strict';
const path = require('node:path');

const MAX_EXTERNAL_OPENS = 8;

/**
 * Only the bundled, explicit Windows Open-with registration can queue paths.
 * The dev launcher, Chromium switches and renderer-supplied arbitrary paths
 * are not authorization. Electron may append its numeric process start flag
 * to a second-instance command line.
 */
function parseOpenWith(argv, { packaged, platform = process.platform, forwarded = false } = {}) {
  if (!packaged || platform !== 'win32' || !Array.isArray(argv) || argv[1] !== '--open-with') return null;
  // Real Electron 45.8.2 Windows second-instance events insert this exact
  // switch between --open-with and its file argument. Discard ONLY this
  // observed transport token in that event, at that position, at most once.
  // It is not authorization, is never appended/applied to Chromium, and is
  // not accepted by the application's own raw command-line entry.
  if (forwarded === true && argv[2] === '--allow-file-access-from-files') {
    if (argv.length !== 4 && argv.length !== 5) return null;
    argv = [argv[0], argv[1], ...argv.slice(3)];
  }
  if (argv.length < 3 || argv.length > 4 || (argv.length === 4 &&
        (typeof argv[3] !== 'string' || !/^--original-process-start-time=\d{1,20}$/.test(argv[3])))) return null;
  const candidate = argv[2];
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 32767 ||
      candidate.includes('\0') || !path.win32.isAbsolute(candidate) ||
      /^\\\\[?.]\\/.test(candidate) || candidate.replace(/^[A-Za-z]:/, '').includes(':') ||
      !['.md', '.markdown'].includes(path.win32.extname(candidate).toLowerCase())) return null;
  // Root-relative paths depend on the launch cwd/drive and aren't acceptable.
  if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/.test(candidate)) return null;
  return path.win32.normalize(candidate);
}

class ExternalOpenQueue {
  constructor({ packaged, platform = process.platform } = {}) {
    this.options = { packaged, platform };
    this.paths = new Map();
  }
  enqueue(argv, { forwarded = false } = {}) {
    const p = parseOpenWith(argv, { ...this.options, forwarded });
    if (!p) return false;
    const key = p.toLowerCase();
    if (this.paths.has(key)) return true;
    if (this.paths.size >= MAX_EXTERNAL_OPENS) return false;
    this.paths.set(key, p);
    return true;
  }
  drain() {
    const result = [...this.paths.values()];
    this.paths.clear();
    return result;
  }
}
module.exports = { parseOpenWith, ExternalOpenQueue, MAX_EXTERNAL_OPENS };
