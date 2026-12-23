// The questions asked of the fixtures, with the answers read from those files by hand.
export const CASES = [
  ['rust', 'def check', ['src/store/mod.rs:26']],
  // `pub mod run;` only points at the file, so the function is the definition.
  ['rust', 'def run', ['src/run.rs:3']],
  ['rust', 'def store', ['src/lib.rs:1']],
  ['rust', 'callers check', ['src/store/mod.rs:26 def', 'src/run.rs:5 call in run', 'src/run.rs:10 call in filtered', 'src/store/mod.rs:10 call in save']],
  ['rust', 'impls Saver', ['src/store/mod.rs:8', 'src/store/mod.rs:14']],
  ['rust', 'importers Disk', ['src/run.rs:1']],
  ['rust', 'importers src/store/mod.rs', ['src/lib.rs:1', 'src/run.rs:1']],
  ['rust', 'outline src/store', ['1 Saver', '2 save', '5 Disk', '6 Memory', '8 Disk', '9 save', '14 Memory<T>', '15 save', '20 Disk', '21 check_all', '26 check']],
  ['ts', 'def check', ['src/store.ts:21']],
  ['ts', 'def LIMIT', ['src/store.ts:25']],
  ['ts', 'callers check', ['src/store.ts:21 def', 'src/run.ts:1 import', 'src/run.ts:7 call in run', 'src/run.ts:10 ref in filtered', 'src/store.ts:11 call in save']],
  ['ts', 'impls Saver', ['src/store.ts:9', 'src/store.ts:15']],
  ['ts', 'impls Base', ['src/store.ts:9']],
  ['ts', 'importers src/store.ts', ['src/Panel.tsx:2', 'src/run.ts:1', 'src/run.ts:3']],
  ['ts', 'importers src/util/index.ts', ['src/run.ts:2']],
  ['ts', 'importers Disk', ['src/Panel.tsx:2', 'src/run.ts:1']],
  ['ts', 'outline src/store.ts', ['1 Saver', '2 save', '5 Base', '6 items', '9 Disk', '10 save', '15 Memory', '16 save', '21 check', '25 LIMIT', '26 retry']],
  ['js', 'impls Queue', ['lib.js:7']],
  ['js', 'callers drain', ['lib.js:9 def', 'use.cjs:2 call in (top level)', 'use.cjs:1 ref in (top level)']],
  ['js', 'importers lib.js', ['use.cjs:1']],
  ['py', 'def check', ['pkg/base.py:14']],
  ['py', 'def LIMIT', ['pkg/base.py:1']],
  ['py', 'callers check', ['pkg/base.py:14 def', 'main.py:5 ref in main', 'pkg/base.py:11 call in save', 'pkg/sub/run.py:17 method-call in run']],
  ['py', 'impls Saver', ['pkg/base.py:9', 'pkg/sub/run.py:11']],
  ['py', 'importers pkg/base.py', ['main.py:1', 'pkg/sub/run.py:1', 'pkg/sub/run.py:2']],
  ['py', 'outline pkg', ['1 LIMIT', '4 Saver', '5 save', '9 Disk', '10 save', '14 check', '8 T', '11 Memory', '12 save', '16 run']],
  ['go', 'def Check', ['store/store.go:17']],
  ['go', 'callers Check', ['store/store.go:17 def', 'app/app.go:10 method-call in Run', 'store/store.go:10 call in Save']],
  ['go', 'impls Saver', ['store/store.go:8']],
  ['go', 'importers store', ['app/app.go:4']],
  ['go', 'importers store/store.go', ['app/app.go:4']],
  // The same file name in two crates, folders, packages and modules: only the target's own importers count.
  ['twins-rust', 'importers crates/one/src/diag.rs', ['crates/one/src/lib.rs:1', 'crates/one/src/lib.rs:3', 'crates/one/src/user.rs:1', 'crates/one/src/user.rs:4']],
  ['twins-rust', 'importers crates/two/src/diag.rs', ['crates/two/src/check.rs:1', 'crates/two/src/check.rs:2', 'crates/two/src/lib.rs:1', 'crates/two/src/lib.rs:3']],
  ['twins-rust', 'importers crates/one/src/open.rs', ['crates/one/src/lib.rs:2', 'crates/one/src/user.rs:1', 'crates/two/src/check.rs:3']],
  ['twins-ts', 'importers a/util.ts', ['a/run.ts:1']],
  ['twins-ts', 'importers c/log.ts', ['c/log.test.ts:1']],
  ['twins-ts', 'importers c/dir.ts', ['c/all.ts:2']],
  ['twins-ts', 'importers c/dir/index.ts', ['c/all.ts:3']],
  ['twins-ts', 'importers c/pack/index.ts', ['c/all.ts:4']],
  ['twins-py', 'importers one/pkg/diag.py', ['one/pkg/main.py:1']],
  ['twins-py', 'importers two/pkg/diag.py', ['two/pkg/main.py:1']],
  ['twins-go', 'importers one/store', ['one/app.go:3']],
  ['members', 'def Round', ['shapes.rs:1']],
  ['members', 'def side', ['shapes.rs:1']],
  ['members', 'def cell', ['shapes.rs:2']],
  ['members', 'def inside', ['shapes.rs:5']],
  // Declared inside a macro body; `*const Hidden` on the next line is a type, not a declaration.
  ['members', 'def Hidden', ['shapes.rs:8']],
  ['members', 'callers measure', ['shapes.rs:7 def', 'shapes.rs:5 call in (top level)', 'shapes.rs:5 ref (macro) in (top level)']],
  ['members', 'def Soft', ['shapes.ts:1']],
  ['members', 'def Loud', ['shapes.ts:1']],
  ['members', 'def width', ['shapes.ts:2']],
  ['members', 'def depth', ['shapes.ts:3']],
  ['members', 'def height', ['shapes.ts:4']],
  ['members', 'def slot', ['shapes.js:1']],
  ['members', 'def gap', ['shapes.js:2']],
  ['members', 'def title', ['shapes.py:2']],
  ['members', 'def Depth', ['shapes.go:4']],
  ['mixed', 'def check', ['ok.rs:1']],
];

/** One result as the short string the expected answers use. */
export const brief = (command, result) => {
  if (command === 'outline') return `${result.line} ${result.name}`;
  if (command === 'callers') {
    if (result.kind === 'def') return `${result.path}:${result.line} def`;
    return `${result.path}:${result.lines.join(',')} ${result.kind}${result.in ? ` in ${result.in}` : ''}`;
  }
  return `${result.path}:${result.line}`;
};
