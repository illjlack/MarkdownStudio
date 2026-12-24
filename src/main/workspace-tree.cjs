'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const files = require('./file-utils.cjs');

const MAX_DEPTH = 8;
const MAX_NODES = 2000;
const MAX_SCANNED = 5000;
const SKIP_DIRS = new Set(['node_modules']);
const skipDirectory = name => SKIP_DIRS.has(name.toLowerCase()) || name.toLowerCase().endsWith('.assets');
const equalPath = (a, b) => files.fileKey(a) === files.fileKey(b);
const sameDirectory = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

async function canonicalDirectory(expected, root = expected) {
  const lexical = files.validatePath(expected);
  if (!files.within(root, lexical)) throw new Error('目录不在授权范围内。');
  const st = await fsp.lstat(lexical);
  if (!st.isDirectory() || st.isSymbolicLink() || !equalPath(await fsp.realpath(lexical), lexical)) {
    throw new Error('目录已改变或指向其他位置。');
  }
  return st;
}
async function canonicalChild(root, parent, leaf) {
  const child = path.join(parent, leaf);
  if (!files.within(root, child)) return null;
  try {
    const st = await fsp.lstat(child);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()) ||
        !equalPath(await fsp.realpath(child), child)) return null;
    return { child, st };
  } catch { return null; }
}

async function scanRoot(grant) {
  const { rootPath, identity } = grant;
  if (!sameDirectory(identity, await canonicalDirectory(rootPath))) {
    throw new Error('工作目录已改变，请重新选择目录。');
  }
  const listed = new Map();
  let scanned = 0, nodes = 0, truncated = false;
  async function visit(directory, depth, expectedIdentity) {
    let before;
    try {
      before = await canonicalDirectory(directory, rootPath);
      if (expectedIdentity && !sameDirectory(expectedIdentity, before)) return [];
    } catch { return []; }
    const found = [];
    // opendir iterates in small batches: a huge directory never requires a huge
    // allocation or a complete enumeration before we can apply the work limit.
    try {
      const stream = await fsp.opendir(directory, { bufferSize: 32 });
      for await (const entry of stream) {
        if (++scanned > MAX_SCANNED || nodes + found.length >= MAX_NODES) {
          truncated = true;
          break;
        }
        const name = entry.name;
        if (name.startsWith('.') || !name || name.length > 255 ||
            /[\x00-\x1f\x7f]/.test(name) || entry.isSymbolicLink()) continue;
        if (!entry.isDirectory() &&
            !files.DOC_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
        if (entry.isDirectory() && skipDirectory(name)) continue;
        const item = await canonicalChild(rootPath, directory, name);
        if (!item) continue;
        if (item.st.isDirectory()) {
          if (skipDirectory(name)) continue;
          found.push({ type: 'directory', name, path: item.child, st: item.st });
        } else if (item.st.isFile() && files.DOC_EXTENSIONS.has(path.extname(name).toLowerCase())) {
          found.push({ type: 'file', name, path: item.child });
        }
      }
      // Do not expose names from a directory replaced during enumeration.
      if (!sameDirectory(before, await canonicalDirectory(directory, rootPath))) return [];
    } catch { return []; }
    found.sort((a, b) => a.type === b.type ?
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) :
      a.type === 'directory' ? -1 : 1);
    const children = [];
    for (const node of found) {
      if (nodes >= MAX_NODES) { truncated = true; break; }
      nodes++;
      if (node.type === 'directory') {
        let nested = [];
        if (depth < MAX_DEPTH - 1 && scanned <= MAX_SCANNED) nested = await visit(node.path, depth + 1, node.st);
        else truncated = true;
        children.push({ type: 'directory', name: node.name, path: node.path, children: nested });
      } else {
        listed.set(files.fileKey(node.path), node.path);
        children.push({ type: 'file', name: node.name, path: node.path });
      }
    }
    return children;
  }
  const children = await visit(rootPath, 0, identity);
  if (!sameDirectory(identity, await canonicalDirectory(rootPath))) throw new Error('工作目录已改变。');
  return {
    listed,
    info: { rootPath, rootName: path.basename(rootPath) || rootPath, children, truncated }
  };
}

/** Read-only selected workspace. Paths submitted by renderer alone never grant access. */
class WorkspaceTree {
  constructor() {
    this.grant = null;
    this.chain = Promise.resolve();
  }
  queue(handler) {
    const task = this.chain.then(handler);
    this.chain = task.catch(() => {});
    return task;
  }
  openRoot(selectedPath) {
    return this.queue(async () => {
      const rootPath = await fsp.realpath(files.validatePath(selectedPath));
      const identity = await canonicalDirectory(rootPath);
      const grant = { rootPath, identity, listed: new Map() };
      const scan = await scanRoot(grant);
      grant.listed = scan.listed;
      this.grant = grant;
      return scan.info;
    });
  }
  authorized(rootPath) {
    try {
      const p = files.validatePath(rootPath);
      return this.grant && equalPath(p, this.grant.rootPath) ? this.grant : null;
    } catch { return null; }
  }
  refresh(rootPath) {
    return this.queue(async () => {
      const grant = this.authorized(rootPath);
      if (!grant) return null;
      const scan = await scanRoot(grant);
      grant.listed = scan.listed;
      return scan.info;
    });
  }
  openDocument({ rootPath, path: input } = {}) {
    return this.queue(async () => {
      const grant = this.authorized(rootPath);
      if (!grant) return null;
      const target = files.validatePath(input);
      if (!files.within(grant.rootPath, target)) return null;
      const listed = grant.listed.get(files.fileKey(target));
      if (!listed) return null;
      if (!sameDirectory(grant.identity, await canonicalDirectory(grant.rootPath))) return null;
      // A previously listed document must still resolve to the same path.
      // Symlink/junction and non-regular replacements fail closed.
      const record = await files.readDocument(listed, { canonicalOnly: true });
      if (!files.within(grant.rootPath, record.path) || !equalPath(listed, record.path) ||
          !sameDirectory(grant.identity, await canonicalDirectory(grant.rootPath))) return null;
      return record;
    });
  }
  close(rootPath) {
    return this.queue(() => {
      if (!this.authorized(rootPath)) return false;
      this.grant = null;
      return true;
    });
  }
  revoke() { return this.queue(() => { this.grant = null; }); }
}

module.exports = { WorkspaceTree, MAX_DEPTH, MAX_NODES, MAX_SCANNED };
