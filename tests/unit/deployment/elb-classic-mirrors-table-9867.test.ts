/**
 * go-to-k/cdkd#9867: every writer of a Classic ELB baseline x a policy setting that can be compared,
 * is masked or is a reference x a baseline that lists the policy where AWS does, or does not.
 * Comparable: `cdkd drift` is right. Hidden: the same output as without the rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

const rule = vi.hoisted(() => ({ on: true }));
vi.mock('../../../src/provisioning/cloud-control/elb-classic-mirrors.js', async (load) => {
  const real = await load<typeof import('../../../src/provisioning/cloud-control/elb-classic-mirrors.js')>();
  return {
    ...real,
    withClassicElbMirrors: ((type, sides) => (rule.on ? real.withClassicElbMirrors(type, sides) : sides.earlier)) as typeof real.withClassicElbMirrors,
    recordAttachedPolicies: ((...args) => (rule.on ? real.recordAttachedPolicies(...args) : undefined)) as typeof real.recordAttachedPolicies,
    listsDeclaredPolicy: ((...args) => rule.on && real.listsDeclaredPolicy(...args)) as typeof real.listsDeclaredPolicy,
    hasHiddenPolicy: ((bags) => !rule.on || real.hasHiddenPolicy(bags)) as typeof real.hasHiddenPolicy,
  };
});
vi.mock('../../../src/cli/config-loader.js', () => ({ resolveStateBucketWithDefault: vi.fn(async () => 'b') }));
vi.mock('../../../src/utils/aws-clients.ts', () => {
  const clients = { s3: {}, iam: { send: vi.fn() }, destroy: vi.fn() };
  return {
    AwsClients: vi.fn(() => clients), setAwsClients: vi.fn(), getAwsClients: vi.fn(() => clients),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  };
});
const backend = vi.hoisted(() => ({
  destroyClient: vi.fn(), getState: vi.fn(), verifyBucketExists: vi.fn(async () => undefined), saveState: vi.fn(),
  listStacks: vi.fn(async () => [{ stackName: 'S', region: 'us-east-1' }]),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({ S3StateBackend: vi.fn(() => backend) }));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({ acquireLock: vi.fn(async () => true), getLockInfo: vi.fn(), releaseLock: vi.fn() })),
}));
const routed = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => routed.provider,
    getProviderFor: () => ({ provider: routed.provider, provisionedBy: 'cc-api' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})), registerAllProviders: vi.fn(),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { unsentKeys } from '../../../src/deployment/unsent-baseline.js';
import {
  type Bag, type Live, ELB, PP, app, apply, attach, converge, deploy, detach, http, https, providerOf, read,
  record, recordOf, rollBack, ssl, sticky,
} from './_classic-elb-9867.js';

let printed = '';
beforeEach(() => {
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string) => (printed += text) !== '') as never);
  for (const how of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, how).mockImplementation((text: unknown) => void (printed += `${String(text)}\n`));
  }
});
afterEach(() => {
  rule.on = true;
  vi.restoreAllMocks();
});

type Records = ReturnType<typeof record>;
/** What `cdkd drift` with `args` prints, sends and saves. */
async function drift(state: Records, now: Bag, args: string[]) {
  const update = vi.fn(async (..._args: unknown[]) => ({ physicalId: 'lb-1', wasReplaced: false }));
  routed.provider = Object.assign(providerOf(now), { update });
  const stack = { version: 2, stackName: 'S', region: 'us-east-1', resources: structuredClone(state), outputs: {}, lastModified: 0 };
  backend.getState.mockReset().mockResolvedValue({ state: stack as unknown as StackState, etag: '"1"' });
  backend.saveState.mockReset().mockResolvedValue('"2"');
  printed = '';
  try {
    await createDriftCommand().exitOverride().parseAsync(['S', '--state-bucket', 'b', '--region', 'us-east-1', ...args], { from: 'user' });
  } catch (error) {
    const { name, message } = error as Error;
    // `drift` exits non-zero over drift, and a refused revert is an outcome to compare.
    if (message !== '__exit__') printed += `${name}: ${message}`;
  }
  const saved = backend.saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
  return { printed, sent: update.mock.calls.map((call) => call[3] as Bag), state: (saved?.resources ?? state) as Records };
}

