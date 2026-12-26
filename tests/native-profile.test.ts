import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('native smoke writes Office opt-outs before launch and refuses to replace an existing profile', async () => {
  const script = fileURLToPath(new URL('../scripts/native-smoke.mts', import.meta.url));
  const dir = await mkdtemp(path.join(tmpdir(), 'refolio-profile-test-'));
  const prepare = () => promisify(execFile)(process.execPath, [script, '--test-dir', dir, '--prepare-only']);
  try {
    await prepare();
    const file = path.join(dir, 'profile', 'user.js');
    const prefs = await readFile(file, 'utf8');
    for (const key of ['extensions.zoteroWinWordIntegration', 'extensions.zoteroOpenOfficeIntegration']) {
      assert.ok(prefs.split('\n').includes('user_pref("' + key + '.skipInstallation",true);'));
    }
    await assert.rejects(prepare(), /empty test directory/);
    assert.equal(await readFile(file, 'utf8'), prefs);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
