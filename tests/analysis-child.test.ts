import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AnalysisChild, childExecArgv, childNodeOptions, spawnSeam } from '../src/analysis-child.js';
import { analyzeIsolated, BATCH_SIZE, DEFAULT_MAX_HEAP_MB, startTimeLimit, type AnalysisInput } from '../src/isolate.js';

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

  it('drops --input-type in both spellings (it only applies to eval code)', () => {
    assert.deepEqual(childExecArgv(['--input-type=module', '-e', 'x', '--import', 'a.mjs']), ['--import', 'a.mjs']);
    assert.deepEqual(childExecArgv(['--input-type', 'module', '--enable-source-maps']), ['--enable-source-maps']);
  });
});

describe('childNodeOptions: the NODE_OPTIONS the child inherits', () => {
  it('drops debugger flags and keeps everything else as written', () => {
    assert.equal(childNodeOptions('--inspect-brk=0'), undefined);
    assert.equal(childNodeOptions('--max-old-space-size=3072 --inspect-brk --require ./r.cjs'), '--max-old-space-size=3072 --require ./r.cjs');
    assert.equal(childNodeOptions('--inspect-port 9229 --enable-source-maps --debug-port=1'), '--enable-source-maps');
    assert.equal(childNodeOptions('--import ./inspector-tools.mjs'), '--import ./inspector-tools.mjs');
    assert.equal(childNodeOptions('--max-old-space-size=512'), '--max-old-space-size=512');
    assert.equal(childNodeOptions(undefined), undefined);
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

describe('a child that cannot be started', () => {
  it('ends with exit after its error, and terminate() returns', async () => {
    spawnSeam.execPath = path.join(tmp(), 'no-such-node');
    try {
      const child = new AnalysisChild(new URL('file:///unused.js'), { init: true }, 256);
      const events: string[] = [];
      child.on('error', (e: NodeJS.ErrnoException) => events.push(`error:${e.code}`));
      child.on('exit', (c) => events.push(`exit:${c}`));
      await child.terminate();
      assert.deepEqual(events, ['error:ENOENT', 'exit:1']);
    } finally {
      delete spawnSeam.execPath;
    }
  });

  it('a run whose children never start finishes with every batch worker-died', async () => {
    const dir = tmp();
    const names = Array.from({ length: BATCH_SIZE + 2 }, (_, i) => `f-${String(i).padStart(2, '0')}.spec.ts`);
    for (const n of names) fs.writeFileSync(path.join(dir, n), GOOD(n));
    const abs = names.map((n) => path.join(dir, n));
    const input: AnalysisInput = {
      files: abs,
      sources: new Map(abs.map((f) => [f, fs.readFileSync(f, 'utf8')])),
      importedFiles: new Map(),
      filesBase: dir,
      importBoundary: dir,
      profile: 'standard',
      cwd: dir,
      assertFunctionNamesByFile: new Map(abs.map((f) => [f, []])),
      testAliasNames: [],
    };
    spawnSeam.execPath = path.join(dir, 'no-such-node');
    try {
      const out = await analyzeIsolated(input, { maxHeapMb: DEFAULT_MAX_HEAP_MB, time: startTimeLimit(60) });
      assert.equal(out.batches.length, 0);
      assert.deepEqual(out.skipped.map((s) => s.file), abs);
      assert.deepEqual([...new Set(out.skipped.map((s) => `${s.reason}|${s.detail}`))], ['worker-died|worker error (Error)']);
    } finally {
      delete spawnSeam.execPath;
    }
  });
});

describe('a child killed by SIGKILL', () => {
  const entry = (body: string): URL => {
    const file = path.join(tmp(), 'child.mjs');
    fs.writeFileSync(file, `process.on('message', () => {});\n${body}`);
    return pathToFileURL(file);
  };
  const watch = (child: AnalysisChild): Promise<Array<NodeJS.ErrnoException | number>> =>
    new Promise((resolve) => {
      const seen: Array<NodeJS.ErrnoException | number> = [];
      child.on('error', (e: NodeJS.ErrnoException) => seen.push(e));
      child.on('exit', (c: number) => {
        seen.push(c);
        resolve(seen);
      });
    });

  it('that the parent did not send is a heap death (the kernel OOM killer)', async () => {
    const child = new AnalysisChild(entry(`process.kill(process.pid, 'SIGKILL');`), { init: true }, 256);
    const seen = await watch(child);
    assert.equal((seen[0] as NodeJS.ErrnoException).code, 'ERR_WORKER_OUT_OF_MEMORY');
    assert.equal(seen.length, 2);
  });

  it('that terminate() sent is not an error', async () => {
    const child = new AnalysisChild(entry(`setInterval(() => {}, 1000);`), { init: true }, 256);
    const errors: unknown[] = [];
    child.on('error', (e) => errors.push(e));
    await child.terminate();
    assert.deepEqual(errors, []);
  });
});
