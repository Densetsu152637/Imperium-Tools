// Writes source values into their copies in documents, and nowhere else. A file with uncommitted changes is left alone
// unless the caller says otherwise, so that the change can always be undone with Git.
import fs from 'node:fs';
import path from 'node:path';
import { gitWith } from '../plan/git.mjs';
import { err, ok } from '../plan/result.mjs';
import { check } from './check.mjs';
import { byName } from './files.mjs';

const isDirty = (root, file) => {
  const status = gitWith(root, {}, '--literal-pathspecs', 'status', '--porcelain', '--', file);
  return !status.ok || status.value.trim() !== '';
};

const rewritten = (text, edits) =>
  [...edits].sort((a, b) => b.start - a.start).reduce((result, { start, end, to }) => result.slice(0, start) + to + result.slice(end), text);

export const sync = (root, { dryRun = false, allowDirty = false } = {}) => {
  // Deleted paths have nothing to write and need Git history, which a sync does not.
  const checked = check(root, { paths: false });
  if (!checked.ok) return checked;
  const { edits, findings } = checked.value;
  const files = [...new Set(edits.map((edit) => edit.file))].sort(byName);
  if (!dryRun && !allowDirty) {
    const dirty = files.filter((file) => isDirty(root, file));
    if (dirty.length) return err(`nothing written: uncommitted changes (or no Git) in ${dirty.join(', ')}; commit first, or use --allow-dirty`);
  }
  if (!dryRun) {
    for (const file of files) {
      const full = path.join(root, file);
      fs.writeFileSync(full, rewritten(fs.readFileSync(full, 'utf8'), edits.filter((edit) => edit.file === file)));
    }
  }
  return ok({ edits: [...edits].sort((a, b) => byName(a.file, b.file) || a.start - b.start), left: findings.filter((finding) => finding.fix !== 'docs sync') });
};
