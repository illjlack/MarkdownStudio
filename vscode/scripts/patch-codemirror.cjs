'use strict';
// A narrowly scoped, reproducible fix for CodeMirror view 6.44.4.
// Upstream's DOMReader.isAtDocEnd loop follows widget siblings but never
// advances its cursor after visiting one. The result is an infinite array
// append / RangeError during native DOM input in a rich editor.
// See docs/third-party-patches.md. Remove only after an upstream fixed pin
// passes the actual EOF/native input regression.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = '6.44.4';
const INTEGRITY = 'sha512-maYm2JmzsFS2M48pVUJrWpUFb3DSt8NrmQXOhkov0poun+2ZWfVMm+46DhBmafTW1vK52pxXD7CMBZfhNMr8lA==';
const FILES = [
  ['dist/index.js',
    '24357f9c0ded9bf4b96d544f9ba27e9ed37f1e5d27145b9cd24e0c4a6fb6d861',
    '8a31aeb20c52b93a6a6a9961bacf23ce8b113080982c576dda6145f7e3a65738'],
  ['dist/index.cjs',
    '56e57e402e35781cb7b5c061fad3aea21078d3fa3ae10ebb08336e232206b0ca',
    'fdbe810f2f3618e8a2074918fbb5e5c76944f7e8ee5af3d6ca1f61b6bc61d7e3'],
];
const BEFORE = [
  '            if (tile)',
  '                (widgets || (widgets = [])).push(tile);',
  '        }',
  '        return !(widgets && widgets.some(w => { var _a; return (_a = w.overrideDOMText) === null || _a === void 0 ? void 0 : _a.length; }));',
].join('\n');
const AFTER = BEFORE.replace(
  '                (widgets || (widgets = [])).push(tile);\n',
  '                (widgets || (widgets = [])).push(tile);\n            cur = next;\n'
);
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const readJson = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));

function applyCodeMirrorPatch(projectRoot = path.resolve(__dirname, '..')) {
  const root = path.resolve(projectRoot);
  const prefix = '[CodeMirror EOF patch] ';
  const fail = message => { throw new Error(prefix + message + ' Refusing to build with an unverified dependency.'); };
  const project = readJson(path.join(root, 'package.json'));
  const pinned = readJson(path.join(root, 'package-lock.json')).packages?.['node_modules/@codemirror/view'];
  const installed = path.join(root, 'node_modules', '@codemirror', 'view');
  if (project.dependencies?.['@codemirror/view'] !== VERSION ||
      pinned?.version !== VERSION || pinned?.integrity !== INTEGRITY ||
      readJson(path.join(installed, 'package.json')).version !== VERSION) {
    fail('Expected precisely the official @codemirror/view ' + VERSION + ' package and lockfile integrity.');
  }
  // Validate BOTH files completely before writing anything. Already-patched
  // official files are accepted only by their exact expected digest.
  const pending = [];
  for (const [relative, originalHash, patchedHash] of FILES) {
    const filename = path.join(installed, ...relative.split('/'));
    if (!fs.lstatSync(filename).isFile()) fail(relative + ': expected a regular file.');
    const current = fs.readFileSync(filename);
    const digest = sha256(current);
    if (digest === patchedHash) continue;
    if (digest !== originalHash) fail(relative + ': unexpected SHA-256 ' + digest + '.');
    const source = current.toString('utf8');
    if (source.split(BEFORE).length !== 2) fail(relative + ': exact upstream anchor was not unique.');
    const patched = Buffer.from(source.replace(BEFORE, AFTER), 'utf8');
    if (sha256(patched) !== patchedHash) fail(relative + ': replacement digest mismatch.');
    pending.push({filename, patched, patchedHash});
  }
  for (const {filename, patched, patchedHash} of pending) {
    const temporary = filename + '.mds-patch-' + process.pid;
    let owned = false;
    try {
      fs.writeFileSync(temporary, patched, {flag:'wx'});
      owned = true;
      fs.renameSync(temporary, filename);
      owned = false;
    } finally {
      if (owned) fs.unlinkSync(temporary);
    }
    if (sha256(fs.readFileSync(filename)) !== patchedHash) fail(filename + ': write verification failed.');
  }
  return {version: VERSION, changed: pending.length, verified: FILES.length};
}

if (require.main === module) {
  try {
    const result = applyCodeMirrorPatch();
    console.log('[CodeMirror EOF patch] verified ' + result.version + ' (' + result.changed + ' of ' + result.verified + ' files patched).');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = {applyCodeMirrorPatch};
