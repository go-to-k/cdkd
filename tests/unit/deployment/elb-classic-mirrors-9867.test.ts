/**
 * go-to-k/cdkd#9867: a Classic ELB reads a policy back at properties the deploy did not send, so
 * the baseline kept there reported cdkd's own write as drift.
 *
 * Generated: two templates, an outside change between them, and each route that stores a baseline.
 * `cdkd drift` reports a property exactly where AWS then differs from the template.
 */
import { describe, expect, it } from 'vite-plus/test';
import { deploySentKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { withClassicElbMirrors } from '../../../src/provisioning/cloud-control/elb-classic-mirrors.js';
import { recordMirrorSources } from '../../../src/cli/commands/drift/baseline-keys.js';
import {
  type Bag, type Live, DEFAULT, PP, app, apply, attach, baselineOf, converge, defined, deploy, detach, driftOf, http, https,
  providerOf, read, record, recordOf, rollBack, ssl, sticky, wantedAt,
} from './_classic-elb-9867.js';

const port80 = (...policies: Bag[]): Bag => ({ Listeners: [http()], ...(policies.length > 0 && { Policies: policies }) });
const OLD_TLS = 'ELBSecurityPolicy-2015-05';
/** Another predefined policy, named like its reference as ELB's default is. */
function swapSsl(live: Live): void {
  live.policies.set(OLD_TLS, { type: 'SSLNegotiationPolicyType', value: OLD_TLS });
  attach(live, '443', OLD_TLS);
}
const sentKeysOf = async (state: ReturnType<typeof record>, now: Bag): Promise<string[]> => {
  const changes = [{ path: 'Listeners', stateValue: baselineOf(state)['Listeners'], awsValue: now['Listeners'] }];
  const outcome = { kind: 'drifted', logicalId: 'Lb', resourceType: 'x', changes, awsProperties: now, maskedPaths: new Set(), uncertifiedPaths: [] };
  return deploySentKeys(recordOf(state), outcome as never, providerOf(now) as never);
};
const start = (template: Bag): { live: Live; state: ReturnType<typeof record> } => {
  const live = apply(undefined, {}, template);
  return { live, state: record(template, read(live)) };
};

const CHANGES: Record<string, [Bag, Bag]> = {
  added: [port80(PP), port80(PP, sticky('st', ['80']))],
  renamed: [port80(PP, sticky('st', ['80'])), port80(PP, sticky('st2', ['80']))],
  removed: [port80(PP, sticky('st', ['80'])), port80(PP)],
  'Policies removed': [port80(PP, sticky('st', ['80'])), port80()],
  'attribute only': [port80(sticky('st', ['80'])), port80(sticky('st', ['80'], '90'))],
  'app cookie renamed': [port80(app('a', ['80'])), port80(app('a2', ['80']))],
  'ports moved': [
    { Listeners: [http(), http('8081')], Policies: [sticky('st', ['80']), app('a', ['8081'])] },
    { Listeners: [http(), http('8081')], Policies: [sticky('st', ['8081']), app('a', ['80'])] },
  ],
  'listener added with it': [port80(sticky('st', ['80'])), { Listeners: [http(), http('8081')], Policies: [sticky('st2', ['80', '8081'])] }],
  'listener removed with it': [
    { Listeners: [http(), http('8081')], Policies: [sticky('st', ['80', '8081'])] }, port80(sticky('st2', ['80'])),
  ],
  'beside a declared cookie policy': [
    { ...port80(PP), LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '30' }] },
    { ...port80(PP, sticky('st', ['80'])), LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '30' }] },
  ],
  'beside a changed cookie policy': [
    { ...port80(PP), LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '30' }] },
    { ...port80(PP, sticky('st', ['80'])), LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '40' }] },
  ],
  'listener attaches a cookie policy': [
    { ...port80(), LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '30' }] },
    { Listeners: [http('80', ['ck'])], LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '30' }] },
  ],
  'first TLS listener': [port80(PP), { Listeners: [http(), https()], Policies: [PP] }],
  'SSL policy attached': [{ Listeners: [https()], Policies: [PP] }, { Listeners: [https()], Policies: [PP, ssl('ssl', ['443'])] }],
  'SSL policy removed': [
    { Listeners: [https()], Policies: [ssl('ssl', ['443']), sticky('st', ['443'])] },
    { Listeners: [https()], Policies: [sticky('st', ['443'])] },
  ],
  'one of two renamed': [
    { Listeners: [https()], Policies: [ssl('ssl', ['443']), sticky('st', ['443'])] },
    { Listeners: [https()], Policies: [ssl('ssl2', ['443']), sticky('st', ['443'])] },
  ],
};
const ALL = Object.entries(CHANGES).map(([name, [before, after]]) => [name, before, after] as const);

