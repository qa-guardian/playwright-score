/**
 * The analysis process: a child of the scorer that runs the analysis of a run's
 * batches, behind the small event interface of a worker thread.
 *
 * Why not a worker thread (QAG-320): a worker's `resourceLimits` heap limit is
 * enforced by a near-heap-limit callback that stops the worker and gives it a
 * small extra allowance (16 MB in Node's worker code) to finish its collection.
 * A worker that allocates faster than that (a big parse, or a collector starved
 * of CPU) crosses the real limit first, and V8 then aborts the WHOLE process
 * ("Reached heap limit Allocation failed"), the scorer with it, instead of
 * ending the worker. A child process has its own heap: when it runs out, only
 * it dies (SIGABRT), and the parent reports the batch as `worker-died`.
 *
 * The object emits what the parent code already reads from a Worker:
 * 'message', 'error' (with `code: 'ERR_WORKER_OUT_OF_MEMORY'` for a heap death),
 * 'exit' (code), and has postMessage, terminate and removeAllListeners.
 */
import { fork, type ChildProcess, type Serializable } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

/** Set in the child's environment; the child removes it on start. */
export const CHILD_MARK = 'PWSCORE_ANALYSIS_CHILD';

/** Test seam: the executable the child is started with (undefined: this process's own). */
export const spawnSeam: { execPath?: string } = {};

const EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep']);
// --input-type only applies to eval/stdin code; on Node 18 it also makes a file entry fail to load.
const DROPPED_FLAG = /^(?:--inspect|--debug|--test|--watch|--input-type)/;
const DROPPED_SHORT = new Set(['-c', '--check', '-i', '--interactive']);

/**
 * The parent's `execArgv` for the child. Node's `fork` strips the parent's `-e/-p CODE` only when
 * `execArgv` is the parent's own array, and ours is a copy: left in, the child would run the
 * user's eval code instead of this module. Debugger flags (a child that waits for a debugger, or
 * fights over its port, hangs silently) and test-runner or watch flags are dropped too. Loaders
 * (--import, --require, --loader) and memory flags stay.
 */
export function childExecArgv(parent: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < parent.length; i++) {
    const arg = parent[i];
    if (EVAL_FLAGS.has(arg)) {
      i++; // the code
    } else if (/^(?:--eval|--print)=/.test(arg)) {
      // code inline
    } else if (DROPPED_SHORT.has(arg)) {
      // no value
    } else if (DROPPED_FLAG.test(arg)) {
      // A separate value (`--inspect-port 9229`, `--test-reporter spec`) would be read as a script.
      if (!arg.includes('=') && i + 1 < parent.length && !parent[i + 1].startsWith('-')) i++;
    } else {
      out.push(arg);
    }
  }
  return out;
}

/**
 * The parent's NODE_OPTIONS for the child, without debugger flags: NODE_OPTIONS accepts
 * --inspect-brk, and a child started with it waits for a debugger forever (or, on a taken port,
 * exits at once). Everything else is kept as written. Undefined when nothing is left.
 */
export function childNodeOptions(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const kept = value
    .replace(/(^|\s)--(?:inspect|debug)[^\s=]*(?:=\S*|\s+\d+(?=\s|$))?/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return kept === '' ? undefined : kept;
}

/** What the child sends when it dies of an uncaught error (never the message: it can carry a path). */
interface DeathNote {
  pwscoreDeath: { name?: string };
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, [CHILD_MARK]: '1' };
  const nodeOptions = childNodeOptions(env.NODE_OPTIONS);
  if (nodeOptions === undefined) delete env.NODE_OPTIONS;
  else env.NODE_OPTIONS = nodeOptions;
  return env;
}

export class AnalysisChild extends EventEmitter {
  private readonly child: ChildProcess;
  private exited = false;
  private killedByUs = false;
  private readonly gone: Promise<void>;
  private markGone: () => void = () => undefined;

  constructor(entry: URL, init: Serializable, maxHeapMb: number) {
    super();
    this.child = fork(fileURLToPath(entry), [], {
      ...(spawnSeam.execPath ? { execPath: spawnSeam.execPath } : {}),
      // The flag goes last: on the command line the last one wins, and it beats NODE_OPTIONS.
      execArgv: [...childExecArgv(process.execArgv), `--max-old-space-size=${maxHeapMb}`],
      env: childEnv(),
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    // Not an emitter listener: the parent clears those before it stops the child.
    this.gone = new Promise((resolve) => (this.markGone = resolve));
    this.child.on('message', (m) => {
      const note = (m as Partial<DeathNote> | null)?.pwscoreDeath;
      if (note) this.emit('error', Object.assign(new Error('worker error'), { name: note.name ?? 'Error' }));
      else this.emit('message', m);
    });
    // 'disconnect' comes after every message the child sent has been read, so a result sent
    // before the exit is never lost; 'exit' of the process alone could come before it.
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let exitSeen = false;
    let disconnected = false;
    const finish = (): void => {
      if (!exitSeen || !disconnected || this.exited) return;
      this.exited = true;
      this.markGone();
      // V8's fatal out-of-memory abort: SIGABRT (code 134 where a shell reports it).
      // A SIGKILL we did not send is the kernel's OOM killer (a memory-capped pod): a heap death too,
      // so the run stops instead of respawning into the same wall.
      if (signal === 'SIGABRT' || code === 134 || (signal === 'SIGKILL' && !this.killedByUs)) this.emit('error', Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
      this.emit('exit', code ?? 1);
    };
    // A failed spawn (EAGAIN, ENOENT, EACCES) emits only 'error': no 'exit', no 'disconnect'.
    // Without a pid there is nothing to wait for, so the end is declared here.
    this.child.on('error', (e) => {
      this.emit('error', e);
      if (this.child.pid === undefined) {
        exitSeen = true;
        disconnected = true;
        finish();
      }
    });
    this.child.on('exit', (c, s) => {
      code = c;
      signal = s;
      exitSeen = true;
      finish();
    });
    this.child.on('disconnect', () => {
      disconnected = true;
      finish();
    });
    if (this.child.connected) this.child.send(init, () => undefined);
  }

  postMessage(value: Serializable): void {
    if (this.child.connected) this.child.send(value, () => undefined);
  }

  async terminate(): Promise<number> {
    if (!this.exited) {
      this.killedByUs = true;
      // No pid: the spawn failed and its 'error' is still on the way. Never kill() then: on a
      // handle without a process, older Node can signal pid 0, the whole process group.
      if (this.child.pid !== undefined) this.child.kill('SIGKILL');
      await this.gone;
    }
    return 0;
  }
}
