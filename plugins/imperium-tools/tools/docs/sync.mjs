// Writes source values into their copies in documents, and nowhere else. It writes only when it can prove the result:
// every target is a tracked file at its real path, its bytes survive being read as text, and the check of the new texts
// passes. Otherwise it changes nothing and says why.
import fs from 'node:fs';
import path from 'node:path';
import { err, ok } from '../plan/result.mjs';
import { check } from './check.mjs';
import { reader } from './config.mjs';
import { byName, isDoc } from './files.mjs';
import { gitWith } from './git.mjs';

/** Why the file may not be written, or null. */
const refusal = (root, file, allowDirty) => {
  const full = path.join(root, file);
  const real = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(full));
  if (real.split(path.sep).join('/') !== file) return 'is reached through a link or junction';
  if (!gitWith(root, {}, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', file).ok) return 'is not tracked by Git, so a write could not be undone';
  if (!allowDirty) {
    const status = gitWith(root, {}, '--literal-pathspecs', 'status', '--porcelain', '--', file);
    if (!status.ok || status.value.trim() !== '') return 'has uncommitted changes; commit them or use --allow-dirty';
  }
  const bytes = fs.readFileSync(full);
  if (!Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) return 'is not valid UTF-8, so rewriting it would damage it';
  try {
    fs.accessSync(full, fs.constants.W_OK);
    fs.accessSync(path.dirname(full), fs.constants.W_OK);
  } catch {
    return 'cannot be written';
  }
  return null;
};

const rewritten = (text, edits) =>
  [...edits].sort((a, b) => b.start - a.start).reduce((result, { start, end, to }) => result.slice(0, start) + to + result.slice(end), text);

/** Every new text is first written beside its target; only when all of them are there does any target change. */
const replace = (root, texts) => {
  const pending = [];
  const written = [];
  try {
    for (const [file, text] of texts) {
      const target = path.join(root, file);
      const temporary = `${target}.${process.pid}.docs-sync`;
      fs.writeFileSync(temporary, text, { flag: 'wx', mode: fs.statSync(target).mode });
      pending.push({ file, target, temporary });
    }
    for (const { file, target, temporary } of pending) {
      fs.renameSync(temporary, target);
      written.push(file);
    }
    return ok(written);
  } catch (error) {
    return err(`${written.length ? `written before the error: ${written.join(', ')}` : 'nothing written'}; ${error.message}`);
  } finally {
    for (const { temporary } of pending) fs.rmSync(temporary, { force: true });
  }
};

export const sync = (root, { dryRun = false, allowDirty = false } = {}) => {
  // Deleted paths have nothing to write and need Git history, which a sync does not.
  const checked = check(root, { paths: false });
  if (!checked.ok) return checked;
  const { edits, findings } = checked.value;
  const partial = findings.filter((finding) => finding.partial && isDoc(finding.file));
  if (partial.length) return err(`nothing written: ${partial.map((f) => `${f.file}:${f.line} ${f.id}: ${f.fix}`).join('; ')}`);

  const files = [...new Set(edits.map((edit) => edit.file))].sort(byName);
  const refused = files.flatMap((file) => {
    const why = refusal(root, file, allowDirty);
    return why ? [`${file} ${why}`] : [];
  });
  if (refused.length) return err(`nothing written: ${refused.join('; ')}`);

  const read = reader(root);
  const texts = new Map(files.map((file) => [file, rewritten(read(file), edits.filter((edit) => edit.file === file))]));
  const after = check(root, { paths: false, read: reader(root, texts) });
  if (!after.ok) return err(`nothing written: the result would not pass the check: ${after.error}`);
  const unproven = after.value.findings.filter((finding) => (finding.rule === 'fact' || finding.rule === 'marker') && isDoc(finding.file) && texts.has(finding.file));
  if (unproven.length) return err(`nothing written: after writing, ${unproven.map((f) => `${f.file}:${f.line} ${f.id}`).join(', ')} would still differ`);

  if (!dryRun) {
    const replaced = replace(root, texts);
    if (!replaced.ok) return replaced;
  }
  return ok({ edits: [...edits].sort((a, b) => byName(a.file, b.file) || a.start - b.start), left: findings.filter((finding) => finding.fix !== 'docs sync') });
};
