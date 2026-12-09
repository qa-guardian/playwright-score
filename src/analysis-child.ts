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

/** What the child sends when it dies of an uncaught error (never the message: it can carry a path). */
interface DeathNote {
  pwscoreDeath: { name?: string };
}

export class AnalysisChild extends EventEmitter {
  private readonly child: ChildProcess;
  private exited = false;
  private readonly gone: Promise<void>;
  private markGone: () => void = () => undefined;

  constructor(entry: URL, init: Serializable, maxHeapMb: number) {
    super();
    this.child = fork(fileURLToPath(entry), [], {
      // The flag goes last: on the command line the last one wins, and it beats NODE_OPTIONS.
      execArgv: [...process.execArgv, `--max-old-space-size=${maxHeapMb}`],
      env: { ...process.env, [CHILD_MARK]: '1' },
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
    this.child.on('error', (e) => this.emit('error', e));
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
      if (signal === 'SIGABRT' || code === 134) this.emit('error', Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
      this.emit('exit', code ?? 1);
    };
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
    this.child.send(init);
  }

  postMessage(value: Serializable): void {
    if (this.child.connected) this.child.send(value, () => undefined);
  }

  async terminate(): Promise<number> {
    if (!this.exited) {
      this.child.kill('SIGKILL');
      await this.gone;
    }
    return 0;
  }
}