describe('the baseline follows what the write moved at another property', () => {
  it.each(ALL)('%s', async (_name, before, after) => {
    const { live, state } = start(before);
    const moved = apply(live, before, after);
    const now = read(moved);
    expect(await driftOf(await deploy(state, after, now), now)).toEqual([]);
    expect(await driftOf(await converge(state, after, after, now), now)).toEqual([]);
    expect(await driftOf(await converge(state, after, after, now, true), now)).toEqual([]);
    const back = read(apply(moved, after, before));
    expect(await driftOf(await rollBack(state, after, back), back)).toEqual([]);
    expect(await driftOf(await rollBack(state, after, back, now), back)).toEqual([]);
    // Unread, the restored record holds what the deploy's snapshot had.
    expect(await driftOf(await rollBack(state, after, undefined, now), back)).toEqual([]);
  });

  /** What an earlier cdkd stored: the earlier value at each property it did not send. */
  it.each(ALL)('reads right against a baseline an earlier cdkd kept: %s', async (name, before, after) => {
    const { live, state } = start(before);
    const now = read(apply(live, before, after));
    const stale = { ...now };
    for (const key of Object.keys(after)) {
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) stale[key] = baselineOf(state)[key];
    }
    expect(await driftOf(record(after, stale), now)).toEqual([]);
    const next = { ...after, HealthCheck: { Target: 'TCP:80' } };
    const healed = await deploy(record(after, stale), next, now);
    expect(new Set((baselineOf(healed)['Listeners'] as Bag[]).flatMap((one) => one['PolicyNames'])), name).toEqual(
      new Set((now['Listeners'] as Bag[]).flatMap((one) => one['PolicyNames']))
    );
  });
});

