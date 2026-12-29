/**
 * Property twin of `specs/tla/secret-slot` for a Route 53 record set: whatever two records of the
 * stack name one record set, removing it from either leaves AWS holding what the survivor declares.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceRecordSet } from '@aws-sdk/client-route-53';
import type { ResourceState } from '../../../src/types/state.js';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';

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
}
const SHAPES: Record<string, Shape> = {
  'a record set': { type: RECORD },
  'a member of a group': { type: GROUP },
  'a migrated record set naming its zone by name': { type: RECORD, zoneByName: true },
  'a migrated group naming its zone by name': { type: GROUP, zoneByName: true },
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
  const zoneProps = shape.zoneByName ? { HostedZoneName: 'example.com.' } : { HostedZoneId: zone };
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
    const { RecordSets, ...rest } = gone.properties;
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
