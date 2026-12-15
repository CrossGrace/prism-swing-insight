import {lstatSync, realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));

// Resolve the existing prefix before mkdir. A dangling link must fail realpath.
function canonical(input, label) {
  if (!input || input.trim() !== input || !path.isAbsolute(input)
      || input.split(/[\\/]/).includes('..')) throw new Error(label + '_absolute_required');
  let current = path.resolve(input);
  const missing = [];
  while (!lstatSync(current, {throwIfNoEntry: false})) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(label + '_unresolved');
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync.native(current), ...missing);
}

function contains(parent, target) {
  const relative = path.relative(parent, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function separate(left, right, label) {
  if (contains(left, right) || contains(right, left)) throw new Error(label + '_must_be_separate');
}

export function releaseHome(input) {
  const root = canonical(input, 'release_home');
  separate(realpathSync.native(repository), root, 'release_home');
  return root;
}

export function storageHome(input, release) {
  const root = canonical(input, 'sqlite_root');
  separate(realpathSync.native(repository), root, 'sqlite_root');
  if (release) separate(canonical(release, 'release_home'), root, 'sqlite_root');
  const directory = path.join(root, '4_local_database');
  for (const file of [directory, ...['', '-wal', '-shm', '-journal'].map(s => path.join(directory, 'prism.sqlite' + s))]) {
    const stat = lstatSync(file, {throwIfNoEntry: false});
    if (stat && (file === directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
      throw new Error('sqlite_root_redirect');
  }
  return root;
}
