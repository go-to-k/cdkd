/**
 * go-to-k/cdkd#9709: some create APIs answer an identical request with the object an older record
 * made, so two records of a stack can name one object. Deleting either must leave it to the other,
 * for every SDK type and at every place cdkd deletes from.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => ({}) }));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCreateOnlyPropertyPaths: async () => [['Name'], ['RouteTableId'], ['DestinationCidrBlock']],
}));

import { SAME_ID_ON_BOTH_ROUTES } from '../../../src/provisioning/cloud-control/delete.js';
import { noteDeleted } from '../../../src/deployment/dependent-release-wait.js';
import { leavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import {
  ID_NOT_WHOLE_TYPES,
  PROVIDER_SETTLED_SHARED_TYPES,
  SAME_ID_ON_CREATE_TYPES,
} from '../../../src/deployment/shared-id-types.js';
import { EQUAL_ID_HOOK_TYPES } from '../../../src/deployment/type-change-guard.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import {
  awaitInFlightSibling,
  withStackRecords,
  type InFlightWrite,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { HELD_KEY_CREATES } from '../../../scripts/held-key-creates.ts';
import { deployOnce, type Bag } from './_held-reference-harness.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const TYPES = registry.getRegisteredTypes().slice().sort();

const record = (resourceType: string, properties: Bag = {}, physicalId = 'id-1'): ResourceState =>
  ({ physicalId, resourceType, properties, attributes: {}, dependencies: [] }) as ResourceState;

function view(
  survivors: Record<string, ResourceState>,
  inFlight: InFlightWrite[] = []
): StackRecordsView {
  return {
    live: () => Object.entries(survivors),
    survivors: () => Object.entries(survivors),
    inFlight: () => inFlight,
    waiting: new Map(),
  } as unknown as StackRecordsView;
}

async function deletes(
  type: string,
  records: StackRecordsView,
  copy: { provisionedBy?: 'sdk' | 'cc-api'; properties?: Bag } = {}
): Promise<{ sent: boolean; nothingRemoved: boolean }> {
  const send = vi.fn(async () => undefined);
  const onNothingRemoved = vi.fn();
  await withStackRecords(records, () =>
    leavingSharedIds({ delete: send } as unknown as ResourceProvider, copy).delete(
      'Old',
      'id-1',
      type,
      copy.properties ?? {},
      { onNothingRemoved } as never
    )
  );
  return { sent: send.mock.calls.length > 0, nothingRemoved: onNothingRemoved.mock.calls.length > 0 };
}

const toProvider = (type: string): boolean =>
  PROVIDER_SETTLED_SHARED_TYPES.has(type) || ID_NOT_WHOLE_TYPES.has(type);

describe('a delete leaves the object another surviving record names', () => {
  it('reads a real population', () => {
    expect(TYPES.length).toBeGreaterThan(150);
    expect([...PROVIDER_SETTLED_SHARED_TYPES, ...ID_NOT_WHOLE_TYPES].filter((t) => !TYPES.includes(t))).toEqual([]);
  });

  it.each(TYPES)('%s', async (type) => {
    // Its own provider, not the engine, decides for these.
    const decided = toProvider(type);
    expect(await deletes(type, view({ New: record(type) }))).toEqual({
      sent: decided,
      nothingRemoved: !decided,
    });
    for (const other of [
      view({}),
      view({ Old: record(type) }),
      view({ New: record(type, {}, 'id-2') }),
      view({ New: record('AWS::Other::Thing') }),
    ]) {
      expect((await deletes(type, other)).sent).toBe(true);
    }
  });

  describe('under two parents, one id names two resources', () => {
    const PARENTS: Record<string, [string, Bag, Bag]> = {
      'AWS::Glue::Table': ['a|b|c', { DatabaseName: 'a' }, { DatabaseName: 'a|b' }],
      'AWS::Lambda::Permission': ['id-1', { FunctionName: 'f' }, { FunctionName: 'g' }],
      'AWS::ApiGateway::Stage': ['prod', { RestApiId: 'a' }, { RestApiId: 'b' }],
      'AWS::ApiGatewayV2::Stage': ['prod', { ApiId: 'a' }, { ApiId: 'b' }],
      'AWS::Scheduler::Schedule': ['s', { GroupName: 'a' }, { GroupName: 'b' }],
    };
    it('has a case for every such type the engine decides', () => {
      expect(Object.keys(PARENTS).sort()).toEqual([...EQUAL_ID_HOOK_TYPES].filter((t) => !toProvider(t)).sort());
    });
    it.each(Object.keys(PARENTS))('%s', async (type) => {
      const [id, old, now] = PARENTS[type]!;
      for (const [properties, sent] of [[now, true], [old, false]] as const) {
        const send = vi.fn(async () => undefined);
        await withStackRecords(view({ New: record(type, properties, id) }), () =>
          leavingSharedIds({ delete: send } as unknown as ResourceProvider, { properties: old }).delete('Old', id, type, old)
        );
        expect(send.mock.calls.length > 0).toBe(sent);
      }
    });
  });

  it('sends the delete of a custom resource, whose handler may give every one the same id', async () => {
    for (const type of ['Custom::Thing', 'AWS::CloudFormation::CustomResource']) {
      expect((await deletes(type, view({ New: record(type) }))).sent).toBe(true);
    }
  });

  it('leaves a Cloud Control copy to the Cloud Control provider', async () => {
    const records = view({ New: record('AWS::Glue::Job') });
    expect((await deletes('AWS::Glue::Job', records, { provisionedBy: 'cc-api' })).sent).toBe(true);
  });

  it('answers that the object was handed over, not deleted', async () => {
    const answer = await withStackRecords(view({ New: record('AWS::Glue::Job') }), () =>
      leavingSharedIds({ delete: vi.fn() } as unknown as ResourceProvider, {}).delete('Old', 'id-1', 'AWS::Glue::Job', {})
    );
    expect(answer).toEqual({ outcome: 'deleted', handedOver: true, stillRecorded: true });
  });

  it.each([
    ['rtb-1|2001:0db8:0:0:0:0:0:0/64', 'rtb-1|2001:db8::/64', false],
    ['rtb-1|10.1.0.5/16', 'rtb-1|10.1.0.0/16', false],
    ['rtb-1|pl-1', 'rtb-1|pl-1', false],
    ['rtb-1|10.1.0.0/16', 'rtb-1|10.2.0.0/16', true],
    ['rtb-1|10.1.0.0/16', 'rtb-2|10.1.0.0/16', true],
  ])('compares a route %s with %s as EC2 does', async (old, now, sent) => {
    const send = vi.fn(async () => undefined);
    await withStackRecords(view({ New: record('AWS::EC2::Route', {}, now) }), () =>
      leavingSharedIds({ delete: send } as unknown as ResourceProvider, {}).delete('Old', old, 'AWS::EC2::Route', {})
    );
    expect(send.mock.calls.length > 0).toBe(sent);
  });

  it('a Cloud Control copy is left to an SDK record of the types AWS adopts', () => {
    const adopted = Object.entries(HELD_KEY_CREATES)
      .filter(([, r]) => r.guard?.kind === 'engine')
      .map(([type]) => type);
    // Cloud Control has no handlers for a network ACL entry.
    expect(adopted.filter((t) => !SAME_ID_ON_BOTH_ROUTES.has(t))).toEqual(['AWS::EC2::NetworkAclEntry']);
  });

  it('a Cloud Control copy of a route an SDK record spells otherwise is handed over', async () => {
    const provider = new CloudControlProvider();
    const answer = await withStackRecords(
      view({ New: record('AWS::EC2::Route', {}, 'rtb-1|2001:db8::/64') }),
      () => provider.delete('Old', 'rtb-1|2001:0db8:0:0:0:0:0:0/64', 'AWS::EC2::Route', {})
    );
    expect(answer).toEqual({ outcome: 'deleted', handedOver: true, stillRecorded: true });
  });

  it('a handed-over copy is journaled as untouched, not as maybe deleted', () => {
    const run = new ReplacementRunState();
    run.noteReplacementAttempt('Old');
    run.noteOldDeleteSent('Old');
    expect(run.updateAttemptFields('Old').replacementAttempt).toBe('old-delete-sent');
    run.noteOldDeleted('Old', { outcome: 'deleted', handedOver: true });
    expect(run.updateAttemptFields('Old').replacementAttempt).toBe('old-untouched');
  });

  it('hands to a provider exactly the types whose ledger row names a holder check', () => {
    const own = Object.entries(HELD_KEY_CREATES)
      .filter(([, r]) => r.verdict === 'adopts-same-id' || r.verdict === 'upserts-other-id')
      .filter(([, r]) => r.guard?.kind === 'holder-check' || r.guard?.kind === 'recorded')
      .map(([type]) => type);
    expect([...PROVIDER_SETTLED_SHARED_TYPES].sort()).toEqual(own.sort());
    const engine = Object.entries(HELD_KEY_CREATES)
      .filter(([, r]) => r.verdict === 'adopts-same-id' && r.guard?.kind === 'engine')
      .map(([type]) => type);
    expect([...SAME_ID_ON_CREATE_TYPES].sort()).toEqual(engine.sort());
  });
});

describe('a record being written at that moment', () => {
  const sibling = (properties: Bag | undefined, settle: () => boolean): InFlightWrite =>
    ({
      logicalId: 'New',
      resourceType: 'AWS::Glue::Job',
      properties: () => properties,
      settled: new Promise((resolve) => setTimeout(() => resolve(settle()), 0)),
    }) as InFlightWrite;

  it.each([
    ['is waited for when it asks for the same object', { Name: 'j', N: 1 }, false],
    ['is waited for while its properties are not known', undefined, false],
    ['is not waited for when it asks for another', { Name: 'k', N: 1 }, true],
  ])('%s', async (_name, properties, sent) => {
    const survivors: Record<string, ResourceState> = {};
    const records = view(survivors, [
      sibling(properties, () => {
        survivors['New'] = record('AWS::Glue::Job');
        return true;
      }),
    ]);
    // CloudFormation scalars: the same request may spell a number as text.
    expect((await deletes('AWS::Glue::Job', records, { properties: { Name: 'j', N: '1' } })).sent).toBe(sent);
  });
});

describe('an update, being written, of a record that names the object', () => {
  it.each(['sdk', 'cc-api'] as const)('is waited for, though it asks for other settings (%s copy)', async (provisionedBy) => {
    const type = 'AWS::Glue::Job';
    const survivors: Record<string, ResourceState> = {};
    const now = { ...record(type, { Name: 'j', Description: 'new' }), provisionedBy: 'sdk' as const };
    let settle!: (ok: boolean) => void;
    const write: InFlightWrite = {
      logicalId: 'B',
      resourceType: type,
      properties: () => ({ Name: 'j', Description: 'new' }),
      settled: new Promise((resolve) => (settle = resolve)),
    };
    const records = { ...view(survivors, [write]), recorded: () => [['B', now]] } as unknown as StackRecordsView;
    const remove = vi.fn(async () => undefined);
    const provider = provisionedBy === 'cc-api' ? new CloudControlProvider() : ({ delete: remove } as unknown as ResourceProvider);
    const deleting = withStackRecords(records, () =>
      leavingSharedIds(provider, { provisionedBy, properties: { Name: 'j' } }).delete('A', 'id-1', type, { Name: 'j' })
    );
    await new Promise((r) => setTimeout(r, 5));
    survivors['B'] = now;
    settle(true);
    expect(await deleting).toMatchObject({ handedOver: true, stillRecorded: true });
    expect(remove).not.toHaveBeenCalled();
  });
});

it.each([1, 2])('decides at once after its last look (send %i)', async (send) => {
  const type = 'AWS::Glue::Job';
  const now = record(type, { Name: 'j', Description: 'new' });
  const survivors: Record<string, ResourceState> = {};
  let looks = 0;
  const records = {
    ...view(survivors, []),
    // B is a survivor at this look, and starts its update right after it.
    inFlight: () => {
      if (++looks === send) {
        survivors['B'] = now;
        queueMicrotask(() => delete survivors['B']);
      }
      return [];
    },
    runKey: {},
  } as unknown as StackRecordsView;
  let sends = 0;
  const provider = {
    delete: async () => {
      sends++;
      throw Object.assign(new Error('object Q7'), { $metadata: { httpStatusCode: 400 } });
    },
  } as unknown as ResourceProvider;
  vi.useFakeTimers();
  try {
    const deleting = withStackRecords(records, async () => {
      noteDeleted('AWS::Glue::Trigger', [], ['A']);
      return await leavingSharedIds(provider, { provisionedBy: 'sdk', properties: { Name: 'j' } }).delete(
        'A',
        'id-1',
        type,
        { Name: 'j' }
      );
    });
    void deleting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await deleting).toMatchObject({ handedOver: true });
    expect(sends).toBe(send - 1);
  } finally {
    vi.useRealTimers();
  }
});

it('looks again after a wait: a record that names the object may have started its update', async () => {
  const type = 'AWS::Glue::Job';
  const survivors: Record<string, ResourceState> = {};
  const now = record(type, { Name: 'j', Description: 'new' });
  const inFlight: InFlightWrite[] = [];
  const start = (logicalId: string, properties: () => Bag | undefined): (() => void) => {
    let settle!: (ok: boolean) => void;
    const write: InFlightWrite = { logicalId, resourceType: type, properties, settled: new Promise((r) => (settle = r)) };
    inFlight.push(write);
    return () => {
      inFlight.splice(inFlight.indexOf(write), 1);
      settle(true);
    };
  };
  const other = start('X', () => undefined);
  const records = { ...view(survivors), inFlight: () => inFlight, recorded: () => [['B', now]] } as unknown as StackRecordsView;
  const remove = vi.fn(async () => undefined);
  const deleting = withStackRecords(records, () =>
    leavingSharedIds({ delete: remove } as unknown as ResourceProvider, { properties: { Name: 'j' } }).delete('A', 'id-1', type, { Name: 'j' })
  );
  await new Promise((r) => setTimeout(r, 2));
  const late = start('B', () => ({ Name: 'j', Description: 'new' }));
  other();
  await new Promise((r) => setTimeout(r, 2));
  survivors['B'] = now;
  late();
  expect(await deleting).toMatchObject({ handedOver: true });
  expect(remove).not.toHaveBeenCalled();
});

it('does not wait for an update of a resource with the same id under another parent', async () => {
  const type = 'AWS::ApiGateway::Stage';
  const write: InFlightWrite = { logicalId: 'B', resourceType: type, properties: () => ({ RestApiId: 'b' }), settled: new Promise(() => undefined) };
  const records = { ...view({}, [write]), recorded: () => [['B', record(type, { RestApiId: 'b' }, 'prod')]] } as unknown as StackRecordsView;
  const remove = vi.fn(async () => undefined);
  await withStackRecords(records, () =>
    leavingSharedIds({ delete: remove } as unknown as ResourceProvider, { properties: { RestApiId: 'a' } }).delete('A', 'prod', type, { RestApiId: 'a' })
  );
  expect(remove).toHaveBeenCalledTimes(1);
});

describe('writes that wait for each other', () => {
  it.each([2, 3, 5])('a cycle of %i ends', async (n) => {
    const settle: Array<() => void> = [];
    const writes = Array.from({ length: n }, (_, i): InFlightWrite => ({
      logicalId: `W${i}`,
      resourceType: 'AWS::X::Y',
      properties: () => ({}),
      settled: new Promise((resolve) => settle.push(() => resolve(true))),
    }));
    const records = view({}, writes);
    const answers = await Promise.all(
      writes.map(async (w, i) => {
        const answer = await awaitInFlightSibling(records, w.logicalId, writes[(i + 1) % n]!);
        settle[i]!();
        return answer;
      })
    );
    // One goes on; the others wait for it through the chain.
    expect(answers.filter((a) => a === undefined)).toHaveLength(1);
  });
});

/** AWS as these APIs behave: an identical create answers with the object that exists. */
function aws(live: Map<string, string>, failOn: Set<string> = new Set()) {
  const key = (props: Bag): string =>
    'Name' in props ? String(props['Name']) : `${props['RouteTableId']}|${props['DestinationCidrBlock']}`;
  const provider = {
    create: vi.fn(async (id: string, _type: string, props: Bag) => {
      if (failOn.has(id)) throw Object.assign(new Error('refused'), { name: 'ValidationException' });
      const text = JSON.stringify(props);
      const held = live.get(key(props));
      if (held !== undefined && held !== text) throw new Error(`${key(props)} is taken`);
      live.set(key(props), text);
      return { physicalId: key(props), attributes: {} };
    }),
    update: vi.fn(async (_id: string, physicalId: string, _type: string, props: Bag) => {
      live.set(physicalId, JSON.stringify(props));
      return { physicalId, wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (_id: string, physicalId: string) => {
      live.delete(physicalId);
    }),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => undefined),
  };
  return provider;
}

const SHAPES: Record<string, (n: string) => Bag> = {
  'AWS::Glue::Job': (n) => ({ Name: n, Role: 'r', Command: { Name: 'glueetl', ScriptLocation: 's3://b/x' } }),
  'AWS::EC2::Route': (n) => ({ RouteTableId: 'rtb-1', DestinationCidrBlock: `10.${n.charCodeAt(0)}.0.0/16`, GatewayId: 'igw-1' }),
};
const template = (type: string, names: Record<string, string>, extra: Bag = {}): Bag => ({
  Resources: {
    ...Object.fromEntries(
      Object.entries(names).map(([id, n]) => [id, { Type: type, Properties: SHAPES[type]!(n) }])
    ),
    ...extra,
  },
});

describe.each(Object.keys(SHAPES))('a deploy that moves %s between logical ids', (type) => {
  let live: Map<string, string>;
  beforeEach(() => {
    live = new Map();
  });
  const list = (names: string): Record<string, string> =>
    Object.fromEntries([...names].map((n, i) => [`P${i}`, n]));
  const renamed = (names: string): Record<string, string> =>
    Object.fromEntries([...names].map((n, i) => [`R${i}`, n]));

  it.each([
    ['renamed', list('abc'), renamed('abc')],
    ['one renamed', list('abc'), { P0: 'a', P1: 'b', R2: 'c' }],
    ['one renamed and one dropped', list('abc'), { P0: 'a', R1: 'b' }],
    ['the last one moved to a new id', { P0: 'a', P1: 'b' }, { P0: 'a', Z: 'b' }],
  ])('%s: AWS keeps what the records name', async (_name, before, after) => {
    const provider = aws(live);
    const first = await deployOnce({ template: template(type, before), provider });
    expect(first.thrown).toBeUndefined();
    const second = await deployOnce({
      template: template(type, after),
      resources: first.after.resources,
      provider,
    });
    expect(second.thrown).toBeUndefined();
    const recorded = Object.values(second.after.resources).map((r) => r.physicalId).sort();
    expect([...live.keys()].sort()).toEqual(recorded);
    expect(recorded).toHaveLength(Object.keys(after).length);
  });

  it('a failed deploy rolls the new ids back without taking what the old records name', async () => {
    const first = await deployOnce({ template: template(type, list('abc')), provider: aws(live) });
    const before = [...live.keys()].sort();
    const second = await deployOnce({
      template: template(type, renamed('abc'), {
        Bad: { Type: 'AWS::SQS::Queue', Properties: { Name: 'bad' }, DependsOn: ['R0', 'R1', 'R2'] },
      }),
      resources: first.after.resources,
      provider: aws(live, new Set(['Bad'])),
    });
    expect(second.thrown).toBeDefined();
    expect([...live.keys()].sort()).toEqual(before);
    expect(Object.keys(second.after.resources).sort()).toEqual(['P0', 'P1', 'P2']);
  });
});

describe('any move of objects between logical ids, whatever finishes first', () => {
  /** A small seeded generator, so a failing case repeats. */
  const random = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (next: () => number): Record<string, string> => {
    const names = ['a', 'b', 'c', 'd', 'e'].sort(() => next() - 0.5);
    const ids = ['P0', 'P1', 'P2', 'P3', 'P4'].sort(() => next() - 0.5);
    return Object.fromEntries(ids.slice(0, 2 + Math.floor(next() * 3)).map((id, i) => [id, names[i]!]));
  };

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const next = random(seed * 7919);
    const live = new Map<string, string>();
    const provider = aws(live);
    const slow = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A) => {
      await new Promise((r) => setTimeout(r, Math.floor(next() * 4)));
      const out = await fn(...args);
      await new Promise((r) => setTimeout(r, Math.floor(next() * 4)));
      return out;
    };
    const timed = { ...provider, create: slow(provider.create), delete: slow(provider.delete) };
    let resources: Record<string, ResourceState> = {};
    for (let deploy = 0; deploy < 3; deploy++) {
      const wanted = pick(next);
      const run = await deployOnce({ template: template('AWS::EC2::Route', wanted), resources, provider: timed });
      expect(run.thrown).toBeUndefined();
      resources = run.after.resources;
      const ids = Object.fromEntries(
        Object.entries(wanted).map(([id, n]) => [id, `rtb-1|10.${n.charCodeAt(0)}.0.0/16`])
      );
      expect(Object.fromEntries(Object.entries(resources).map(([id, r]) => [id, r.physicalId]))).toEqual(ids);
      expect([...live.keys()].sort()).toEqual(Object.values(ids).sort());
    }
  });
});

