/**
 * Assertions that pass on almost any page. Five forms, each its own cell:
 *
 *  root-content    `expect(<root>).toBeVisible()` / `.toBeAttached()` / `.not.toBeEmpty()`, where <root> is
 *                  `x.locator('body' | 'html' | ':root')` with no options, directly or through a const. The
 *                  document root is attached, visible and non-empty on nearly every page. Whether `x` is a
 *                  Playwright Page, Frame or frame locator is proven afterwards (src/passes-anyway-forms.ts).
 *  match-anything  the expected value of `toHaveText`, `toContainText`, `toHaveURL` or `toHaveTitle` is a
 *                  regular expression every string satisfies (source `.*`, `^.*$` or `[\s\S]*`), or `''` is given to
 *                  `toContainText`, or to `toContain` on a string.
 *  empty-fallback  the expected value of `toContainText`, of `toContain` on a string, or of
 *                  `toMatch(new RegExp(...))` is `X || ''` or `X ?? ''`: when X is null the check
 *                  contains the empty string, which every string does. Not when the left side is an optional chain (`x?.text ?? ''`).
 *
 *  form-control-text  `toHaveText('')`, or one `not` before `toHaveText` / `toContainText` with a non-blank
 *                  expected text, on a locator that is statically an `<input>` with a `type` other than button,
 *                  submit or reset (rules/input-selector.ts): `x.locator('<css>')`, through `first()`, `last()`,
 *                  `nth(n)` or a const. An input has no text, so the check passes whatever was typed into it.
 *
 *  self-comparison  `expect(t).toBe(t)` (also `toEqual`, `toStrictEqual`, `toBeGreaterThanOrEqual`, `toBeLessThanOrEqual`,
 *                  `toBeCloseTo`): the value under test and the expected value are the same variable or the same plain
 *                  property path (`order.id`), or one const alias of it, no call in either. Both sides are the
 *                  one value, so the check holds whatever the page shows. A second read (`await page.title()` on both
 *                  sides, `expect(a).toBe(b)`) is not matched: the two reads can differ.
 *
 * Other negated matchers, `expect.poll`, `.resolves` and `.rejects` are left alone, and so are `toBeVisible` and
 * `toBeAttached` with an option other than `timeout`. Where the `expect` comes from is decided by the expect
 * binding (src/expect-binding.ts), not here.
 */
import type { Rule } from 'eslint';
import { memberName, parseMatcherCall, resolveConstInit, unwrap, type N } from './ast-util.js';
import { isTextlessInputSelector } from './input-selector.js';

export type PassesAnywayForm = 'root-content' | 'match-anything' | 'empty-fallback' | 'form-control-text' | 'self-comparison';

export interface PassesAnyway {
  form: PassesAnywayForm;
  /** root-content only: the expression the root locator is called on. */
  receiver?: N;
}

/** The part of a rule context the const resolver reads; a parsed scope file has the same. */
type Ctx = Rule.RuleContext;
/** Node fields the shared node type does not list (template parts, object properties, the regex of a literal). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = { type: string; [k: string]: any };

const MESSAGE_FORMS: Readonly<Record<string, PassesAnywayForm>> = {
  rootContent: 'root-content',
  matchAnything: 'match-anything',
  emptyFallback: 'empty-fallback',
  formControlText: 'form-control-text',
  selfComparison: 'self-comparison',
};
const MESSAGE_OF = Object.fromEntries(Object.entries(MESSAGE_FORMS).map(([id, form]) => [form, id])) as Record<PassesAnywayForm, string>;

/** Form of a finding of this rule, from the message id it was reported with. */
export const passesAnywayForm = (messageId: string | undefined): PassesAnywayForm | undefined => (messageId ? MESSAGE_FORMS[messageId] : undefined);

const ROOTS = new Set(['body', 'html', ':root']);
const ROOT_MATCHERS = new Set(['toBeVisible', 'toBeAttached']);
const TEXT_MATCHERS = new Set(['toHaveText', 'toContainText', 'toHaveURL', 'toHaveTitle']);
/** Sources of patterns that every string satisfies. */
const MATCH_ALL = new Set(['.*', '^.*$', '[\\s\\S]*']);
/** Calls that give a string (or null), and string methods that keep it one. */
const STRING_CALLS = new Set([
  'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute', 'title', 'url', 'content', 'text',
  'trim', 'trimStart', 'trimEnd', 'toLowerCase', 'toUpperCase', 'toString', 'replace', 'replaceAll', 'slice', 'substring', 'normalize', 'join',
]);

