/**
 * Property twin of `specs/tla/secret-slot` for a Route 53 record set: whatever two records of the
 * stack name one record set, removing it from either leaves AWS holding what the survivor declares.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceRecordSet } from '@aws-sdk/client-route-53';
import type { ResourceState } from '../../../src/types/state.js';
import {
  deployStackRecordsView,
  replayStackRecordsView,
  withReadoptedRecord,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import {
  isRefusedBeforeApplying,
  priorAttemptLookup,
  withPriorAttempts,
} from '../../../src/deployment/prior-attempt-scope.js';
import { leavingSharedIds } from '../../../src/deployment/same-id-holder.js';
import {
  NestedCleanupQueue,
  withNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';

/** Live record sets by zone, refusing what Route 53 refuses. */
const aws = vi.hoisted(() => ({
  zones: new Map<string, Map<string, ResourceRecordSet>>(),
  changes: [] as string[],
}));
const slot = (r: ResourceRecordSet): string =>
  [r.Name!.replace(/\.?$/, '.').toLowerCase(), r.Type, r.SetIdentifier ?? ''].join('|');
const refusal = (message: string): Error =>
  Object.assign(new Error(message), { name: 'InvalidChangeBatch', $fault: 'client' });

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-route-53', async () => ({
  ...(await vi.importActual<object>('@aws-sdk/client-route-53')),
  Route53Client: vi.fn(function () {
    return { send, config: { region: () => Promise.resolve('us-east-1') }, middlewareStack: { add: vi.fn() } };
  }),
}));

import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';

const RECORD = 'AWS::Route53::RecordSet';
const GROUP = 'AWS::Route53::RecordSetGroup';
const ZONE = 'ZPUBLIC';
const OTHER_ZONE = 'ZPRIVATE';

interface FakeCommand {
  constructor: { name: string };
  input: {
    HostedZoneId?: string;
    ChangeBatch?: { Changes: Array<{ Action: string; ResourceRecordSet: ResourceRecordSet }> };
  };
}

beforeEach(() => {
  aws.zones = new Map([
    [ZONE, new Map()],
    [OTHER_ZONE, new Map()],
  ]);
  aws.changes = [];
  send.mockClear();
  send.mockImplementation(async ({ constructor, input }: FakeCommand) => {
    const zone = aws.zones.get(input.HostedZoneId ?? '')!;
    switch (constructor.name) {
      case 'ListResourceRecordSetsCommand':
        return { ResourceRecordSets: [...zone.values()] };
      case 'ListHostedZonesByNameCommand':
        return { HostedZones: [{ Id: `/hostedzone/${ZONE}`, Name: 'example.com.' }] };
      case 'ChangeResourceRecordSetsCommand': {
        const next = new Map(zone);
        for (const { Action, ResourceRecordSet: set } of input.ChangeBatch!.Changes) {
          const live = next.get(slot(set));
          if (Action === 'CREATE' && live) throw refusal('Tried to create resource record set but it already exists');
          if (Action === 'DELETE') {
            if (!live) throw refusal('Tried to delete resource record set but it was not found');
            if (JSON.stringify(live.ResourceRecords) !== JSON.stringify(set.ResourceRecords)) {
              throw refusal('Tried to delete resource record set but the values provided do not match the current values');
            }
            next.delete(slot(set));
          } else {
            next.set(slot(set), set);
          }
          aws.changes.push(Action);
        }
        aws.zones.set(input.HostedZoneId!, next);
        return {};
      }
      default:
        return {};
    }
  });
});