/** Every raw `provider.delete(` outside a provider, and why it needs no look at the survivors. */
const RAW_DELETES: Readonly<Record<string, string>> = {
  'src/deployment/same-id-holder.ts': 'the wrapper itself',
  'src/deployment/deploy-engine/update-replace/create-first.ts':
    'deletes the copy this call has just made under an id no record can hold',
  'src/cli/commands/destroy-runner/ledger-only-creates.ts':
    'a create no record names, once every record of the stack is deleted',
};

describe('every delete the engine sends goes through the check', () => {
  it('has no raw provider delete outside the reviewed list', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
    const root = join(import.meta.dirname, '../../..');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
      );
    const raw = new Set<string>();
    let wrapped = 0;
    for (const dir of ['src/deployment', 'src/cli']) {
      for (const file of walk(join(root, dir)).filter((f) => f.endsWith('.ts'))) {
        const text = readFileSync(file, 'utf8');
        wrapped += [...text.matchAll(/leavingSharedIds\([\w.]+, \w+\)\s*\.delete\(/g)].length;
        if (/(?<!For)\b(?!\w*For[pP]rovider)\w*[pP]rovider\s*\.delete\(/.test(text)) raw.add(relative(root, file));
      }
    }
    expect([...raw].sort()).toEqual(Object.keys(RAW_DELETES).sort());
    expect(wrapped).toBe(8);
  });
});

it('hands the provider the bag its caller passed, not the recorded copy it compares with', async () => {
  const send = vi.fn(() => Promise.resolve());
  const sent = { Name: 'coerced' };
  const context = {};
  await withStackRecords(view({}), () =>
    leavingSharedIds({ delete: send } as unknown as ResourceProvider, { properties: { Name: 'raw' } })
      .delete('Old', 'id-1', 'AWS::Glue::Job', sent, context)
  );
  expect(send).toHaveBeenCalledWith('Old', 'id-1', 'AWS::Glue::Job', sent, context);
});
