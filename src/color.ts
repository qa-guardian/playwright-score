/**
 * Terminal colour of the text formatter. Colour is a presentation choice made by the CLI, never by
 * the formatter's input data: `formatText` is uncoloured unless it is handed `color: true`.
 */

export interface ColorEnv {
  /** `process.stdout.isTTY` of the run. */
  isTTY: boolean;
  env: Readonly<Record<string, string | undefined>>;
  /** `--no-color` was given. */
  noColorFlag?: boolean;
}

/**
 * `--no-color` and a non-empty `NO_COLOR` switch colour off (https://no-color.org). A non-empty
 * `FORCE_COLOR` other than `0` or `false` switches it on without a TTY. Otherwise colour needs a
 * TTY that is not `TERM=dumb`.
 */
export function shouldColor({ isTTY, env, noColorFlag }: ColorEnv): boolean {
  if (noColorFlag) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== '') return force !== '0' && force.toLowerCase() !== 'false';
  return isTTY && env.TERM !== 'dumb';
}

export type Paint = (style: 'bold' | 'red' | 'yellow' | 'green' | 'dim', s: string) => string;

const CODES = { bold: '1', red: '31', yellow: '33', green: '32', dim: '2' } as const;

export const plainPaint: Paint = (_style, s) => s;
export const ansiPaint: Paint = (style, s) => `\u001b[${CODES[style]}m${s}\u001b[0m`;