describe('a change made outside cdkd stays reported', () => {
  const [before, after] = [port80(PP, sticky('st', ['80'])), port80({ ...PP, Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] }, sticky('st', ['80']))];

  it.each(['detached', 'deleted', 'replaced'] as const)('%s, after a deploy of another policy, and it can be reverted', async (how) => {
    const { live, state } = start(before);
    if (how === 'replaced') {
      live.policies.set('x', { type: live.policies.get('st')!.type, value: '5' });
      attach(live, '80', 'x');
    } else {
      if (how === 'deleted') live.policies.delete('st');
      detach(live, '80', 'st');
    }
    const now = read(apply(live, before, after));
    const next = await deploy(state, after, now);
    expect(await driftOf(next, now)).toContain('Listeners');
    if (how === 'deleted') expect(await driftOf(next, now)).toContain('LBCookieStickinessPolicy');
    // `--revert` refuses a key where AWS holds what the template attaches.
    expect(await sentKeysOf(next, now)).toEqual([]);
  });

  it.each(['none', 'deploy', 'fail', 'kill', 'roll back', 'roll back a snapshot'])('the SSL policy replaced by another predefined one (%s)', async (route) => {
    const pp = { ...PP, Attributes: [{ Name: 'ProxyProtocol', Value: 'false' }] };
    const [first, second] = [{ Listeners: [https()], Policies: [PP] }, { Listeners: [https()], Policies: [pp] }];
    const { live, state } = start(first);
    const forward = apply(live, first, second);
    swapSsl(live);
    swapSsl(forward);
    const now = read(route === 'none' ? live : route.startsWith('roll') ? apply(forward, second, first) : apply(live, first, second));
    const next =
      route === 'none' ? state
      : route === 'deploy' ? await deploy(state, second, now)
      : route.startsWith('roll') ? await rollBack(state, second, now, route === 'roll back' ? undefined : read(apply(start(first).live, first, second)))
      : await converge(state, second, second, now, route === 'kill');
    expect(await driftOf(next, now)).toContain('Listeners');
    expect(await sentKeysOf(next, now)).toEqual([]);
  });

  it('the policy detached under a name an earlier cdkd left', async () => {
    const own = port80(sticky('st', ['80']));
    const { live } = start(own);
    const stale = { ...read(live), Listeners: [{ ...http('80', ['old']), InstanceProtocol: 'HTTP' }] };
    detach(live, '80', 'st');
    const now = read(live);
    expect(await driftOf(record(own, stale), now)).toEqual(['Listeners']);
    expect(await driftOf(await deploy(record(own, stale), { ...own, HealthCheck: { Target: 'TCP:80' } }, now), now)).toEqual(['Listeners']);
  });

  it.each([undefined, 'fail'])('the settings of the first cookie policy a deploy added (%s)', async (route) => {
    const [first, second] = [port80(), port80(sticky('st', ['80']))];
    const { live, state } = start(first);
    const at = apply(live, first, second);
    const next = route === undefined ? await deploy(state, second, read(at)) : await converge(state, second, second, read(at));
    expect(await driftOf(next, read(at))).toEqual([]);
    at.policies.get('st')!.value = '90';
    expect(await driftOf(next, read(at))).toEqual(['LBCookieStickinessPolicy']);
  });

  it('a cookie policy of a record without a baseline', async () => {
    for (const [own, key] of [[port80(sticky('st', [])), 'LBCookieStickinessPolicy'], [port80(app('a', [])), 'AppCookieStickinessPolicy']] as const) {
      for (const ports of [undefined, []]) {
        const given = port80({ ...(own['Policies'] as Bag[])[0]!, ...(ports && { InstancePorts: ports }) });
        const { live } = start(given);
        expect(await driftOf(record(given, given), read(live))).toEqual([]);
        const name = [...live.policies.keys()][0]!;
        live.policies.get(name)!.value = '90';
        expect(await driftOf(record(given, given), read(live))).toEqual([key]);
        live.policies.delete(name);
        expect(await driftOf(record(given, given), read(live))).toEqual([key]);
      }
    }
  });

  it('keeps a masked name of a listener', () => {
    const own = port80(sticky('st', []));
    const { live } = start(own);
    const earlier = { ...read(live), Listeners: [http('80', ['***'])] };
    const sides = { declared: own, sentFrom: [], earlier, read: read(live) };
    expect(withClassicElbMirrors(recordOf(record(own)).resourceType, sides)['Listeners']).toEqual(earlier.Listeners);
  });

  it('never takes the text of a reference for a policy name', () => {
    const name = '{{resolve:secretsmanager:s}}';
    const own = port80(sticky(name, ['80']));
    const sides = { declared: own, sentFrom: [], earlier: own, read: read(start(port80(sticky('st', ['80']))).live) };
    expect(JSON.stringify(withClassicElbMirrors(recordOf(record(own)).resourceType, sides)['Listeners'])).not.toContain('resolve');
  });

  it.each(['renamed', 'removed'])('follows a policy whose cookie name is a reference: %s', async (how) => {
    const secret = '{{resolve:secretsmanager:s:SecretString:c}}';
    const [first, second] = [port80(app('a', ['80'], secret)), port80(...(how === 'renamed' ? [app('a2', ['80'], secret)] : []))];
    const { live, state } = start(first);
    const now = read(apply(live, first, second));
    expect(await driftOf(await deploy(state, second, now), now)).toEqual([]);
  });

  it.each([undefined, 'fail', 'kill'])('a policy AWS re-created without its listener (%s)', async (route) => {
    const [first, second] = [
      { Listeners: [http('80', [])], Policies: [sticky('st', ['80'])], LBCookieStickinessPolicy: [{ PolicyName: 'ck', CookieExpirationPeriod: '31' }] },
      { Listeners: [http('80', [])], Policies: [sticky('st', ['80'], '90')] },
    ];
    const { live, state } = start(first);
    live.policies.delete('st');
    detach(live, '80', 'st');
    const now = read(apply(live, first, second));
    const next = route === undefined ? await deploy(state, second, now) : await converge(state, second, second, now, route === 'kill');
    expect(await driftOf(next, now)).toEqual(['Listeners']);
  });

  it('the name of a policy accepted from AWS stays with its policy', async () => {
    const { live, state } = start(port80());
    live.policies.set('x', { type: 'LBCookieStickinessPolicyType', value: '5' });
    attach(live, '80', 'x');
    const held = read(live);
    const accepted: Bag = { ...baselineOf(state), Listeners: held['Listeners'] };
    recordMirrorSources(recordOf(state).resourceType, accepted, ['Listeners'], held);
    expect(accepted['LBCookieStickinessPolicy']).toEqual([{ PolicyName: 'x', CookieExpirationPeriod: '5' }]);
    expect(await driftOf(record(port80(), accepted), held)).toEqual([]);
    live.policies.delete('x');
    detach(live, '80', 'x');
    expect(await driftOf(record(port80(), accepted), read(live))).toEqual(['LBCookieStickinessPolicy', 'Listeners']);
  });
});

