import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'vitest';

/**
 * Every test gets its own empty site-scripts folder: a task that ends done saves a script, and one saved in the real
 * home folder (or by an earlier test) turned a later test's first decision into a script pick.
 */
let dir: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'mb-test-scripts-'));
  process.env['MARSHAL_BROWSER_SCRIPTS_DIR'] = dir;
});
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  delete process.env['MARSHAL_BROWSER_SCRIPTS_DIR'];
});