/** Type-only wrappers, parentheses and `await` removed. */
function bare(node: N | null | undefined): N | undefined {
  let n = unwrap(node);
  while (n && (n.type === 'TSSatisfiesExpression' || n.type === 'TSTypeAssertion')) n = unwrap(n.expression);
  return n;
}

/** The value of a string literal or of a template with no expressions. */
function staticText(n: N | undefined): string | undefined {
  const node = n as Loose | undefined;
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
  if (node?.type === 'TemplateLiteral' && (node.expressions ?? []).length === 0) return (node.quasis?.[0]?.value?.cooked as string | undefined) ?? undefined;
  return undefined;
}

/** `x.locator('body')` with no options, directly or through a const: gives `x`. */
function rootReceiver(context: Ctx, node: N | undefined, depth = 0): N | undefined {
  const n = bare(node);
  if (!n || depth > 2) return undefined;
  if (n.type === 'Identifier') {
    const init = resolveConstInit(context, n);
    return init ? rootReceiver(context, init, depth + 1) : undefined;
  }
  if (n.type !== 'CallExpression' || memberName(n.callee) !== 'locator' || (n.arguments ?? []).length !== 1) return undefined;
  const selector = staticText(bare(n.arguments![0]));
  return selector !== undefined && ROOTS.has(selector.trim().toLowerCase()) ? (n.callee!.object ?? undefined) : undefined;
}

/** No argument, or an options object that only sets `timeout`. */
function onlyTimeout(args: N[]): boolean {
  if (args.length === 0) return true;
  const o = bare(args[0]) as Loose | undefined;
  return args.length === 1 && o?.type === 'ObjectExpression' &&
    (o.properties ?? []).every((p: Loose) => p.type === 'Property' && !p.computed && (p.key?.name ?? p.key?.value) === 'timeout');
}

/** Is the subject evidently a string: a text read, a string method on one, a literal, or a const from one? */
function isStringSubject(context: Ctx, node: N | undefined, depth = 0): boolean {
  const n = bare(node);
  if (!n || depth > 3) return false;
  if (staticText(n) !== undefined || n.type === 'TemplateLiteral') return true;
  if (n.type === 'Identifier') {
    const init = resolveConstInit(context, n);
    return init ? isStringSubject(context, init, depth + 1) : false;
  }
  if (n.type === 'LogicalExpression') return isStringSubject(context, n.left, depth + 1) || isStringSubject(context, n.right, depth + 1);
  if (n.type !== 'CallExpression') return false;
  if (n.callee?.type === 'Identifier') return n.callee.name === 'String';
  const name = memberName(n.callee);
  return name !== undefined && STRING_CALLS.has(name);
}

/** `X || ''` or `X ?? ''`, where X is not itself a literal. */
function isEmptyFallback(context: Ctx, node: N | undefined): boolean {
  const n = bare(node);
  if (n?.type !== 'LogicalExpression' || (n.operator !== '||' && n.operator !== '??')) return false;
  // `x?.text ?? ''` is how a strict-TypeScript read of an element the test just created or fetched is written: the `?.`
  // satisfies the compiler, it does not say the value can be missing. Labelled FALSE 3 of 3. Exempt only when the chain root is a
  // const initialised by an awaited call (a read of what the test just created or fetched); `users.find(...)?.name ?? ''` and
  // a plain `a.b ?? ''` keep the finding.
  if (n.left?.type === 'ChainExpression') {
    let root = bare(n.left.expression) as Loose | undefined;
    while (root && (root.type === 'MemberExpression' || root.type === 'CallExpression')) root = bare(root.type === 'MemberExpression' ? root.object : root.callee) as Loose | undefined;
    const init = root?.type === 'Identifier' ? (resolveConstInit(context, root) as Loose | undefined) : undefined;
    if (init?.type === 'AwaitExpression') return false;
  }
  const left = bare(n.left);
  return staticText(bare(n.right)) === '' && !!left && left.type !== 'Literal' && staticText(left) === undefined;
}