interface Shape {
  type: typeof RECORD | typeof GROUP;
  /** Migrated from CloudFormation: the id is not composite and only the zone's name is known. */
  zoneByName?: boolean;
  /** The zone id came from a NoEcho parameter. */
  maskedZone?: boolean;
}
const SHAPES: Record<string, Shape> = {
  'a record set': { type: RECORD },
  'a member of a group': { type: GROUP },
  'a migrated record set naming its zone by name': { type: RECORD, zoneByName: true },
  'a migrated group naming its zone by name': { type: GROUP, zoneByName: true },
  'a record set whose zone id is masked': { type: RECORD, maskedZone: true },
  'a group whose zone id is masked': { type: GROUP, maskedZone: true },
};
const NAME = 'note.example.com';
const member = (value: string, name = NAME, setIdentifier?: string): Record<string, unknown> => ({
  Name: name,
  Type: 'TXT',
  TTL: '60',
  ResourceRecords: [value],
  ...(setIdentifier !== undefined && { SetIdentifier: setIdentifier, Weight: 1 }),
});

function state(logicalId: string, shape: Shape, record: Record<string, unknown>, zone = ZONE): ResourceState {
  const zoneProps = shape.zoneByName ? { HostedZoneName: 'example.com.' } : { HostedZoneId: shape.maskedZone ? '***' : zone };
  const group = shape.type === GROUP;
  const composite = group ? `${zone}|${logicalId}` : `${zone}|${String(record['Name'])}|TXT`;
  return {
    resourceType: shape.type,
    physicalId: shape.zoneByName ? (group ? logicalId : String(record['Name'])) : composite,
    properties: group ? { ...zoneProps, RecordSets: [record] } : { ...zoneProps, ...record },
    attributes: {},
    dependencies: [],
  } as ResourceState;
}

const put = (record: Record<string, unknown>, zone = ZONE): void => {
  const set = {
    Name: record['Name'],
    Type: record['Type'],
    TTL: 60,
    ResourceRecords: (record['ResourceRecords'] as string[]).map((Value) => ({ Value })),
    ...(record['SetIdentifier'] !== undefined && { SetIdentifier: record['SetIdentifier'], Weight: 1 }),
  } as ResourceRecordSet;
  aws.zones.get(zone)!.set(slot(set), set);
};
const live = (name = NAME, zone = ZONE): string | undefined =>
  aws.zones.get(zone)!.get(`${name}.|TXT|`)?.ResourceRecords?.[0]?.Value;

const beside = <T>(others: Record<string, ResourceState>, fresh: boolean, fn: () => T): T =>
  withStackRecords(
    {
      live: () => Object.entries(others),
      survivors: () => Object.entries(others),
      writtenFreshThisRun: () => fresh,
    } as StackRecordsView,
    fn
  );

/** Every way the providers stop naming a record set. */
const REMOVALS = {
  delete: async (gone: ResourceState) => {
    await new Route53Provider().delete('Gone', gone.physicalId, gone.resourceType, gone.properties);
  },
  update: async (gone: ResourceState) => {
    const next = member('moved', 'elsewhere.example.com');
    const { RecordSets, ...recorded } = gone.properties;
    // An update is given the resolved zone, whatever the record holds.
    const rest = 'HostedZoneId' in recorded ? { ...recorded, HostedZoneId: ZONE } : recorded;
    await new Route53Provider().update(
      'Gone',
      gone.physicalId,
      gone.resourceType,
      RecordSets ? { ...rest, RecordSets: [next] } : { ...rest, ...next },
      gone.properties
    );
  },
};

const cases = Object.keys(REMOVALS).flatMap((via) =>
  Object.keys(SHAPES).flatMap((goneShape) =>
    Object.keys(SHAPES).map((holderShape) => ({ via, goneShape, holderShape }))
  )
) as Array<{ via: keyof typeof REMOVALS; goneShape: string; holderShape: string }>;

describe.each(cases)('$via of $goneShape beside $holderShape (#9723)', ({ via, goneShape, holderShape }) => {
  const gone = (value: string) => state('Gone', SHAPES[goneShape]!, member(value));
  const holder = (value: string) => state('Holder', SHAPES[holderShape]!, member(value, 'NOTE.example.com.'));

  it.each(['one', 'two'])('deploy: keeps the record the holder just wrote (%s)', async (value) => {
    put(member(value));
    await beside({ Holder: holder(value) }, true, () => REMOVALS[via](gone('one')));
    expect(live()).toBe(value);
    expect(aws.changes).not.toContain('DELETE');
  });

  it('rollback: puts back what the surviving record declares', async () => {
    put(member('two'));
    await beside({ Holder: holder('one') }, false, () => REMOVALS[via](gone('two')));
    expect(live()).toBe('one');
  });

  it('still deletes a record nobody else names', async () => {
    put(member('changed by hand'));
    await beside({}, true, () => REMOVALS[via](gone('one')));
    expect(live()).toBeUndefined();
  });
});

