/**
 * go-to-k/cdkd#7677: SNS keeps a subscription's `FilterPolicyScope` while it
 * holds no `FilterPolicy`, but `GetSubscriptionAttributes` stops listing it,
 * and the next policy is applied under the hidden scope (measured on real AWS).
 * A template that went from a MessageBody filter to none and then to an
 * attribute filter left the subscription filtering the message BODY.
 *
 * Every sequence of templates is deployed against a fake SNS with that trait,
 * through the plan the provider's `update()` and `cdkd diff` share, starting
 * from a fresh subscription AND from one already holding a hidden MessageBody
 * scope: after each deploy the live policy and scope must be the template's (a
 * deploy that removes a policy must leave the default scope behind, hidden),
 * and an in-place plan must never evaluate a policy under a pair neither side
 * asked for. Each half of the fix fails this on its own: the reset on removal
 * by the hidden-scope check, the scope-first add from the poisoned start.
 */
import { describe, expect, it } from 'vite-plus/test';
import { planSubscriptionAttributes } from '../../../src/provisioning/providers/sns-subscription/attribute-plan.js';

type Scope = 'MessageAttributes' | 'MessageBody';
interface Template {
  name: string;
  policy?: Record<string, string[]>;
  scope?: Scope;
}
interface Live {
  policy: string | undefined;
  scope: Scope;
}

const RED = { color: ['red'] };
const BLUE = { color: ['blue'] };
const TEMPLATES: Template[] = [
  { name: 'none' },
  { name: 'red', policy: RED },
  { name: 'red/attributes', policy: RED, scope: 'MessageAttributes' },
  { name: 'red/body', policy: RED, scope: 'MessageBody' },
  { name: 'blue', policy: BLUE },
  { name: 'blue/body', policy: BLUE, scope: 'MessageBody' },
];

/** What `Subscribe` creates for a template. */
function subscribe(t: Template): Live {
  return { policy: t.policy && JSON.stringify(t.policy), scope: t.scope ?? 'MessageAttributes' };
}

/** `GetSubscriptionAttributes`: the scope is listed only while a policy is held. */
function readback(live: Live): Record<string, string | undefined> {
  return live.policy === undefined
    ? { RawMessageDelivery: 'false' }
    : { RawMessageDelivery: 'false', FilterPolicy: live.policy, FilterPolicyScope: live.scope };
}

function properties(t: Template): Record<string, unknown> {
  return {
    ...(t.policy !== undefined ? { FilterPolicy: t.policy } : {}),
    ...(t.scope !== undefined ? { FilterPolicyScope: t.scope } : {}),
  };
}

const pair = (live: Live): string => `${live.policy}|${live.scope}`;

/** Deploys `next` over `live`; returns the new live state, or a failure message. */
function deploy(live: Live, next: Template): Live | string {
  const plan = planSubscriptionAttributes(readback(live), properties(next));
  if (plan.kind === 'replace') return subscribe(next);
  const before = pair(live);
  const after = pair(subscribe(next));
  const state = { ...live };
  for (const [name, value] of plan.calls) {
    if (name === 'FilterPolicy') state.policy = value === '' ? undefined : value;
    else if (name === 'FilterPolicyScope') state.scope = value as Scope;
    if (state.policy !== undefined && pair(state) !== before && pair(state) !== after) {
      return `policy ${state.policy} evaluated under ${state.scope} between the calls`;
    }
  }
  return state;
}

function sequences(length: number): Template[][] {
  if (length === 0) return [[]];
  return sequences(length - 1).flatMap((seq) => TEMPLATES.map((t) => [...seq, t]));
}