/** Calls on a locator that keep the element it points to. */
const SAME_ELEMENT = new Set(['first', 'last', 'nth']);

/** `x.locator('<input selector>')` with one argument, through `first()` / `last()` / `nth(n)` and consts. */
function isTextlessInput(context: Ctx, node: N | undefined, depth = 0): boolean {
  const n = bare(node);
  if (!n || depth > 4) return false;
  if (n.type === 'Identifier') {
    const init = resolveConstInit(context, n);
    return init ? isTextlessInput(context, init, depth + 1) : false;
  }
  if (n.type !== 'CallExpression') return false;
  const name = memberName(n.callee);
  if (name !== undefined && SAME_ELEMENT.has(name)) return isTextlessInput(context, n.callee!.object ?? undefined, depth + 1);
  if (name !== 'locator' || (n.arguments ?? []).length !== 1) return false;
  const selector = staticText(bare(n.arguments![0]));
  return selector !== undefined && isTextlessInputSelector(selector);
}

/** A string literal, a template or a const of one, with text that is not only white space. */
function isNonBlankText(context: Ctx, node: N | undefined, depth = 0): boolean {
  const n = bare(node) as Loose | undefined;
  if (!n || depth > 3) return false;
  if (n.type === 'Identifier') {
    const init = resolveConstInit(context, n as N);
    return init ? isNonBlankText(context, init, depth + 1) : false;
  }
  if (n.type === 'TemplateLiteral') return (n.quasis ?? []).some((q: Loose) => String(q.value?.cooked ?? '').trim() !== '');
  const text = staticText(n as N);
  return text !== undefined && text.trim() !== '';
}

/** form-control-text: `toHaveText('')`, or one `not` and `toHaveText` / `toContainText` of a non-blank text, on a textless input. */
function isFormControlText(context: Ctx, matcher: string, modifiers: string[], subject: N | undefined, args: N[]): boolean {
  if (args.length === 0) return false;
  const emptyText = modifiers.length === 0 && matcher === 'toHaveText' && staticText(bare(args[0])) === '';
  const notText = modifiers.length === 1 && modifiers[0] === 'not' && (matcher === 'toHaveText' || matcher === 'toContainText') &&
    isNonBlankText(context, args[0]);
  return (emptyText || notText) && isTextlessInput(context, subject);
}

const SELF_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);
/** Comparisons a value always satisfies against itself: a number is >= and <= itself and close to itself. */
const SELF_ORDER_MATCHERS = new Set(['toBeGreaterThanOrEqual', 'toBeLessThanOrEqual', 'toBeCloseTo']);

/** `a`, `a.b.c` or `this.x` as a key, or undefined when anything else (a call, an index, a literal) is in the path. */
function plainPathKey(node: N | undefined, depth = 0): string | undefined {
  const n = bare(node) as Loose | undefined;
  if (!n || depth > 6) return undefined;
  if (n.type === 'Identifier') return n.name === 'undefined' || n.name === 'NaN' ? undefined : String(n.name);
  if (n.type === 'ThisExpression') return 'this';
  if (n.type !== 'MemberExpression' || n.computed || n.optional || n.property?.type !== 'Identifier') return undefined;
  const base = plainPathKey(n.object as N, depth + 1);
  return base === undefined ? undefined : `${base}.${n.property.name}`;
}

/**
 * One hop through a const alias of a const variable: `const n = await ...; const m = n;` makes `m` read as `n`. A `let` or
 * `var` target is not followed (it may be reassigned between the two reads), and neither is anything but a plain name.
 */
function aliasedName(context: Ctx, node: N | undefined): string | undefined {
  const n = bare(node) as Loose | undefined;
  if (n?.type !== 'Identifier') return undefined;
  const init = bare(resolveConstInit(context, n as N)) as Loose | undefined;
  if (init?.type !== 'Identifier' || resolveConstInit(context, init as N) === undefined) return undefined;
  return String(init.name);
}

