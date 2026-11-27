import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { shouldColor } from '../src/color.js';
import { parseArgs } from '../src/cli-args.js';
import { formatText } from '../src/formatters/text.js';
import { scorePaths } from '../src/index.js';

const execFileAsync = promisify(execFile);

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'bin'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('package root not found');
}
const root = packageRoot();
const cli = path.join(root, 'dist', 'cli.js');
const fixtures = path.join(root, 'fixtures');
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/;

describe('shouldColor (QAG-288 terminal colour)', () => {
  const t = (isTTY: boolean, env: Record<string, string | undefined> = {}, noColorFlag?: boolean) =>
    shouldColor({ isTTY, env, noColorFlag });
  it('is on for a TTY and off for a pipe', () => {
    assert.equal(t(true), true);
    assert.equal(t(false), false);
  });
  it('a dumb terminal gets none', () => assert.equal(t(true, { TERM: 'dumb' }), false));
  it('any non-empty NO_COLOR disables, an empty one does not', () => {
    assert.equal(t(true, { NO_COLOR: '1' }), false);
    assert.equal(t(true, { NO_COLOR: '0' }), false);
    assert.equal(t(true, { NO_COLOR: '' }), true);
  });
  it('FORCE_COLOR enables without a TTY, except 0 and false', () => {
    assert.equal(t(false, { FORCE_COLOR: '1' }), true);
    assert.equal(t(false, { FORCE_COLOR: '0' }), false);
    assert.equal(t(true, { FORCE_COLOR: 'false' }), false);
  });
  it('NO_COLOR and --no-color beat FORCE_COLOR', () => {
    assert.equal(t(true, { NO_COLOR: '1', FORCE_COLOR: '1' }), false);
    assert.equal(t(true, { FORCE_COLOR: '1' }, true), false);
  });
});

describe('--no-color flag', () => {
  it('is parsed and defaults to off', () => {
    const on = parseArgs(['x.spec.ts', '--no-color']);
    const off = parseArgs(['x.spec.ts']);
    assert.ok('options' in on && 'options' in off);
    assert.equal(on.options.noColor, true);
    assert.equal(off.options.noColor, false);
  });
});

describe('text formatter colour', () => {
  it('is plain by default and colours only with color: true; stripping the codes gives the plain text', async () => {
    const result = await scorePaths({ paths: [fixtures], cwd: root });
    const plain = formatText(result, { suiteName: 'fixtures', version: '0.0.0-test' });
    const off = formatText(result, { suiteName: 'fixtures', version: '0.0.0-test', color: false });
    const on = formatText(result, { suiteName: 'fixtures', version: '0.0.0-test', color: true });
    assert.ok(!ANSI.test(plain));
    assert.equal(off, plain);
    assert.ok(ANSI.test(on), 'coloured output has ANSI codes');
    assert.equal(on.replace(/\u001b\[[0-9;]*m/g, ''), plain);
    assert.ok(on.includes(`\u001b[31mCertain issues\u001b[0m`) || on.includes('Worth a look'));
  });
});

describe('CLI colour (spawned, stdout is a pipe)', () => {
  const run = async (args: string[], env: Record<string, string>) => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    delete base.NO_COLOR;
    delete base.FORCE_COLOR;
    try {
      return (await execFileAsync('node', [cli, fixtures, ...args], { env: { ...base, ...env }, maxBuffer: 64 * 1024 * 1024 })).stdout;
    } catch (e) {
      return (e as { stdout: string }).stdout;
    }
  };
  it('piped output is plain', async () => assert.ok(!ANSI.test(await run([], {}))));
  it('FORCE_COLOR colours the text output; NO_COLOR and --no-color win', async () => {
    assert.ok(ANSI.test(await run([], { FORCE_COLOR: '1' })));
    assert.ok(!ANSI.test(await run([], { FORCE_COLOR: '1', NO_COLOR: '1' })));
    assert.ok(!ANSI.test(await run(['--no-color'], { FORCE_COLOR: '1' })));
  });
  it('json, markdown, sarif and report are never coloured', async () => {
    for (const format of ['json', 'markdown', 'sarif', 'report']) {
      assert.ok(!ANSI.test(await run(['--format', format], { FORCE_COLOR: '1' })), format);
    }
  });
});