const VALUE = 'mycookie';
const HIDDEN = { masked: '***', referenced: '{{resolve:secretsmanager:s:SecretString:c}}' } as const;
/** Where a policy can hide something, as the record has it for `value`. */
const PLACES: Record<string, (value: string) => Bag> = {
  'cookie name': (value) => ({ Listeners: [http()], Policies: [app('a', ['80'], value), PP] }),
  'cookie name of an unattached policy': (value) => ({ Listeners: [http()], Policies: [sticky('st', ['80']), app('a', [], value)] }),
  'cookie name at its own key': (value) => ({ Listeners: [http()], Policies: [sticky('st', ['80'])], AppCookieStickinessPolicy: [{ PolicyName: 'k', CookieName: value }] }),
  'policy name': (value) => ({ Listeners: [http()], Policies: [app(value, ['80'])] }),
  'policy name at the listener': (value) => ({ Listeners: [http('80', [value])], AppCookieStickinessPolicy: [{ PolicyName: VALUE, CookieName: 'c' }] }),
  'SSL policy': (value) => ({ Listeners: [https()], Policies: [ssl('ssl', ['443'], value)] }),
};
const more = (own: Bag): Bag => ({
  ...own,
  Listeners: [...(own['Listeners'] as Bag[]), http('8081')],
  Policies: [...((own['Policies'] ?? []) as Bag[]), sticky('st9', ['8081'])],
});
/** AWS's text as a record of it holds it. */
const recorded = (bag: Bag, value: string): Bag => JSON.parse(JSON.stringify(bag).replaceAll(VALUE, value)) as Bag;

interface Case {
  before: Bag;
  after: Bag;
  /** AWS after the write, with a policy detached outside cdkd or not. */
  live: Live;
  state: Records;
}
const WRITERS: Record<string, (given: Case) => Promise<unknown>> = {
  deploy: ({ after, live, state }) => deploy(state, after, read(live)),
  'unchanged deploy': ({ before, state, live }) => converge(state, before, before, read(live)),
  'deploy after a killed one': ({ after, state, live }) => converge(state, after, after, read(live), true),
  rollback: ({ after, state, live }) => rollBack(state, after, read(live)),
  accept: ({ state, live }) => drift(state, read(live), ['--accept', '--yes']),
  revert: ({ state, live }) => drift(state, read(live), ['--revert', '--yes']),
  report: ({ state, live }) => drift(state, read(live), []),
  import: async ({ after, live }) => {
    const { observedProperties: _none, ...resource } = recordOf(record(after));
    return baselineHoldingExpected({
      logicalId: 'Lb', record: resource, read: read(live), provider: providerOf(read(live)) as never,
      readContext: { siblings: {}, afterOwnWrite: true } as never, settle: undefined, against: 'template',
    });
  },
};
const GOES_BACK = ['unchanged deploy', 'rollback', 'accept', 'revert', 'report'];

const BASELINES = ['as AWS lists it', 'none', 'left by an earlier cdkd', 'with every value in the open'] as const;
type Baseline = (typeof BASELINES)[number];

/** An earlier cdkd kept the lists from before the policy where the template does not name it. */
const withoutPolicy = (now: Bag, own: Bag): Bag => ({
  ...now,
  Listeners: (now['Listeners'] as Bag[]).map((one, i) => ({ ...one, ...(!(own['Listeners'] as Bag[])[i]?.['PolicyNames'] && { PolicyNames: [] }) })),
  LBCookieStickinessPolicy: [],
  ...(!own['AppCookieStickinessPolicy'] && { AppCookieStickinessPolicy: [] }),
});

const OUTSIDE = ['nothing', 'detached', 'edited', 'attached'] as const;
type Outside = (typeof OUTSIDE)[number];
function changeOutside(live: Live, how: Outside): void {
  const [port, { names }] = [...live.listeners][0]!;
  if (how === 'detached') detach(live, port, names[0]!);
  if (how === 'edited') for (const one of live.policies.values()) if (one.type.includes('Cookie')) one.value = '7';
  if (how === 'attached') {
    live.policies.set('x', { type: 'AppCookieStickinessPolicyType', value: 'byhand' });
    attach(live, port, 'x');
  }
}