let seed = Number(process.env['CDKD_PBT_SEED'] ?? 22);
const pick = (count: number): number => (seed = (seed * 48271) % 2147483647) % count;
const some = (percent: number): boolean => pick(100) < percent;

function template(): Bag {
  const ports = ['80', ...(some(50) ? ['8081'] : []), ...(some(50) ? ['443'] : [])];
  const free = (): string[] => ports.filter(() => some(50));
  const cookies = some(40) ? [{ PolicyName: 'ck', CookieExpirationPeriod: String(30 + pick(2)) }] : undefined;
  const policies: Bag[] = [];
  const taken = free();
  if (some(60)) policies.push(sticky(some(50) ? 'st' : 'st2', taken, some(50) ? '60' : '90'));
  if (some(40)) policies.push(app(some(50) ? 'a' : 'a2', free()));
  if (ports.includes('443') && some(60)) policies.push(ssl(some(50) ? 'ssl' : 'ssl2', ['443']));
  if (some(50)) policies.push(PP);
  const own = cookies && !(taken.includes('80') && policies.some((one) => String(one['PolicyName']).startsWith('st'))) && some(60);
  return {
    Listeners: ports.map((port) => (port === '443' ? https() : http(port, port === '80' ? (own ? ['ck'] : some(30) ? [] : undefined) : undefined))),
    ...(policies.length > 0 && { Policies: policies }),
    ...(cookies && { LBCookieStickinessPolicy: cookies }),
  };
}

const OUTSIDE = ['nothing', 'attach', 'detach', 'delete', 'edit', 'swap'] as const;
function changeOutside(live: Live, how: (typeof OUTSIDE)[number]): void {
  const ports = [...live.listeners.keys()];
  const port = ports[pick(ports.length)]!;
  const cookies = [...live.policies].filter(([, one]) => one.type.includes('Cookie')).map(([name]) => name);
  const name = cookies[pick(Math.max(cookies.length, 1))];
  if (how === 'attach') {
    live.policies.set('x', { type: 'LBCookieStickinessPolicyType', value: '5' });
    attach(live, port, 'x');
  } else if (how === 'detach') {
    const at = ports.find((one) => live.listeners.get(one)!.names.length > 0) ?? port;
    detach(live, at, live.listeners.get(at)!.names[0] ?? '');
  }
  else if (how === 'delete' && name !== undefined) {
    live.policies.delete(name);
    for (const one of ports) detach(live, one, name);
  } else if (how === 'edit' && name !== undefined) live.policies.get(name)!.value = '7';
  else if (how === 'swap' && ports.includes('443')) swapSsl(live);
}

