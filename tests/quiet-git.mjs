// Git's automatic maintenance runs after a commit and leaves lock files in `.git` for a while, so a test that compares a
// whole repository could see them. Importing this switches it off for every repository that this test process, or anything
// it starts, creates. A global config file is used because the tools under test keep it and drop other GIT_ variables.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-git-'));
const config = path.join(folder, 'gitconfig');
const own = (process.env.GIT_CONFIG_GLOBAL || '~/.gitconfig').replace(/\\/g, '/');
fs.writeFileSync(config, `[include]\n\tpath = "${own}"\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n`);
process.env.GIT_CONFIG_GLOBAL = config;
process.on('exit', () => { try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* a leftover temp file only */ } });