describe.each(Object.keys(REMOVALS) as Array<keyof typeof REMOVALS>)('%s ignores another slot (#9723)', (via) => {
  const gone = state('Gone', SHAPES['a record set']!, member('one'));

  it.each([
    ['the same name in another zone', state('Holder', { type: RECORD }, member('one'), OTHER_ZONE)],
    ['another name', state('Holder', { type: RECORD }, member('one', 'other.example.com'))],
    ['another SetIdentifier', state('Holder', { type: RECORD }, member('one', NAME, 'blue'))],
    ['another type', state('Holder', { type: RECORD }, { ...member('one'), Type: 'SPF' })],
  ])('%s', async (_label, other) => {
    put(member('one'));
    await beside({ Holder: other }, true, () => REMOVALS[via](gone));
    expect(live()).toBeUndefined();
  });
});

describe('a rollback takes back a name another record took over (#9723)', () => {
  const replaying = { replayingState: true } as never;
  const taken = (value: string) => ({ Taker: state('Taker', { type: RECORD }, member(value)) });
  const away = member('one', 'elsewhere.example.com');

  it.each([RECORD, GROUP] as const)('%s', async (type) => {
    put(member('two'));
    put(away);
    const before = state('Back', { type }, member('one'));
    const after = state('Back', { type }, away);
    await beside(taken('two'), false, () =>
      new Route53Provider().update('Back', after.physicalId, type, before.properties, after.properties, replaying)
    );
    expect(live()).toBe('one');
    expect(live('elsewhere.example.com')).toBeUndefined();
  });

  it.each([RECORD, GROUP] as const)('a deploy never takes over a live record: %s', async (type) => {
    put(member('two'));
    put(away);
    const before = state('Back', { type }, away);
    await expect(
      beside(taken('two'), true, () =>
        new Route53Provider().update('Back', before.physicalId, type, state('Back', { type }, member('one')).properties, before.properties)
      )
    ).rejects.toThrow();
    expect(live()).toBe('two');
  });

  it.each([RECORD, GROUP] as const)(
    'a rename away from a held name does not overwrite an unrelated live record: %s',
    async (type) => {
      put(member('two'));
      put(member('unrelated', 'elsewhere.example.com'));
      const before = state('Back', { type }, member('one'));
      await expect(
        beside(taken('two'), true, () =>
          new Route53Provider().update('Back', before.physicalId, type, state('Back', { type }, away).properties, before.properties)
        )
      ).rejects.toThrow();
      expect(live('elsewhere.example.com')).toBe('unrelated');
      expect(live()).toBe('two');
    }
  );
});

