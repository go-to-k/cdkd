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
