'use strict';

// The renderer is already bundled by build.cjs. The main/preload graph runs
// under Node/Electron and must ship every *external production* package it
// references, including packages required only on a later IPC call.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { isBuiltin } = require('node:module');
const { spawnSync } = require('node:child_process');
const esbuild = require('esbuild');

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}
const lockKey = (root, p) => path.relative(root, p).split(path.sep).join('/');
const absoluteKey = (root, key) => path.resolve(root, ...key.split('/'));
function packageName(specifier) {
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (!/^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name) ||
      name.split('/').some(part => part === '.' || part === '..') ||
      parts.some(part => part === '..' || part === '.')) {
    throw Error('Unsupported native dependency specifier: ' + specifier);
  }
  return name;
}
async function statDirectory(p) {
  try {
    const st = await fs.lstat(p);
    if (!st.isDirectory() || st.isSymbolicLink() || path.relative(p, await fs.realpath(p)) !== '') {
      throw Error('Runtime package path is not a regular canonical directory: ' + p);
    }
    return true;
  } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}
function plainSource(key) {
  return key === 'src/main.cjs' || key === 'src/preload.cjs' ||
    (key.startsWith('src/main/') && /\.(?:cjs|js|json)$/.test(key));
}
async function inspectNativeGraph(root) {
  const graph = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['src/main.cjs', 'src/preload.cjs'],
    bundle: true, write: false, metafile: true, packages: 'external',
    platform: 'node', format: 'cjs', target: 'node22',
    outdir: path.join(root, 'artifacts', 'native-graph-analysis'),
    logLevel: 'silent'
  });
  // This is analysis only, not the shipped bundle. Preserve the original CJS
  // modules/preload boundary and package exports in the app's ASAR.
  if (graph.warnings.length) throw Error('Native dependency analysis warnings: ' + graph.warnings.map(w => w.text).join('; '));
  const sources = Object.keys(graph.metafile.inputs).map(key => key.replace(/\\/g, '/')).sort();
  if (sources.some(key => !plainSource(key))) throw Error('Native source graph escapes the supported package paths.');
  const specifiers = [...new Set(Object.values(graph.metafile.outputs).flatMap(output =>
    output.imports.filter(item => item.external && !isBuiltin(item.path) &&
      item.path !== 'electron' && !item.path.startsWith('electron/')).map(item => item.path)))].sort();
  return { sources, specifiers };
}

/** Match installed package roots to npm's lockfile path and Node's nearest
 * node_modules lookup, rather than flattening/guessing versions. */
async function locateLocked(root, lock, fromKey, name) {
  packageName(name);
  if (packageName(name) !== name) throw Error('Invalid native dependency package name: ' + name);
  const packages = lock.packages;
  for (let dir = absoluteKey(root, fromKey); inside(root, dir); dir = path.dirname(dir)) {
    if (path.basename(dir) !== 'node_modules') {
      const candidate = path.join(dir, 'node_modules', ...name.split('/'));
      const key = lockKey(root, candidate);
      // Use the real installed layout; don't silently fall back to a higher
      // package when a nearer locked package is missing or invalid.
      if (Object.hasOwn(packages, key)) {
        const entry = packages[key];
        if (!entry || entry.dev === true || entry.link || !entry.version ||
            !await statDirectory(candidate)) {
          throw Error('Native dependency is missing, linked, or dev-only: ' + key);
        }
        const manifest = JSON.parse(await fs.readFile(path.join(candidate, 'package.json'), 'utf8'));
        if (manifest.name !== name || manifest.version !== entry.version) {
          throw Error('Installed native package differs from lock: ' + key);
        }
        // Currently native dependencies are portable JS. A new platform-
        // specific package needs its own Windows binary packaging policy.
        if (entry.os || entry.cpu || entry.libc || manifest.os || manifest.cpu || manifest.libc || manifest.gypfile) {
          throw Error('Platform-specific native dependency requires packaging support: ' + key);
        }
        return { key, name, version: entry.version, entry, manifest };
      }
      if (await statDirectory(candidate)) throw Error('Untracked native dependency in installed tree: ' + key);
    }
    if (dir === root || path.dirname(dir) === dir) break;
  }
  throw Error('Cannot resolve native production dependency: ' + name + ' from ' + (fromKey || '.'));
}