describe('review findings (#9723)', () => {
  const gone = (type: Shape['type'], value: string) => state('Gone', { type }, member(value));

  it.each([RECORD, GROUP] as const)('waits for a record still being created: %s', async (type) => {
    put(member('one'));
    const others: Record<string, ResourceState> = {};
    const taker = state('Taker', { type: RECORD }, member('two'));
    let settle!: (landed: boolean) => void;
    const settled = new Promise<boolean>((resolve) => (settle = resolve));
    const waiting = new Map<string, string>();
    const records = {
      live: () => Object.entries(others),
      survivors: () => Object.entries(others),
      writtenFreshThisRun: () => true,
      waiting,
      inFlight: () => [
        { logicalId: 'Taker', resourceType: RECORD, properties: () => taker.properties, settled },
      ],
    } as unknown as StackRecordsView;
    const run = withStackRecords(records, () => REMOVALS.update(gone(type, 'one')));
    await vi.waitFor(() => expect(waiting.has('Gone')).toBe(true));
    put(member('two'));
    others['Taker'] = taker;
    settle(true);
    await run;
    expect(live()).toBe('two');
  });

  it('a resource that changed type under one logical id keeps the record it now is', async () => {
    put(member('two'));
    await beside({ Gone: state('Gone', { type: RECORD }, member('two')) }, true, () =>
      REMOVALS.delete(gone(GROUP, 'one'))
    );
    expect(live()).toBe('two');
  });

  it('a rollback of that type change puts the record back for the type it returns to', async () => {
    put(member('two'));
    const now = state('Gone', { type: RECORD }, member('two'));
    await withStackRecords(replayStackRecordsView({ Gone: now }), () =>
      withReadoptedRecord('Gone', gone(GROUP, 'one'), () => REMOVALS.delete(now))
    );
    expect(live()).toBe('one');
  });

  it.each([RECORD, GROUP] as const)(
    'a rollback re-creates over the record that took the name, never over one it keeps: %s',
    async (type) => {
      const back = state('Back', { type }, member('one'));
      const recreate = (deletionPolicy?: 'Retain') =>
        withStackRecords(
          replayStackRecordsView({
            Taker: { ...state('Taker', { type: RECORD }, member('two')), ...(deletionPolicy && { deletionPolicy }) },
          }),
          () => new Route53Provider().create('Back', type, back.properties, { replayingState: true } as never)
        );
      put(member('two'));
      await expect(recreate('Retain')).rejects.toThrow();
      expect(live()).toBe('two');
      await recreate();
      expect(live()).toBe('one');
    }
  );

  it.each([RECORD, GROUP] as const)('an update back does not write over a kept record: %s', async (type) => {
    const away = member('one', 'elsewhere.example.com');
    put(member('two'));
    put(away);
    const after = state('Back', { type }, away);
    await expect(
      withStackRecords(
        replayStackRecordsView(
          { Taker: state('Taker', { type: RECORD }, member('two')) },
          new Set(['Taker'])
        ),
        () =>
          new Route53Provider().update('Back', after.physicalId, type, state('Back', { type }, member('one')).properties, after.properties, { replayingState: true } as never)
      )
    ).rejects.toThrow();
    expect(live()).toBe('two');
  });

  it('a masked value is not taken for an equal one: the record is left with a warning', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => undefined);
    put(member('new'));
    await beside({ Holder: state('Holder', { type: GROUP }, member('***')) }, false, () =>
      REMOVALS.delete(gone(GROUP, '***'))
    );
    expect(live()).toBe('new');
    expect(warn.mock.calls.map((c) => String(c[0])).join()).toContain('Holder of this stack names the same');
    warn.mockRestore();
  });

  it('a record whose value is masked is handed over, not reported as left behind', async () => {
    put(member('two'));
    await beside({ Holder: state('Holder', { type: RECORD }, member('one')) }, false, () =>
      REMOVALS.delete(gone(RECORD, '***'))
    );
    expect(live()).toBe('one');
  });

  it('a repeated rename finds its own earlier write', async () => {
    const away = state('Gone', { type: RECORD }, member('moved', 'elsewhere.example.com'));
    put(member('two'));
    put(member('moved', 'elsewhere.example.com'));
    await withPriorAttempts({ logicalId: 'Gone', possiblyLanded: () => true, notePossiblyLanded: () => undefined, attempts: async () => [] }, () =>
      beside({ Holder: state('Holder', { type: RECORD }, member('two')) }, true, () =>
        new Route53Provider().update('Gone', gone(RECORD, 'one').physicalId, RECORD, away.properties, gone(RECORD, 'one').properties)
      )
    );
    expect(live('elsewhere.example.com')).toBe('moved');
    expect(live()).toBe('two');
  });

  describe('a rename whose new name is already live', () => {
    const from = gone(RECORD, 'one');
    const to = state('Gone', { type: RECORD }, member('moved', 'elsewhere.example.com'));
    const renamed = () =>
      beside({ Holder: state('Holder', { type: RECORD }, member('two')) }, true, () =>
        new Route53Provider().update('Gone', from.physicalId, RECORD, to.properties, from.properties)
      );
    const attempts = () => priorAttemptLookup('Gone', async () => []);

    it('is refused, and the refusal is no evidence of ownership', async () => {
      put(member('two'));
      put(member('moved', 'elsewhere.example.com'));
      const lookup = attempts();
      const refusal = await withPriorAttempts(lookup, () => renamed().catch((e: unknown) => e));
      expect(isRefusedBeforeApplying(refusal, 'Gone')).toBe(true);
      expect(lookup.possiblyLanded()).toBe(false);
    });

    it('a zone lookup that failed is no evidence of ownership either', async () => {
      const byName = (record: ResourceState) => {
        const { HostedZoneId: _zone, ...rest } = record.properties!;
        return { ...rest, HostedZoneName: 'example.com.' };
      };
      send.mockImplementationOnce(async () => {
        throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling', $fault: 'client' });
      });
      const failure = await withPriorAttempts(attempts(), () =>
        new Route53Provider()
          .update('Gone', from.physicalId, RECORD, byName(to), byName(from))
          .catch((e: unknown) => e)
      );
      expect(isRefusedBeforeApplying(failure, 'Gone')).toBe(true);
    });

    it('a value change whose answer was lost is not marked unapplied by a later lookup failure', async () => {
      put(member('one'));
      const byName = (value: string) => {
        const { HostedZoneId: _zone, ...rest } = gone(RECORD, value).properties!;
        return { ...rest, HostedZoneName: 'example.com.' };
      };
      const real = send.getMockImplementation()!;
      const update = () =>
        new Route53Provider()
          .update('Gone', from.physicalId, RECORD, byName('two'), byName('one'))
          .catch((e: unknown) => e);
      const fail = (name: string, $fault: string) => Object.assign(new Error(name), { name, $fault });
      const lookup = attempts();
      const second = await withPriorAttempts(lookup, async () => {
        send.mockImplementation(async (command: FakeCommand) => {
          const reply = await real(command);
          if (command.constructor.name !== 'ChangeResourceRecordSetsCommand') return reply;
          throw fail('InternalError', 'server');
        });
        await update();
        send.mockImplementation(async () => {
          throw fail('AccessDenied', 'client');
        });
        return update();
      });
      expect(live()).toBe('two');
      expect(lookup.possiblyLanded()).toBe(true);
      expect(isRefusedBeforeApplying(second, 'Gone')).toBe(false);
    });

    it.each([
      ['a send that reached no endpoint', 'send'],
      ['a delete marker that could not be saved', 'marker'],
    ])('%s is no evidence of ownership either', async (_name, step) => {
      put(member('two'));
      const lookup = attempts();
      const real = send.getMockImplementation()!;
      send.mockImplementation(async (command: FakeCommand) => {
        if (step === 'send' && command.constructor.name === 'ChangeResourceRecordSetsCommand') {
          throw Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' });
        }
        return real(command);
      });
      const context = {
        beforeReplace: async () => {
          if (step === 'marker') throw new Error('state save failed');
        },
      };
      const failure = await withPriorAttempts(lookup, () =>
        beside({ Holder: state('Holder', { type: RECORD }, member('two')) }, true, () =>
          new Route53Provider()
            .update('Gone', from.physicalId, RECORD, to.properties, from.properties, context as never)
            .catch((e: unknown) => e)
        )
      );
      expect(failure).toBeInstanceOf(Error);
      expect(isRefusedBeforeApplying(failure, 'Gone')).toBe(true);
      expect(lookup.possiblyLanded()).toBe(false);
    });

    it('is its own write after an answer that was lost', async () => {
      put(member('two'));
      const lookup = attempts();
      const real = send.getMockImplementation()!;
      send.mockImplementation(async (command: FakeCommand) => {
        const reply = await real(command);
        if (command.constructor.name !== 'ChangeResourceRecordSetsCommand') return reply;
        send.mockImplementation(real);
        throw Object.assign(new Error('InternalError'), { name: 'InternalError', $fault: 'server' });
      });
      await withPriorAttempts(lookup, async () => {
        await expect(renamed()).rejects.toThrow('InternalError');
        await renamed();
      });
      expect(live('elsewhere.example.com')).toBe('moved');
      expect(live()).toBe('two');
    });
  });

  it('waits for a record whose properties are not resolved yet', async () => {
    put(member('one'));
    const others: Record<string, ResourceState> = {};
    let settle!: (landed: boolean) => void;
    const settled = new Promise<boolean>((resolve) => (settle = resolve));
    const waiting = new Map<string, string>();
    const run = withStackRecords(
      {
        live: () => Object.entries(others),
        survivors: () => Object.entries(others),
        writtenFreshThisRun: () => true,
        waiting,
        inFlight: () => [
          { logicalId: 'Taker', resourceType: RECORD, properties: () => undefined, settled },
        ],
      } as unknown as StackRecordsView,
      () => REMOVALS.update(gone(GROUP, 'one'))
    );
    await vi.waitFor(() => expect(waiting.has('Gone')).toBe(true));
    put(member('two'));
    others['Taker'] = state('Taker', { type: RECORD }, member('two'));
    settle(true);
    await run;
    expect(live()).toBe('two');
  });

  it('a rename back does not write over a kept record when the other name is already gone', async () => {
    put(member('two'));
    const after = state('Back', { type: RECORD }, member('one', 'elsewhere.example.com'));
    await expect(
      withStackRecords(
        replayStackRecordsView(
          { Taker: state('Taker', { type: RECORD }, member('two')) },
          new Set(['Taker'])
        ),
        () =>
          new Route53Provider().update('Back', after.physicalId, RECORD, state('Back', { type: RECORD }, member('one')).properties, after.properties, { replayingState: true } as never)
      )
    ).rejects.toThrow();
    expect(live()).toBe('two');
  });

  it('a rollback does not write over a record whose holder may be in another zone', async () => {
    put(member('unrelated'));
    const elsewhere = state('Taker', { type: RECORD, zoneByName: true }, member('two'));
    elsewhere.properties = { ...member('two'), HostedZoneId: '***' };
    const back = state('Back', { type: RECORD }, member('one'));
    await expect(
      withStackRecords(replayStackRecordsView({ Taker: elsewhere }), () =>
        new Route53Provider().create('Back', RECORD, back.properties, { replayingState: true } as never)
      )
    ).rejects.toThrow();
    expect(live()).toBe('unrelated');
  });

  it.each([true, false])('a re-create does not write over a Retain record the deploy updated (renamed: %s)', async (wasReplaced) => {
    put(member('two'));
    const taker = { ...state('Taker', { type: RECORD }, member('two')), deletionPolicy: 'Retain' } as ResourceState;
    const op = { logicalId: 'Taker', changeType: 'UPDATE', resourceType: RECORD, wasReplaced };
    const back = gone(RECORD, 'one');
    await expect(
      withStackRecords(
        replayStackRecordsView({ Taker: taker }, new Set(), [], { completedOps: [op] } as never),
        () => new Route53Provider().create('Back', RECORD, back.properties, { replayingState: true } as never)
      )
    ).rejects.toThrow();
    expect(live()).toBe('two');
  });

  const MASKED_LIST = 'masked list';
  describe.each([RECORD, GROUP] as const)('a value-only revert of a %s beside a holder', (type) => {
    const update = (operation: string) => ({
      completedOps: [
        { logicalId: 'Taker', changeType: operation.split(' ')[0], resourceType: RECORD, wasReplaced: operation.endsWith('renamed') },
      ],
    });
    it.each([
      ['kept by --orphan', ['Taker'], undefined, undefined, 'two'],
      ['created under Retain', [], 'Retain', update('CREATE'), 'two'],
      ['updated under Retain, reverted by its own step', [], 'Retain', update('UPDATE'), 'one'],
      ['renamed onto the name under Retain, so left live', [], 'Retain', update('UPDATE renamed'), 'two'],
      ['deleted by its own step', [], undefined, update('CREATE'), 'one'],
      [
        'moved onto the name by an engine replacement under Retain',
        [],
        'Retain',
        { completedOps: [{ logicalId: 'Taker', changeType: 'UPDATE', resourceType: RECORD, physicalId: 'new', previousState: { physicalId: 'old' } }] },
        'two',
      ],
      ['whose whole value list is masked', ['Taker'], undefined, undefined, 'two', MASKED_LIST],
      ['untouched under Retain, declaring the restored value', [], 'Retain', undefined, 'one', 'one'],
    ])('%s', async (_name, orphaned, deletionPolicy, history, expected, declares = 'two') => {
      put(member('two'));
      const taker = {
        ...state('Taker', { type: RECORD }, {
          ...member(declares as string),
          ...(declares === MASKED_LIST && { ResourceRecords: '***' }),
        } as never),
        ...(deletionPolicy !== undefined && { deletionPolicy }),
      } as ResourceState;
      const back = gone(type, 'one');
      await withStackRecords(
        replayStackRecordsView({ Taker: taker }, new Set(orphaned), [], history as never),
        () =>
          new Route53Provider().update('Gone', back.physicalId, type, back.properties, gone(type, 'two').properties, { replayingState: true } as never)
      );
      expect(live()).toBe(expected);
    });
  });

  it('a value change looks for no other holder', async () => {
    put(member('two'));
    const lookedUp = { ...state('Other', SHAPES['a migrated record set naming its zone by name']!, member('x')) };
    const now = gone(RECORD, 'two');
    await withStackRecords(replayStackRecordsView({ Other: lookedUp }), () =>
      new Route53Provider().update('Gone', now.physicalId, RECORD, gone(RECORD, 'one').properties, now.properties, { replayingState: true } as never)
    );
    expect(live()).toBe('one');
    expect(send.mock.calls.map(([c]) => (c as FakeCommand).constructor.name)).not.toContain('ListHostedZonesByNameCommand');
  });

  it('a migrated record whose value is masked is handed over by its declared zone', async () => {
    put(member('two'));
    const migrated = { ...gone(RECORD, '***'), physicalId: NAME };
    await beside({ Holder: state('Holder', { type: RECORD }, member('one')) }, false, () =>
      REMOVALS.delete(migrated)
    );
    expect(live()).toBe('one');
  });
});

