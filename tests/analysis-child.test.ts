import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { childExecArgv } from '../src/analysis-child.js';

// QAG-320 review: how the analysis child is started and how its end is read.

const run = promisify(execFile);
const tmpDirs: string[] = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-score-child-'));
  tmpDirs.push(d);
  return d;
};
const GOOD = (n: string): string => `import { test, expect } from '@playwright/test';\ntest('${n}', async ({ page }) => {\n  await page.goto('/');\n  await expect(page.getByRole('heading')).toBeVisible();\n});\n`;

describe('childExecArgv: what the child inherits', () => {
  it('drops eval and print code in both spellings, with their values', () => {
    assert.deepEqual(childExecArgv(['-e', 'console.log(1)', '--import', 'x.mjs']), ['--import', 'x.mjs']);
    assert.deepEqual(childExecArgv(['--eval', 'a', '-p', 'b', '--print', 'c', '-pe', 'd']), []);
    assert.deepEqual(childExecArgv(['--eval=a', '--print=b', '--require', 'r.cjs']), ['--require', 'r.cjs']);
  });

  it('drops debugger, test-runner and watch flags, and a separate value they take', () => {
    assert.deepEqual(childExecArgv(['--inspect', '--inspect-brk=0', '--inspect-port', '9229', '--debug-port=1', '--test', '--test-reporter', 'spec', '--test-name-pattern=x', '--watch']), []);
  });

  it('keeps loaders and memory flags', () => {
    const keep = ['--import', 'a.mjs', '--require', 'b.cjs', '--loader=c.mjs', '--max-old-space-size=256', '--max-semi-space-size', '16', '--enable-source-maps'];
    assert.deepEqual(childExecArgv(keep), keep);
  });
});

describe('the parent was started with node -e', () => {
  it('scores normally and starts no second copy of the eval code', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.spec.ts'), GOOD('a'));
    const marker = path.join(dir, 'ran.log');
    const index = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.js')).href;
    const code = `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x');
      import(${JSON.stringify(index)}).then((m) => m.scorePaths({ paths: [${JSON.stringify(dir)}], cwd: ${JSON.stringify(dir)} })).then((r) => console.log(JSON.stringify({ status: r.status, files: r.coverage?.filesScored })));`;
    const { stdout } = await run(process.execPath, ['-e', code], { timeout: 60_000 });
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').pop()!), { status: 'scored', files: 1 });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x', 'the eval code ran once');
  });
});

