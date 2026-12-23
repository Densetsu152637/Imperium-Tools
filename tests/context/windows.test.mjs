import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { privateWindowsDirectory } from '../../plugins/imperium-tools/tools/context/windows.mjs';
import { makeContextTmp } from './context-fixture.mjs';

const PRIVATE = "evïdence ['private']";
const SHARED = 'shared';
const NO_INHERITANCE = 'no-inheritance';
const FIXTURE_DACL = String.raw`
$ErrorActionPreference = 'Stop'
$root = [Environment]::GetEnvironmentVariable('DOCTRINE_TEST_ACL_ROOT')
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$noInheritance = [Security.AccessControl.InheritanceFlags]::None
$noPropagation = [Security.AccessControl.PropagationFlags]::None

$privateAcl = [Security.AccessControl.DirectorySecurity]::new()
$privateAcl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($user.Value, 'S-1-5-18', 'S-1-5-32-544')) {
  $identity = [Security.Principal.SecurityIdentifier]::new($sid)
  $allow = [Security.AccessControl.FileSystemAccessRule]::new(
    $identity, 'FullControl', $inherit, $noPropagation, 'Allow'
  )
  $privateAcl.AddAccessRule($allow)
}
[IO.Directory]::SetAccessControl($root, $privateAcl)
[void][IO.Directory]::CreateDirectory([IO.Path]::Combine($root, "evïdence ['private']"))

$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$expose = [Security.AccessControl.FileSystemAccessRule]::new(
  $everyone, 'ReadAndExecute', $inherit, $noPropagation, 'Allow'
)
$privateAcl.AddAccessRule($expose)
$shared = [IO.Directory]::CreateDirectory([IO.Path]::Combine($root, 'shared'))
$shared.SetAccessControl($privateAcl)
[void][IO.Directory]::CreateDirectory([IO.Path]::Combine($shared.FullName, 'evidence'))

$localAcl = [Security.AccessControl.DirectorySecurity]::new()
$localAcl.SetAccessRuleProtection($true, $false)
$localAllow = [Security.AccessControl.FileSystemAccessRule]::new(
  $user, 'FullControl', $noInheritance, $noPropagation, 'Allow'
)
$localAcl.AddAccessRule($localAllow)
$local = [IO.Directory]::CreateDirectory([IO.Path]::Combine($root, 'no-inheritance'))
$local.SetAccessControl($localAcl)
exit 10
`;

test('Windows directory ACL check rejects a relative path', () => {
  assert.equal(privateWindowsDirectory('context-index/codex'), false);
});

test('Windows directory ACL check accepts private inheritance and rejects unverifiable or shared storage', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = makeContextTmp('context-windows-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(FIXTURE_DACL, 'utf16le').toString('base64');
  const setup = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
    env: { ...process.env, DOCTRINE_TEST_ACL_ROOT: root },
    stdio: 'ignore',
    windowsHide: true,
    killSignal: 'SIGKILL',
    timeout: 15000,
  });
  assert.equal(Boolean(setup.error), false, 'Windows ACL fixture process could not complete');
  assert.equal(setup.status, 10, 'Windows ACL fixture setup did not finish');
  assertPrivacy(path.join(root, PRIVATE), true, 'private');
  assertPrivacy(path.join(root, SHARED, 'evidence'), false, 'untrusted-ace');
  assertPrivacy(path.join(root, NO_INHERITANCE), false, 'user-inheritance');
  assertPrivacy(path.join(root, 'missing'), false, 'directory');
});

function assertPrivacy(dir, expected, expectedStatus) {
  let status;
  const accepted = privateWindowsDirectory(dir, (reported) => { status = reported; });
  assert.equal(status, expectedStatus);
  assert.equal(accepted, expected);
}