describe('a record that moved to another stack of the nested tree', () => {
  it.each([
    ['a record with the same value', 'v', 'v', []],
    ['a record with another value', 'w', 'w', ['UPSERT']],
    ['no record', undefined, undefined, ['DELETE']],
  ])('is held by %s of the nested stack', async (_what, held, expected, changes) => {
    const shape: Shape = { type: RECORD };
    const old = state('Moved', shape, member('v'));
    put(member('v'));
    const nested = { physicalId: 'P~C', resourceType: 'AWS::CloudFormation::Stack', properties: {} };
    const records = { C: nested as unknown as ResourceState };
    const view = deployStackRecordsView(records, { ...records, Moved: old }, new Set(['Moved']));
    const saved = { state: { resources: held === undefined ? {} : { Moved: state('Moved', shape, member(held)) } }, etag: 'e' };
    const context = {
      parentStackName: 'P',
      parentRegion: 'us-east-1',
      stateBackend: { getState: async (name: string) => (name === 'P~C' ? saved : null) },
    } as unknown as NestedStackProviderContext;
    await withNestedStackContext(context, () =>
      withNestedCleanupQueue(new NestedCleanupQueue(), () =>
        withStackRecords(view, () =>
          leavingSharedIds(new Route53Provider(), old).delete('Moved', old.physicalId, RECORD, old.properties, {
            expectedRegion: 'us-east-1',
          })
        )
      )
    );
    expect(live()).toBe(expected);
    expect(aws.changes).toEqual(changes);
  });
});