describe('SNS subscription hidden filter scope (go-to-k/cdkd#7677)', () => {
  it('every template sequence ends with the declared policy and scope', () => {
    const failures: string[] = [];
    const all = sequences(4);
    // A subscription an earlier deploy left with a hidden MessageBody scope.
    const poisoned: Live = { policy: undefined, scope: 'MessageBody' };
    const starts: Array<[string, (seq: Template[]) => { live: Live; from: number }]> = [
      ['fresh', (seq) => ({ live: subscribe(seq[0]!), from: 1 })],
      ['hidden MessageBody', () => ({ live: { ...poisoned }, from: 0 })],
    ];
    for (const [startName, start] of starts) {
      for (const seq of all) {
        let { live, from } = start(seq);
        for (let i = from; i < seq.length; i++) {
          const next = seq[i]!;
          const removedPolicy = live.policy !== undefined && next.policy === undefined;
          const result = deploy(live, next);
          const path = `${startName}: ${seq.slice(0, i + 1).map((t) => t.name).join(' -> ')}`;
          if (typeof result === 'string') {
            failures.push(`${path}: ${result}`);
            break;
          }
          live = result;
          const want = subscribe(next);
          const scopeOwed = want.policy !== undefined || removedPolicy;
          if (live.policy !== want.policy || (scopeOwed && live.scope !== want.scope)) {
            failures.push(`${path}: live ${pair(live)}, template ${pair(want)}`);
            break;
          }
        }
      }
    }
    expect(all).toHaveLength(6 ** 4);
    expect(failures).toEqual([]);
  });

  it('a deploy that fails between its calls is undone by the rollback, or finished by a redeploy', () => {
    // An in-place plan of two calls has a window: the first lands, the second
    // fails. The update throws, the record keeps the previous template, and
    // either the automatic rollback replays that record as the desired bag, or
    // (`--no-rollback`) the next deploy re-applies the template. Either way
    // the following deploy of ANY template must land as declared, so nothing
    // the window left hidden survives.
    const failures: string[] = [];
    const windows: string[] = [];
    // `from`: the state the deploy started on. A deploy that removes a policy
    // must also leave the default scope behind, hidden or not.
    const holds = (live: Live, t: Template, from: Live): boolean => {
      const want = subscribe(t);
      const scopeOwed = want.policy !== undefined || from.policy !== undefined;
      return live.policy === want.policy && (!scopeOwed || live.scope === want.scope);
    };
    const befores: Array<[Template, Live]> = TEMPLATES.map((t) => [t, subscribe(t)]);
    befores.push([TEMPLATES[0]!, { policy: undefined, scope: 'MessageBody' }]);
    for (const [prev, before] of befores) {
      for (const next of TEMPLATES) {
        const plan = planSubscriptionAttributes(readback(before), properties(next));
        if (plan.kind !== 'in-place') continue;
        for (let k = 1; k < plan.calls.length; k++) {
          windows.push(`${pair(before)} -> ${next.name} after ${plan.calls[k - 1]![0]}`);
          const mid = { ...before };
          for (const [name, value] of plan.calls.slice(0, k)) {
            if (name === 'FilterPolicy') mid.policy = value === '' ? undefined : value;
            else if (name === 'FilterPolicyScope') mid.scope = value as Scope;
          }
          for (const [arm, target] of [
            ['rollback', prev],
            ['redeploy', next],
          ] as const) {
            const path = `${prev.name} -> ${next.name}, failed after call ${k}, ${arm}`;
            const settled = deploy(mid, target);
            if (typeof settled === 'string' || !holds(settled, target, mid)) {
              failures.push(`${path}: ${typeof settled === 'string' ? settled : pair(settled)}`);
              continue;
            }
            for (const after of TEMPLATES) {
              const final = deploy(settled, after);
              if (typeof final === 'string' || !holds(final, after, settled)) {
                failures.push(`${path} -> ${after.name}: ${typeof final === 'string' ? final : pair(final)}`);
              }
            }
          }
        }
      }
    }
    // Both two-call windows must be reached: a policy removed from a
    // MessageBody subscription (clear, then reset the scope), and a policy added
    // to a subscription holding none (scope, then policy).
    expect(windows.some((w) => w.includes('MessageBody -> none after FilterPolicy'))).toBe(true);
    expect(windows.some((w) => w.startsWith('undefined|') && w.endsWith('after FilterPolicyScope'))).toBe(true);
    expect(failures).toEqual([]);
  });

  it('the reported path: MessageBody filter -> no filter -> attribute filter', () => {
    let live = subscribe({ name: 'blue/body', policy: BLUE, scope: 'MessageBody' });
    live = deploy(live, { name: 'none' }) as Live;
    // SNS no longer lists the scope, but it still holds one: it must be reset.
    expect(readback(live)['FilterPolicyScope']).toBeUndefined();
    expect(live.scope).toBe('MessageAttributes');
    live = deploy(live, { name: 'red', policy: RED }) as Live;
    expect(live).toEqual({ policy: JSON.stringify(RED), scope: 'MessageAttributes' });
  });
});
