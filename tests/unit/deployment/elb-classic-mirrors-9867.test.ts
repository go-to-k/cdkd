/**
 * go-to-k/cdkd#9867: a Classic ELB reads a policy back at properties the deploy did not send, so
 * the baseline kept there reported cdkd's own write as drift.
 *
 * Generated: two templates, an outside change between them, and each route that stores a baseline.
 * `cdkd drift` reports a property exactly where AWS then differs from the template.
 */
import { describe, expect, it } from 'vite-plus/test';
import { deploySentKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import { maskedCopiesIn, withClassicElbMirrors } from '../../../src/provisioning/cloud-control/elb-classic-mirrors.js';
import { recordMirrorSources } from '../../../src/cli/commands/drift/baseline-keys.js';
import {
  type Bag, type Live, DEFAULT, ELB, PP, app, apply, attach, baselineOf, converge, defined, deploy, detach, driftOf, http, https,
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

  const SECRET = '{{resolve:secretsmanager:s:SecretString:c}}';
  /** As drift reads a saved baseline: the reference has its value again. */
  const resolved = (state: ReturnType<typeof record>, value = 'mycookie'): ReturnType<typeof record> =>
    record(recordOf(state).properties, JSON.parse(JSON.stringify(baselineOf(state)).replaceAll(SECRET, value)) as Bag);
  const secretApp = (name: string, value: string = SECRET): Bag => port80(app(name, ['80'], value));

  const FOLLOWS = ['renamed', 'removed', 'left alone'].flatMap((how) =>
    ['mycookie', SECRET].flatMap((stored) => ['deploy', 'fail', 'kill'].map((route) => [how, stored, route] as const)));
  it.each(FOLLOWS)('follows a policy whose cookie name is a reference: %s, stored %s, %s', async (how, stored, route) => {
    // AWS and the update have the value, the record its reference.
    const of = (value: string): Bag =>
      how === 'removed' ? port80(PP) : { ...port80(PP, app(how === 'renamed' ? 'a2' : 'a', ['80'], value)), ...(how === 'left alone' && { HealthCheck: { Target: 'TCP:80' } }) };
    const first = (value: string): Bag => port80(PP, app('a', ['80'], value));
    const live = apply(undefined, {}, first('mycookie'));
    const state = record(first(SECRET), { ...read(live), AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: stored }] });
    const at = apply(live, first('mycookie'), of('mycookie'));
    const next = route === 'deploy' ? await deploy(state, of(SECRET), read(at)) : await converge(state, of(SECRET), of(SECRET), read(at), route === 'kill');
    expect(await driftOf(resolved(next), read(at))).toEqual([]);
    if (how === 'removed') return;
    at.policies.get(how === 'renamed' ? 'a2' : 'a')!.value = 'other';
    expect(await driftOf(resolved(next), read(at))).toEqual(['AppCookieStickinessPolicy']);
    const later = await deploy(next, { ...of(SECRET), HealthCheck: { Target: 'TCP:81' } }, read(at));
    expect(await driftOf(resolved(later), read(at))).toEqual(['AppCookieStickinessPolicy']);
  });

  it.each([false, true])('a cookie name moved to a reference is never taken from the read (killed: %s)', async (killed) => {
    const live = apply(undefined, {}, secretApp('a', 'old'));
    const state = record(secretApp('a', 'old'), read(live));
    const at = apply(live, secretApp('a', 'old'), secretApp('a', 'mycookie'));
    const next = await converge(state, secretApp('a'), secretApp('a'), read(at), killed);
    expect(JSON.stringify(baselineOf(next)['AppCookieStickinessPolicy'])).not.toContain('mycookie');
    at.policies.get('a')!.value = 'other';
    expect(await driftOf(resolved(next), read(at))).toContain('AppCookieStickinessPolicy');
  });

  it('a rollback restores the reference from before the deploy', async () => {
    const [one, two] = ['{{resolve:secretsmanager:one}}', '{{resolve:secretsmanager:two}}'];
    const stored = (value: string): Bag => ({ ...read(apply(undefined, {}, secretApp('a', 'x'))), AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: value }] });
    const back = read(apply(undefined, {}, secretApp('a', 'first')));
    const next = await rollBack(record(secretApp('a', one), stored(one)), secretApp('a', two), back, stored(two));
    expect(JSON.stringify(baselineOf(next))).not.toContain('two');
  });

  it('a masked cookie policy beside a declared one stays listed', () => {
    const own = { ...secretApp('a', '***'), AppCookieStickinessPolicy: [{ PolicyName: 'k', CookieName: 'k' }] };
    const sides = { declared: own, sentFrom: [], earlier: own, read: read(apply(undefined, {}, secretApp('a', 'mycookie'))) };
    expect(withClassicElbMirrors(ELB, sides)['AppCookieStickinessPolicy']).toEqual([{ PolicyName: 'k', CookieName: 'k' }, { PolicyName: 'a', CookieName: '***' }]);
  });

  it.each([SECRET, '***'])('a record without a baseline compares the policies beside a hidden setting (%s)', async (hidden) => {
    const of = (value: string, plain = 'c'): Bag => port80(app('a', ['80'], value), app('b', [], plain));
    const own = of(hidden);
    const live = (plain?: string): Bag => read(apply(undefined, {}, of('mycookie', plain)));
    expect(await driftOf(record(own, own), live())).toEqual([]);
    expect(await driftOf(record(own, own), live('outside'))).toEqual(['AppCookieStickinessPolicy']);
    const pair = await providerOf({}).canonicalizeDriftPair(ELB, own, live('outside'), own);
    expect(JSON.stringify(pair)).not.toContain('mycookie');
    // Beside a policy the template declares at that property itself.
    const both = { ...port80(app('a', ['80'], hidden)), AppCookieStickinessPolicy: [{ PolicyName: 'k', CookieName: 'k' }] };
    const now = read(apply(undefined, {}, { ...both, ...port80(app('a', ['80'], 'mycookie')) }));
    expect(await driftOf(record(both, both), now)).toEqual([]);
  });

  it('a session cookie policy has no setting, and one set outside cdkd is reported', async () => {
    const own = { Listeners: [http('80', ['session'])], LBCookieStickinessPolicy: [{ PolicyName: 'session' }] };
    const now = (more: Bag): Bag => ({ Listeners: [http('80', ['session'])], Policies: [], LBCookieStickinessPolicy: [{ PolicyName: 'session', ...more }] });
    expect(await driftOf(record(own, now({})), now({}))).toEqual([]);
    expect(await driftOf(record(own, now({})), now({ CookieExpirationPeriod: '60' }))).toEqual(['LBCookieStickinessPolicy']);
  });

  it.each(['added', 'renamed'])('a policy whose name is a reference is saved by it at the listener: %s', async (how) => {
    const first = how === 'added' ? port80() : port80(app('st', ['80']));
    const { live, state } = start(first);
    const now = read(apply(live, first, port80(app('hidden', ['80']))));
    const next = await deploy(state, port80(app(SECRET, ['80'])), now);
    expect((baselineOf(next)['Listeners'] as Bag[])[0]!['PolicyNames']).toEqual([SECRET]);
    expect(await driftOf(resolved(next, 'hidden'), now)).toEqual([]);
  });

  it('a policy whose name is a reference is not listed at its own key, nor added beside its value', async () => {
    const [own, now] = [port80(app(SECRET, ['80'])), read(apply(undefined, {}, port80(app('hidden', ['80']))))];
    expect(await driftOf(record(own, own), now)).toEqual(['Listeners']);
    const next = await deploy(record(own, now), { ...own, HealthCheck: { Target: 'TCP:80' } }, now);
    expect(baselineOf(next)['Listeners']).toEqual(now['Listeners']);
    const sides = { declared: own, sentFrom: [own], earlier: now, read: now };
    expect(withClassicElbMirrors(ELB, sides)['Listeners']).toEqual(now['Listeners']);
  });

  it('a mask gives way to the setting the template has now', async () => {
    const masked = { ...read(apply(undefined, {}, secretApp('a', 'old'))), AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: '***' }] };
    const now = read(apply(undefined, {}, secretApp('a', 'plain')));
    const next = await deploy(record(secretApp('a', '***'), masked), secretApp('a', 'plain'), now);
    expect(baselineOf(next)['AppCookieStickinessPolicy']).toEqual(now['AppCookieStickinessPolicy']);
  });

  it('a hidden setting the template declares at the property itself is compared as before', async () => {
    const own = { ...port80(), AppCookieStickinessPolicy: [{ PolicyName: 'k', CookieName: '***' }] };
    const now = read(apply(undefined, {}, { ...own, AppCookieStickinessPolicy: [{ PolicyName: 'k', CookieName: 'c' }] }));
    const pair = await providerOf({}).canonicalizeDriftPair(ELB, own, now, own);
    expect(pair.aws['AppCookieStickinessPolicy']).toEqual(now['AppCookieStickinessPolicy']);
  });

  it('a setting changed outside cdkd and accepted stays accepted', async () => {
    const own = port80(sticky('st', ['80']));
    const { live } = start(own);
    live.policies.get('st')!.value = '7';
    const now = read(live);
    expect(await driftOf(await deploy(record(own, now), { ...own, HealthCheck: { Target: 'TCP:80' } }, now), now)).toEqual([]);
  });

  it('a policy detached outside cdkd and accepted is not attached again', async () => {
    const own = port80(sticky('st', ['80']));
    const { live, state } = start(own);
    detach(live, '80', 'st');
    const now = read(live);
    // Accept removes the member AWS no longer lists.
    const accepted: Bag = { ...baselineOf(state), Listeners: [http()] };
    recordMirrorSources(ELB, accepted, ['Listeners'], now, own);
    expect(accepted['Listeners']).toEqual([http('80', [])]);
    expect(await driftOf(record(own, accepted), now)).toEqual([]);
  });

  it('a detach whose report was not accepted stays reported', async () => {
    const own = port80(sticky('st', ['80']));
    const { live } = start(own);
    detach(live, '80', 'st');
    const [now, before] = [read(live), { ...read(start(own).live), Listeners: [http()] }];
    for (const [address, expected] of [['HealthCheck', [http()]], ['Listeners', [http('80', [])]]] as const) {
      const accepted: Bag = { ...before };
      recordMirrorSources(ELB, accepted, [address], now, own);
      expect(accepted['Listeners']).toEqual(expected);
    }
  });

  it('an SSL policy accepted beside a secret has its reference masked', () => {
    const { live } = start({ Listeners: [https()] });
    const before = read(live);
    swapSsl(live);
    const accepted: Bag = { ...before, Listeners: read(live)['Listeners'] };
    recordMirrorSources(ELB, accepted, ['Listeners'], read(live), { Tags: [{ Key: 'k', Value: SECRET }] });
    expect((accepted['Policies'] as Bag[]).at(-1)).toMatchObject({ PolicyName: OLD_TLS, Attributes: [{ Name: 'Reference-Security-Policy', Value: '***' }] });
    expect(maskedCopiesIn(ELB, accepted, before)).toEqual([['Policies', (accepted['Policies'] as Bag[]).length - 1, 'Attributes', 0, 'Value']]);
  });

  it('takes the policies of the template, not of a read baseline or an earlier template', async () => {
    const now = read(apply(undefined, {}, secretApp('a', 'mycookie')));
    const stale = { ...now, Listeners: [http('80', ['gone'])] };
    expect(await driftOf(record(secretApp('a'), stale), now)).toEqual([]);
    const sides = { declared: secretApp('a2'), sentFrom: [secretApp('a')], earlier: secretApp('a', 'mycookie'), read: read(apply(undefined, {}, secretApp('a2', 'mycookie'))) };
    expect((withClassicElbMirrors(ELB, sides)['Listeners'] as Bag[])[0]!['PolicyNames']).toEqual(['a2']);
  });

  it('drift itself hides and names a mask the record marks', async () => {
    const own = secretApp('a', '***');
    const now = read(apply(undefined, {}, secretApp('a', 'edited')));
    const was = { ...now, AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: '***' }] };
    const pairOf = (marks?: (string | number)[][]) => providerOf({}).canonicalizeDriftPair(ELB, was, now, own, { observedMaskedLeaves: marks } as object);
    expect((await pairOf([['AppCookieStickinessPolicy', 0, 'CookieName']])).aws['AppCookieStickinessPolicy']).toEqual(now['AppCookieStickinessPolicy']);
    expect((await pairOf()).aws['AppCookieStickinessPolicy']).toEqual(was['AppCookieStickinessPolicy']);
  });

  it('a revert never gets a reference as a policy name', async () => {
    const [own, now] = [port80(app(SECRET, ['80'])), read(apply(undefined, {}, port80(app('hidden', ['80']))))];
    const was = { ...now, Listeners: [http('80', ['old'])], AppCookieStickinessPolicy: [{ PolicyName: SECRET, CookieName: 'c' }] };
    const pair = await providerOf({}).canonicalizeDriftPair(ELB, was, now, own);
    expect(JSON.stringify(pair.baseline['Listeners'])).not.toContain('resolve');
  });

  it('an accepted baseline has the reference of a setting, never AWS\'s value', () => {
    const now = read(apply(undefined, {}, secretApp('a', 'mycookie')));
    const accepted = { ...now };
    recordMirrorSources(ELB, accepted, ['Listeners'], now, secretApp('a'));
    expect(accepted['AppCookieStickinessPolicy']).toEqual([{ PolicyName: 'a', CookieName: SECRET }]);
  });

  it('a reference for a policy name moves to another reference', () => {
    const [one, two] = ['{{resolve:secretsmanager:one}}', '{{resolve:secretsmanager:two}}'];
    const at = (name: string): Bag => read(apply(undefined, {}, port80(app(name, ['80']))));
    const sides = { declared: port80(app(two, ['80'])), sentFrom: [port80(app(one, ['80']))], earlier: at(one), read: at(two) };
    expect(withClassicElbMirrors(ELB, sides)['Listeners']).toEqual(at(two)['Listeners']);
  });

  it('a policy name from a reference, in a record without a baseline', async () => {
    const of = (name: string): Bag => port80(app(name, ['80']));
    const live = apply(undefined, {}, of('mycookie'));
    const state = record(of(SECRET), of('mycookie'));
    expect(await driftOf(state, read(live))).toEqual([]);
    live.policies.delete('mycookie');
    detach(live, '80', 'mycookie');
    expect(await driftOf(state, read(live))).toEqual(['AppCookieStickinessPolicy', 'Listeners']);
  });

  it('a resolved cookie name, in a record without a baseline', async () => {
    const [own, live] = [secretApp('a'), apply(undefined, {}, secretApp('a', 'mycookie'))];
    expect(await driftOf(record(own, secretApp('a', 'mycookie')), read(live))).toEqual([]);
    live.policies.get('a')!.value = 'other';
    expect(await driftOf(record(own, secretApp('a', 'mycookie')), read(live))).toEqual(['AppCookieStickinessPolicy']);
  });

  it.each([[SECRET, true], ['c', false]])('an accepted name takes no setting of its policy beside a secret (%s)', async (value, isHidden) => {
    const own = port80(app('a', [], value));
    const from = { ...read(start(port80()).live), Listeners: [http('80', ['x'])], AppCookieStickinessPolicy: [{ PolicyName: 'x', CookieName: 'mycookie' }] };
    const accepted: Bag = { ...from, AppCookieStickinessPolicy: [] };
    recordMirrorSources(ELB, accepted, ['Listeners'], from, own);
    expect(accepted['AppCookieStickinessPolicy']).toEqual([{ PolicyName: 'x', CookieName: isHidden ? '***' : 'mycookie' }]);
    const { live } = start(port80());
    live.policies.set('x', { type: 'AppCookieStickinessPolicyType', value: 'mycookie' });
    attach(live, '80', 'x');
    const state = record({ ...port80(), Tags: [{ Key: 'k', Value: value }] }, { ...accepted, Listeners: read(live)['Listeners'] });
    expect(await driftOf(state, read(live))).toEqual([]);
    const own2 = { ...recordOf(state).properties, HealthCheck: { Target: 'TCP:80' } };
    for (const next of [await deploy(state, own2, read(live)), await converge(state, own2, own2, read(live)), await converge(state, own2, own2, read(live), true), await rollBack(state, own2, read(live))]) {
      expect(baselineOf(next)['AppCookieStickinessPolicy']).toEqual(accepted['AppCookieStickinessPolicy']);
    }
    live.policies.delete('x');
    detach(live, '80', 'x');
    expect(await driftOf(state, read(live))).toEqual(['AppCookieStickinessPolicy', 'Listeners']);
  });

  it.each(['detached', 'attached'])('a policy of the template %s outside cdkd and accepted stays accepted', async (how) => {
    const own = port80(sticky('st', how === 'detached' ? ['80'] : []));
    const { live } = start(own);
    if (how === 'detached') detach(live, '80', 'st');
    else attach(live, '80', 'st');
    const now = read(live);
    expect(await driftOf(record(own, now), now)).toEqual([]);
    expect(await driftOf(await deploy(record(own, now), { ...own, HealthCheck: { Target: 'TCP:80' } }, now), now)).toEqual([]);
  });

  it.each(['no baseline', 'deploy'])('the reference of an SSL policy changed outside cdkd (%s)', async (route) => {
    const own = { Listeners: [https()], Policies: [ssl('ssl', ['443'])] };
    const { live, state } = start(own);
    live.policies.get('ssl')!.value = OLD_TLS;
    const now = read(live);
    const next = route === 'deploy' ? await deploy(state, { ...own, HealthCheck: { Target: 'TCP:80' } }, now) : record(own, own);
    expect(await driftOf(next, now)).toEqual(['Policies']);
  });

  it('a listener of protocol SSL takes the default as HTTPS does', async () => {
    const at = { ...https(), Protocol: 'SSL', InstanceProtocol: 'TCP' };
    const [first, second] = [{ Listeners: [at], Policies: [ssl('ssl', ['443']), PP] }, { Listeners: [at], Policies: [PP] }];
    const { live, state } = start(first);
    const now = read(apply(live, first, second));
    expect(await driftOf(await deploy(state, second, now), now)).toEqual([]);
  });

  it('a write AWS does not show yet stays in the baseline', async () => {
    const [first, second] = [port80(sticky('st', ['80'])), port80(sticky('st2', ['80']))];
    const { live, state } = start(first);
    const now = apply(live, first, second);
    now.policies.delete('st2');
    detach(now, '80', 'st2');
    expect(await driftOf(await deploy(state, second, read(now)), read(now))).toEqual(['LBCookieStickinessPolicy', 'Listeners']);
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
  const others = (all: Live['policies']): string[] =>
    [...all].filter(([name, one]) => !one.type.includes('Cookie') && name !== DEFAULT).map(([name, one]) => `${name}=${one.value}`);
  if ((known['Policies'] !== undefined) && !same(others(live.policies), others(wanted))) out.push('Policies');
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
        const reported = (await driftOf(next, read(at)));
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