/**
 * self-comparison: `expect(X).toBe(X)` with one plain variable or property path on both sides, or the same value
 * through one const alias (`const m = n; expect(m).toBe(n)`). `toBeGreaterThanOrEqual`, `toBeLessThanOrEqual` and
 * `toBeCloseTo` against the value itself are the same shape. A negated matcher, a second read and a different
 * expression are not reported.
 */
function isSelfComparison(context: Ctx, matcher: string, modifiers: string[], subject: N | undefined, args: N[]): boolean {
  if (modifiers.length !== 0) return false;
  const exact = SELF_MATCHERS.has(matcher) && args.length === 1;
  const order = SELF_ORDER_MATCHERS.has(matcher) && (args.length === 1 || (matcher === 'toBeCloseTo' && args.length === 2));
  if (!exact && !order) return false;
  const left = plainPathKey(subject);
  const right = plainPathKey(args[0]);
  if (left === undefined || right === undefined) return false;
  if (left === right) return true;
  return aliasedName(context, subject) === right || aliasedName(context, args[0]) === left;
}

/** What `call` is, if it is one of the five shapes. Works on a rule context and on a parsed scope file alike. */
export function classifyPassesAnyway(context: Ctx, call: N): PassesAnyway | undefined {
  const m = parseMatcherCall(call);
  if (!m || m.modifiers.some((x) => x !== 'not')) return undefined;
  const expectCallee = m.expectCall.callee;
  if (expectCallee?.type === 'MemberExpression' && expectCallee.property?.name === 'poll') return undefined;
  const negated = m.modifiers.length % 2 === 1;
  const subject = (m.expectCall.arguments ?? [])[0];
  const args = call.arguments ?? [];

  if ((!negated && ROOT_MATCHERS.has(m.matcher) && onlyTimeout(args)) || (negated && m.modifiers.length === 1 && m.matcher === 'toBeEmpty')) {
    const receiver = rootReceiver(context, subject);
    return receiver ? { form: 'root-content', receiver } : undefined;
  }
  if (isFormControlText(context, m.matcher, m.modifiers, subject, args)) return { form: 'form-control-text' };
  if (isSelfComparison(context, m.matcher, m.modifiers, subject, args)) return { form: 'self-comparison' };
  if (negated || args.length === 0) return undefined;
  const expected = bare(args[0]);
  const regex = (expected as Loose | undefined)?.regex as { pattern?: unknown } | undefined;
  const containment = m.matcher === 'toContainText' || (m.matcher === 'toContain' && isStringSubject(context, subject));

  if (TEXT_MATCHERS.has(m.matcher) && expected?.type === 'Literal' && regex && MATCH_ALL.has(String(regex.pattern))) return { form: 'match-anything' };
  if (containment && staticText(expected) === '') return { form: 'match-anything' };
  if (containment && isEmptyFallback(context, expected)) return { form: 'empty-fallback' };
  if (m.matcher === 'toMatch' && expected?.type === 'NewExpression' && expected.callee?.type === 'Identifier' && expected.callee.name === 'RegExp' &&
      isEmptyFallback(context, (expected.arguments ?? [])[0])) {
    return { form: 'empty-fallback' };
  }
  return undefined;
}

export const assertionPassesAnyway: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow assertions that pass on almost any page' },
    messages: {
      rootContent: 'The document root is attached, visible and non-empty on almost any page, so this assertion passes whatever the page shows. Assert on an element the test is about.',
      matchAnything: 'Every string satisfies this expected value, so the assertion passes whatever the page shows. Assert the text, URL or title you expect.',
      emptyFallback: 'When the value on the left is missing, this check contains the empty string, which every string does. Assert that the value is present first, or compare against a fixed expected text.',
      formControlText: 'An input field has no text content, so this text check passes whatever was typed into it. Use toHaveValue to check what the field holds.',
      selfComparison: 'The value under test and the expected value are the same variable, so this assertion passes whatever the page shows. Compare it with a fixed expected value, or with a second read of the page.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(raw) {
        const found = classifyPassesAnyway(context, raw as unknown as N);
        if (found) context.report({ node: raw, messageId: MESSAGE_OF[found.form] });
      },
    };
  },
};