async function closure(root, pkg, lock, specifiers) {
  if (!lock.packages || lock.lockfileVersion < 2) throw Error('Native packaging requires a lockfile with package paths.');
  const roots = Object.create(null), packages = new Map(), edges = [];
  async function add(name, fromKey, parent) {
    const dep = await locateLocked(root, lock, fromKey, name);
    if (parent !== null) edges.push({ from: parent, name, to: dep.key });
    if (packages.has(dep.key)) return dep;
    packages.set(dep.key, dep);
    // Include declared dependencies, optional dependencies, and required peers
    // as locked. Fail closed when any native optional/platform package is not
    // present rather than publishing a Windows package with a missing module.
    const deps = new Set([
      ...Object.keys(dep.entry.dependencies || {}),
      ...Object.keys(dep.entry.optionalDependencies || {}),
      ...Object.keys(dep.entry.peerDependencies || {}).filter(key => !dep.entry.peerDependenciesMeta?.[key]?.optional)
    ]);
    // npm ci's package metadata must not introduce undeclared dependencies.
    for (const key of [...Object.keys(dep.manifest.dependencies || {}), ...Object.keys(dep.manifest.optionalDependencies || {})]) {
      if (!deps.has(key)) throw Error('Installed dependency graph differs from lock: ' + dep.key + ' -> ' + key);
    }
    for (const child of [...deps].sort()) await add(child, dep.key, dep.key);
    return dep;
  }
  for (const specifier of specifiers) {
    const name = packageName(specifier);
    if (!Object.hasOwn(pkg.dependencies || {}, name)) {
      throw Error('Native runtime import must be in production dependencies: ' + name);
    }
    if (!Object.hasOwn(roots, name)) {
      const dep = await add(name, '', null);
      roots[name] = { key: dep.key, version: dep.version };
    }
  }
  return {
    roots,
    specifiers,
    packages: [...packages.values()].map(({key,name,version}) => ({key,name,version})).sort((a,b)=>a.key.localeCompare(b.key)),
    edges: edges.sort((a,b)=>(a.from+'|'+a.name).localeCompare(b.from+'|'+b.name))
  };
}

async function copyPackage(root, stage, entry) {
  const source = absoluteKey(root, entry.key);
  const dest = absoluteKey(stage, entry.key);
  if (!inside(path.join(root,'node_modules'),source) || !inside(path.join(stage,'node_modules'),dest)) {
    throw Error('Native package escaped node_modules: ' + entry.key);
  }
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.cp(source, dest, {
    recursive: true, errorOnExist: true, force: false,
    filter: async (filename) => {
      if (filename === source) return true;
      const name = path.basename(filename);
      // Copy only the published installed package, not its local caches,
      // nested dependency tree, development checkout or private dotfiles.
      if (['node_modules','.git','.cache','.npmrc'].includes(name) || /^\.env(?:\.|$)/.test(name)) return false;
      const st = await fs.lstat(filename);
      if (st.isSymbolicLink() || !inside(source,filename) || (!st.isFile() && !st.isDirectory())) {
        throw Error('Unsafe file inside native runtime package: ' + filename);
      }
      if (st.isFile() && /\.node$/i.test(filename)) {
        throw Error('Native binary dependency requires a target-specific packaging policy: ' + filename);
      }
      return true;
    }
  });
}

/** Stage the exact executable source graph, and only the locked npm closure
 * needed by those unbundled processes. Does not copy the developer checkout. */
async function stageNativeRuntime(root, stage, pkg, lock) {
  root = await fs.realpath(root);
  stage = await fs.realpath(stage);
  if (pkg.main !== 'src/main.cjs') throw Error('Unsupported native main entry: ' + pkg.main);
  const graph = await inspectNativeGraph(root);
  const audit = await closure(root, pkg, lock, graph.specifiers);
  for (const key of graph.sources) {
    const source = absoluteKey(root,key), dest = absoluteKey(stage,key);
    const st = await fs.lstat(source);
    if (!st.isFile() || st.isSymbolicLink() || !inside(root,source) || !inside(stage,dest) ||
        path.relative(source,await fs.realpath(source)) !== '') {
      throw Error('Unsafe native source path: ' + key);
    }
    await fs.mkdir(path.dirname(dest), {recursive:true});
    await fs.copyFile(source,dest);
  }
  // Parent packages must be copied before a nested node_modules dependency.
  for (const entry of [...audit.packages].sort((a,b)=>a.key.split('/').length-b.key.split('/').length || a.key.localeCompare(b.key))) {
    await copyPackage(root,stage,entry);
  }
  await fs.writeFile(path.join(stage,'package.json'),JSON.stringify({
    name:pkg.name,version:pkg.version,description:pkg.description,main:pkg.main,private:true,
    dependencies:Object.fromEntries(Object.entries(audit.roots).map(([name,value])=>[name,value.version]))
  },null,2)+'\n');
  return audit;
}

/** Fresh Node process, no NODE_PATH or developer cwd. It verifies the actual
 * installed graph and executes the previously failing lazy Save As path. */
function verifyRuntime(root, audit) {
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', NODE_ENV: 'production' };
  const child = spawnSync(process.execPath, [path.join(__dirname,'check-native-runtime.cjs'),
    path.resolve(root), JSON.stringify(audit)], { cwd: root, env, encoding:'utf8', timeout:60000, maxBuffer:2*1024*1024 });
  if (child.error || child.status !== 0) {
    throw Error('Packaged native runtime gate failed: ' + (child.error?.message || child.stderr || child.stdout || child.status));
  }
  return child.stdout.trim();
}
async function verifyAsar(filename, audit) {
  const { extractAll } = await import('@electron/asar');
  const isolated = await fs.mkdtemp(path.join(os.tmpdir(),'mds-verify-asar-'));
  try {
    extractAll(filename,isolated);
    return verifyRuntime(isolated,audit);
  } finally { await fs.rm(isolated,{recursive:true,force:true}); }
}
module.exports = { inspectNativeGraph, stageNativeRuntime, verifyRuntime, verifyAsar };
