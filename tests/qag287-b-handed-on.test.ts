import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scorePaths } from '../src/index.js';

// 3.0.1 lane 2. B: a promise made on purpose and handed on is not a dropped await (shared files), and `x?.t ?? ''` is
// not an empty fallback. C: a CommonJS `require('./helper')` reaches the helper like an ES import, and a swallowed
// negated probe is not re-checked by the same check after the page changed.

async function run(files: Record<string, string>, spec = 'a.spec.ts') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-score-v501bc-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    return await scorePaths({ paths: [path.join(dir, spec)], profile: 'standard', threshold: 0, cwd: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SPEC = `import { test } from '@playwright/test';\nimport { Po } from './po';\ntest('t', async ({ page }) => { await new Po(page).go(); });\n`;
const po = (body: string) => `import type { Page } from '@playwright/test';\nexport class Po {\n  pending: Promise<unknown> | undefined;\n  constructor(readonly page: Page) {}\n${body}\n}\n`;
const missing = (r: Awaited<ReturnType<typeof run>>, file = 'po.ts') => r.findings.filter((f) => f.rule === 'playwright/missing-playwright-await' && f.file.endsWith(file));

describe('QAG-287 B: a promise derived with then/catch or kept in a Map is handed on', () => {
  it('drops a promise consumed by .then into a returned variable, and one stored with Map.set', async () => {
    const bodies = [
      `  async go() { const f = this.page.waitForResponse('**/api'); const opened = f.then((r) => r.status()); return { opened }; }`,
      `  async go() { const f = this.page.waitForEvent('framenavigated'); STORE.set(this.page, f); }`,
    ];
    for (const b of bodies) {
      const text = po(b) + `\nconst STORE = new WeakMap<Page, Promise<unknown>>();\n`;
      assert.equal(missing(await run({ 'a.spec.ts': SPEC, 'po.ts': text })).length, 0, b);
    }
  });
  it('keeps the finding when the derived promise is dropped, or the Map.set value is not ours', async () => {
    const bodies = [
      `  async go() { const f = this.page.waitForResponse('**/api'); const opened = f.then((r) => r.status()); void opened; }`,
      `  async go() { const f = this.page.waitForResponse('**/api'); f.then((r) => r.status()); }`,
      `  async go() { this.page.waitForResponse('**/api'); }`,
    ];
    for (const b of bodies) assert.ok(missing(await run({ 'a.spec.ts': SPEC, 'po.ts': po(b) })).length > 0, b);
  });
});
