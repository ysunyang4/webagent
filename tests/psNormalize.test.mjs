// Run: node --test tests/psNormalize.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePsCommand } from '../electron/psNormalize.ts';

const opts = { home: 'C:\\Users\\example', desktop: 'C:\\Users\\example\\Desktop' };
const joined = (r) => (r.stmts || []).join('\n');

test('Join-Path + GetFolderPath(Desktop) rewrites to Combine with real desktop', () => {
  const r = normalizePsCommand("New-Item -ItemType File -Path (Join-Path ([Environment]::GetFolderPath('Desktop')) 'a.txt')", opts);
  assert.match(joined(r), /\[IO\.Path\]::Combine\('C:\\Users\\example\\Desktop', 'a\.txt'\)/);
  assert.doesNotMatch(joined(r), /Join-Path|GetFolderPath/);
});

test('$HOME and $env:USERPROFILE rewrite to the supplied home', () => {
  const r = normalizePsCommand("New-Item -ItemType File -Path \"$env:USERPROFILE\\Desktop\\a.txt\"", opts);
  assert.match(joined(r), /C:\\Users\\example\\Desktop\\a\.txt/);
  assert.doesNotMatch(joined(r), /\$/);
});

test('variable assignment + semicolons inline into statements', () => {
  const r = normalizePsCommand("$p = Join-Path ([Environment]::GetFolderPath('Desktop')) 'a.txt'; Write-Output $p; Test-Path $p", opts);
  assert.equal(r.blocked, undefined);
  assert.doesNotMatch(joined(r), /\$p|;/);
  assert.match(joined(r), /Test-Path/);
});

test('if/else Test-Path guard becomes idempotent New-Item -Force', () => {
  const r = normalizePsCommand("$p = Join-Path ([Environment]::GetFolderPath('Desktop')) 'a.txt'; if (Test-Path $p) { Write-Output \"EXISTS\" } else { New-Item -ItemType File -Path $p }", opts);
  assert.match(joined(r), /New-Item .* -Force/);
});

test('unresolvable $ variable is blocked, not executed', () => {
  const r = normalizePsCommand('Get-ChildItem $someVar | Where-Object { $_.Name }', opts);
  assert.ok(r.blocked);
});

test('powershell -Command wrapper is unwrapped and normalized', () => {
  const r = normalizePsCommand('powershell -NoProfile -Command "New-Item -ItemType File -Path \'C:\\Users\\example\\Desktop\\a.txt\'"', opts);
  assert.equal(r.blocked, undefined);
  assert.match(joined(r), /New-Item/);
});