function given(place: string, [from, to]: readonly [string, string], writer: string, baseline: Baseline, how: Outside, isMarked: boolean): Case {
  const own = PLACES[place]!;
  const [before, after] = [own(from), more(own(to))];
  const live = apply(undefined, {}, own(VALUE));
  const listed = recorded(read(live), from);
  const state = record(before, baseline === 'none' ? undefined : baseline === 'as AWS lists it' ? listed : baseline === 'left by an earlier cdkd' ? withoutPolicy(listed, before) : read(live));
  // A cookie policy an earlier capture took for someone else's.
  if (isMarked) {
    Object.assign(recordOf(state), {
      undeclaredWrittenKeys: ['LBCookieStickinessPolicy', 'AppCookieStickinessPolicy'].filter((key) => before[key] === undefined),
    });
  }
  const now = GOES_BACK.includes(writer) ? live : apply(live, own(VALUE), more(own(VALUE)));
  changeOutside(now, how);
  return { before, after, live: now, state };
}

const CELLS = [false, true].flatMap((isMarked) => Object.keys(PLACES).flatMap((place) =>
  Object.keys(WRITERS).flatMap((writer) => BASELINES.map((baseline) => [place, writer, baseline, isMarked] as const))));

describe('a hidden policy setting leaves every writer as it was', () => {
  it.each(CELLS)('%s, %s, baseline: %s, marked: %s', async (place, writer, baseline, isMarked) => {
    for (const hidden of Object.values(HIDDEN)) {
      // The record's own setting, or only the one the write started from, is hidden or plain.
      const other = writer === 'rollback' ? [hidden, VALUE] as const : [VALUE, hidden] as const;
      const isOneSided = ['deploy', 'deploy after a killed one', 'rollback'].includes(writer);
      for (const pair of [[hidden, hidden] as const, ...(isOneSided ? [other] : [])]) {
        for (const how of OUTSIDE) {
          const results = [];
          for (const on of [true, false]) {
            rule.on = on;
            results.push(await WRITERS[writer]!(given(place, pair, writer, baseline, how, isMarked)));
          }
          expect(results[0], `${pair.join()} ${how}`).toEqual(results[1]);
        }
      }
    }
  });

  const LB_COOKIES = [[], [sticky('st7', [])], [sticky('st7', ['8081'])], [sticky('st8', ['8081'])]];
  const MOVES = LB_COOKIES.flatMap((_from, from) => LB_COOKIES.flatMap((_to, to) => (from === to ? [] : [[from, to] as const])));
  it.each(BASELINES)('a plain LB cookie policy added, removed, renamed or moved beside it, baseline: %s', async (baseline) => {
    for (const hidden of Object.values(HIDDEN)) {
      for (const [from, to] of MOVES) {
        for (const how of ['nothing', 'edited', 'detached'] as const) {
          for (const writer of ['deploy', 'deploy after a killed one', 'rollback']) {
            const of = (cookies: Bag[], value: string): Bag => ({ Listeners: [http(), http('8081')], Policies: [app('a', ['80'], value), ...cookies] });
            const [before, after] = [of(LB_COOKIES[from]!, hidden), of(LB_COOKIES[to]!, hidden)];
            const was = apply(undefined, {}, of(LB_COOKIES[from]!, VALUE));
            const listed = recorded(read(was), hidden);
            const observed = { 'as AWS lists it': listed, none: undefined, 'left by an earlier cdkd': withoutPolicy(listed, before), 'with every value in the open': read(was) }[baseline];
            const live = writer === 'rollback' ? was : apply(was, of(LB_COOKIES[from]!, VALUE), of(LB_COOKIES[to]!, VALUE));
            changeOutside(live, how);
            const results = [];
            for (const on of [true, false]) {
              rule.on = on;
              results.push(await WRITERS[writer]!({ before, after, live, state: record(before, observed) }));
            }
            expect(results[0], `${hidden} ${from}-${to} ${how} ${writer}`).toEqual(results[1]);
          }
        }
      }
    }
  });

  // The template is comparable again, and what the write started from is not.
  const DROPS = CELLS.filter(([, writer]) => ['deploy', 'deploy after a killed one', 'rollback'].includes(writer));
  it.each(DROPS)('%s, %s to a plain setting or none adds no false report and hides no detach, baseline: %s, marked: %s', async (place, writer, baseline, isMarked) => {
    for (const hidden of Object.values(HIDDEN)) {
      for (const how of OUTSIDE) {
        for (const isRemoved of writer === 'deploy' ? [false, true] : [false]) {
          const reports: string[][] = [];
          for (const on of [true, false]) {
            rule.on = on;
            const one = given(place, writer === 'rollback' ? [VALUE, hidden] : [hidden, VALUE], writer, baseline, how, isMarked);
            if (isRemoved) {
              one.after = { Listeners: [one.live.listeners.has('443') ? https() : http()] };
              one.live = apply(one.live, more(PLACES[place]!(VALUE)), one.after);
            }
            const { printed: text } = await drift((await WRITERS[writer]!(one)) as Records, read(one.live), ['--json']);
            reports.push([...text.matchAll(/"path": "([^"]+)"/g)].map((match) => match[1]!));
          }
          const text = `${hidden} ${how} ${isRemoved}`;
          // A change made outside may be reported where the rule turned off misses it.
          if (how === 'nothing') expect(reports[1], text).toEqual(expect.arrayContaining(reports[0]!));
          if (how === 'detached' && !isRemoved && reports[1]!.includes('Listeners') && baseline !== 'left by an earlier cdkd') {
            expect(reports[0], text).toContain('Listeners');
          }
        }
      }
    }
  });
});

// "Off" cannot show this one: without the check, the lists are kept on both sides.
it.each(Object.keys(PLACES))('the undeclared policy lists are kept only without a hidden setting: %s', (place) => {
  const lists = (now: string, was: string): string[] =>
    [...unsentKeys(ELB, PLACES[place]!(was), PLACES[place]!(now))].filter((key) => key.endsWith('CookieStickinessPolicy') && PLACES[place]!(now)[key] === undefined);
  expect(lists(VALUE, VALUE)).not.toEqual([]);
  for (const hidden of Object.values(HIDDEN)) {
    expect(lists(hidden, hidden)).toEqual([]);
    expect(lists(VALUE, hidden)).toEqual([]);
  }
});

describe('a comparable policy setting is reported only where somebody changed it', () => {
  it.each(CELLS)('%s, %s, baseline: %s, marked: %s', async (place, writer, baseline, isMarked) => {
    // Without the policy's name, a baseline cannot tell a detach from one accepted before. Without a
    // baseline, a deploy that sends `Listeners` takes the policy AWS holds there, as before.
    const isUnknown =
      baseline === 'left by an earlier cdkd' || (place === 'SSL policy' && writer === 'deploy' && baseline === 'none');
    for (const isDetached of isUnknown ? [false] : [false, true]) {
      const one = given(place, [VALUE, VALUE], writer, baseline, isDetached ? 'detached' : 'nothing', isMarked);
      const now = read(one.live);
      const result = await WRITERS[writer]!(one);
      const isReported = async (state: Records): Promise<boolean> =>
        (await drift(state, now, ['--json'])).printed.includes('"path": "Listeners"');
      if (writer === 'report') {
        expect((result as { printed: string }).printed.includes('drift detected on'), String(isDetached)).toBe(isDetached);
      } else if (writer === 'accept') {
        expect((await drift((result as { state: Records }).state, now, [])).printed).not.toContain('drift detected on');
      } else if (writer === 'revert') {
        const { sent } = result as { sent: Bag[] };
        expect(sent.length).toBe(isDetached ? 1 : 0);
        const attached = read(given(place, [VALUE, VALUE], writer, 'none', 'nothing', isMarked).live);
        const namesOf = (bag: Bag): unknown => (bag['Listeners'] as Bag[])[0]!['PolicyNames'];
        if (isDetached) expect(namesOf(sent[0]!)).toEqual(namesOf(attached));
      } else {
        const state = writer === 'import' ? record(one.after, (result as { baseline: Bag }).baseline) : (result as Records);
        expect(await isReported(state), String(isDetached)).toBe(isDetached);
        if (!isDetached) expect((await drift(state, now, [])).printed).not.toContain('drift detected on');
      }
    }
  });
});