/** The properties where AWS differs from the template, as `cdkd drift` compares them. */
function differs(live: Live, own: Bag, known: Bag, isKnown: (port: string) => boolean = () => true): string[] {
  const out: string[] = [];
  const same = (a: unknown[], b: unknown[]): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const wanted = defined(own);
  const isOff = [...live.listeners].filter(([port]) => isKnown(port)).some(([port, one]) => {
    const expected = [...wantedAt(own, port)];
    if (one.protocol === 'HTTPS' && !expected.some((name) => wanted.get(name)?.type.startsWith('SSL'))) expected.push(DEFAULT);
    return !same(one.names, expected);
  });
  if (isOff) out.push('Listeners');
  for (const [key, type] of [['LBCookieStickinessPolicy', 'LBCookie'], ['AppCookieStickinessPolicy', 'AppCookie']] as const) {
    const of = (all: Live['policies']): string[] => [...all].filter(([, one]) => one.type.startsWith(type)).map(([name, one]) => `${name}=${one.value}`);
    // An undeclared key captured empty is not compared.
    if (own[key] === undefined && (known[key] as unknown[]).length === 0) continue;
    if (!same(of(live.policies), of(wanted))) out.push(key);
  }
  return out;
}

describe('any two templates, any outside change, any route', () => {
  it('reports exactly where AWS differs from the template', async () => {
    const seen = new Map<string, number>();
    for (let i = 0; i < 600; i++) {
      const [first, second, third] = [template(), template(), template()];
      const how = OUTSIDE[pick(OUTSIDE.length)]!;
      const route = ['deploy', 'fail', 'kill', 'fail then update', 'roll back', 'roll back a snapshot'][pick(6)]!;
      const { live, state } = start(first);
      const isBack = route.startsWith('roll');
      const isMore = route === 'fail then update';
      let now: Live;
      if (isBack || isMore) {
        now = apply(live, first, second);
        const snapshot = read(now);
        changeOutside(now, how);
        const last = isBack ? first : third;
        now = apply(now, second, last);
        const next = isBack
          ? await rollBack(state, second, read(now), route === 'roll back' ? undefined : snapshot)
          : await converge(state, second, third, read(now));
        await check(next, now, last);
      } else {
        changeOutside(live, how);
        now = apply(live, first, second);
        await check(route === 'deploy' ? await deploy(state, second, read(now)) : await converge(state, second, second, read(now), route === 'kill'), now, second);
      }
      async function check(next: ReturnType<typeof record>, at: Live, own: Bag): Promise<void> {
        const reported = (await driftOf(next, read(at))).filter((key) => key !== 'Policies' || how === 'nothing');
        const off = differs(at, own, baselineOf(next));
        const text = JSON.stringify({ i, how, route, first, second, third, live: read(at), baseline: baselineOf(next) }, null, 1);
        expect(off, text).toEqual(expect.arrayContaining(reported));
        // A cookie policy's own settings are compared again where the deploy left their property alone.
        const isLeftAlone = (key: string): boolean =>
          key === 'Listeners' || 
          (route === 'deploy' &&
            JSON.stringify(first[key]) === JSON.stringify(own[key]));
        // No baseline says what AWS held at a listener that only an unfinished deploy added.
        const isKnown = (port: string): boolean => !isMore || (first['Listeners'] as Bag[]).some((one) => one['LoadBalancerPort'] === port);
        const must = differs(at, own, baselineOf(next), isKnown).filter(isLeftAlone);
        expect(reported, text).toEqual(expect.arrayContaining(must));
        const key = `${how} ${reported.length > 0 ? 'reported' : 'clean'}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }
    expect(seen.get('nothing reported')).toBeUndefined();
    for (const how of OUTSIDE.slice(1)) expect(seen.get(`${how} reported`), how).toBeGreaterThan(0);
  });
});
