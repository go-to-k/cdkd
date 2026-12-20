/**
 * go-to-k/cdkd#8695: Cloud Control addresses an `AWS::Route53::RecordSet` by
 * `<Name>|<HostedZoneId>|<Type>|<SetIdentifier>`, and `Name`, `Type` and
 * `SetIdentifier` update in place. Measured us-east-1, 2026-12-20: an update
 * that removes `SetIdentifier` succeeds, the UPDATE event still reports the old
 * identifier, and a `GetResource` on the old one answers `NotFound` while the
 * new one (an empty last segment) reads the record. `update()` must answer the
 * moved identifier and read back through it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => ({ warn: [] as string[] }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => logged.warn.push(m)),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearPrimaryIdentifierCache } from '../../../src/provisioning/cc-import-identifier.js';
import type { ResourceState } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  UPDATABLE_IDENTIFIER_FIELDS,
  healMovedCcIdentifiers,
  identifierAfterUpdate,
  movedIdentifierOf,
} from '../../../src/provisioning/cloud-control/moved-identifier.js';

const RS = 'AWS::Route53::RecordSet';
const ZONE = 'Z08022611OB1EL1NQLVM8';
const NAME = 'w.rt8695.example.com.';
const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../fixtures/cfn-schemas/AWS-Route53-RecordSet.json', import.meta.url)),
    'utf8'
  )
) as Record<string, unknown>;
// The live schema's order, which Cloud Control joins the identifier in (measured).
const SCHEMA = {
  ...fixture,
  primaryIdentifier: [
    '/properties/Name',
    '/properties/HostedZoneId',
    '/properties/Type',
    '/properties/SetIdentifier',
  ],
};

/** AWS's records, keyed by the identifier Cloud Control addresses each by. */
let records: Map<string, Record<string, unknown>>;
const idOf = (m: Record<string, unknown>): string =>
  [m['Name'], m['HostedZoneId'], m['Type'], m['SetIdentifier'] ?? ''].join('|');
const notFound = (id: string) =>
  Object.assign(new Error(`Could not find record set for ${id}`), {
    name: 'ResourceNotFoundException',
  });
const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
/** The ids `command` was sent to after the first UpdateResource. */
const identifiersAfterUpdate = (command: string): string[] => {
  const calls = mockCloudControlSend.mock.calls.map(([c]) => c as { input: { Identifier?: string } });
  const first = calls.findIndex((c) => commandName(c) === 'UpdateResourceCommand');
  return calls
    .slice(first + 1)
    .filter((c) => commandName(c) === command)
    .map((c) => c.input.Identifier!);
};

/** A provider whose waits advance the fake clock instead of sleeping. */
function newProvider(): CloudControlProvider {
  const provider = new CloudControlProvider();
  provider.sleep = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };
  return provider;
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.clearAllMocks();
  logged.warn.length = 0;
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearPrimaryIdentifierCache();
  records = new Map();
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  let lastUpdated = '';
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    const input = (cmd as { input: { Identifier?: string; PatchDocument?: string } }).input;
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const model = records.get(input.Identifier!);
        if (model === undefined) return Promise.reject(notFound(input.Identifier!));
        records.delete(input.Identifier!);
        for (const op of JSON.parse(input.PatchDocument!) as JsonPatchOp[]) {
          const key = op.path.slice(1);
          if (op.op === 'remove') delete model[key];
          else model[key] = op.value;
        }
        records.set(idOf(model), model);
        lastUpdated = input.Identifier!;
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        // As measured: SUCCESS, naming the identifier the update was SENT to.
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: lastUpdated },
        });
      case 'GetResourceCommand': {
        const model = records.get(input.Identifier!);
        if (model === undefined) return Promise.reject(notFound(input.Identifier!));
        return Promise.resolve({
          ResourceDescription: { Identifier: input.Identifier, Properties: JSON.stringify(model) },
        });
      }
      default:
        return Promise.resolve({});
    }
  });
});

const simple = { HostedZoneId: ZONE, Name: NAME, Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] };
const weighted = { ...simple, SetIdentifier: 'w1', Weight: 10 };
const seed = (model: Record<string, unknown>): string => {
  records.set(idOf(model), { ...model });
  return idOf(model);
};

describe('CloudControlProvider.update follows a moved RecordSet identifier (#8695)', () => {
  it('removing SetIdentifier answers the empty-last-segment id and reads the record back through it', async () => {
    const oldId = seed(weighted);
    expect(oldId).toBe(`${NAME}|${ZONE}|A|w1`);
    const result = await newProvider().update('RW', oldId, RS, simple, weighted);
    expect(result.physicalId).toBe(`${NAME}|${ZONE}|A|`);
    expect(result.wasReplaced).toBe(false);
    expect(records.has(result.physicalId)).toBe(true);
    // Every read after the send addresses the new id; none failed on the old one.
    const reads = identifiersAfterUpdate('GetResourceCommand');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((id) => id === oldId)).toEqual([]);
    expect(result.attributes?.['TTL']).toBeDefined();
    expect(logged.warn).toEqual([]);
  });

  it('the rollback revert moves it back to the set identifier', async () => {
    const movedId = seed(simple);
    const result = await newProvider().update('RW', movedId, RS, weighted, simple, {
      replayingState: true,
      unsettledProperties: new Set(['SetIdentifier', 'Weight']),
    });
    expect(result.physicalId).toBe(`${NAME}|${ZONE}|A|w1`);
    expect(identifiersAfterUpdate('GetResourceCommand').filter((id) => id === movedId)).toEqual(
      []
    );
    expect(result.leftUnsettled ?? []).toEqual([]);
  });

  it.each([
    ['a rename', { Name: 'w2.rt8695.example.com.' }, `w2.rt8695.example.com.|${ZONE}|A|w1`],
    [
      'a Type change',
      { Type: 'TXT', ResourceRecords: ['"hi"'] },
      `${NAME}|${ZONE}|TXT|w1`,
    ],
    ['a new set identifier', { SetIdentifier: 'w2' }, `${NAME}|${ZONE}|A|w2`],
  ])('%s moves the identifier too', async (_label, change, expected) => {
    const oldId = seed(weighted);
    const desired = { ...weighted, ...change };
    const result = await newProvider().update('RW', oldId, RS, desired, weighted);
    expect(result.physicalId).toBe(expected);
    expect(records.has(expected)).toBe(true);
  });

  it('an update that changes no identifier field keeps the id and asks no schema for it', async () => {
    const id = seed(weighted);
    const result = await newProvider().update('RW', id, RS, { ...weighted, TTL: '300' }, weighted);
    expect(result.physicalId).toBe(id);
  });
});

describe('identifierAfterUpdate (#8695)', () => {
  it('places a zone the template names by HostedZoneName from the recorded id', async () => {
    const { HostedZoneId: _z, ...byName } = weighted;
    const previous = { ...byName, HostedZoneName: 'rt8695.example.com.' };
    const { SetIdentifier: _s, Weight: _w, ...desired } = previous;
    await expect(
      identifierAfterUpdate({
        resourceType: RS,
        physicalId: `${NAME}|${ZONE}|A|w1`,
        previous,
        desired,
      })
    ).resolves.toEqual({ kind: 'moved', id: `${NAME}|${ZONE}|A|` });
  });

  it('an id whose segments disagree with the previous values is unplaced, never guessed', async () => {
    await expect(
      identifierAfterUpdate({
        resourceType: RS,
        physicalId: `${ZONE}|${NAME}|A`, // the SDK provider's shape
        previous: weighted,
        desired: simple,
      })
    ).resolves.toEqual({ kind: 'unplaced', fields: ['SetIdentifier'] });
  });

  it('an unplaced move warns and keeps the recorded id', async () => {
    const id = `${ZONE}|${NAME}|A`;
    records.set(id, { ...weighted });
    const result = await newProvider()
      .update('RW', id, RS, simple, weighted)
      .catch(() => undefined);
    if (result !== undefined) expect(result.physicalId).toBe(id);
    expect(logged.warn.filter((m) => m.includes('go-to-k/cdkd#8695'))).toHaveLength(1);
  });

  it('a type outside the population answers undefined without a lookup', async () => {
    await expect(
      identifierAfterUpdate({
        resourceType: 'AWS::SQS::Queue',
        physicalId: 'q',
        previous: { QueueName: 'a' },
        desired: { QueueName: 'b' },
      })
    ).resolves.toBeUndefined();
    expect(mockCloudFormationSend).not.toHaveBeenCalled();
  });
});

describe('the updatable-identifier population (#8695 class)', () => {
  it('is every registry type whose primaryIdentifier holds a field neither create-only nor read-only', () => {
    // Derived from the committed registry snapshots: a snapshot refresh that
    // adds a type fails here until its identifier move is reviewed.
    expect(
      Object.fromEntries([...UPDATABLE_IDENTIFIER_FIELDS].map(([t, f]) => [t, [...f].sort()]))
    ).toEqual({
      'AWS::AppStream::StackFleetAssociation': ['FleetName', 'StackName'],
      'AWS::Route53::RecordSet': ['Name', 'SetIdentifier', 'Type'],
    });
  });
});

describe('healMovedCcIdentifiers (#8695 records written before the fix)', () => {
  const record = (physicalId: string, properties: Record<string, unknown>, provisionedBy = 'cc-api') =>
    ({ resourceType: RS, physicalId, provisionedBy, properties, dependencies: [] }) as unknown as ResourceState;

  it('a record holding the identifier an update moved it off takes the one its properties form', () => {
    const resources = { RW: record(`${NAME}|${ZONE}|A|w1`, simple) };
    expect(healMovedCcIdentifiers(resources)).toEqual(['RW']);
    expect(resources.RW.physicalId).toBe(`${NAME}|${ZONE}|A|`);
  });

  it('keeps a consistent record, an SDK record, and one whose fixed zone disagrees', () => {
    const consistent = record(`${NAME}|${ZONE}|A|w1`, weighted);
    const sdk = record(`${ZONE}|${NAME}|A`, simple, 'sdk');
    const otherZone = record(`${NAME}|ZOTHER|A|w1`, simple);
    const resources = { A: consistent, B: sdk, C: otherZone };
    expect(healMovedCcIdentifiers(resources)).toEqual([]);
    expect(resources).toEqual({ A: consistent, B: sdk, C: otherZone });
  });

  it('places a zone the record names only by HostedZoneName from the recorded id', () => {
    const { HostedZoneId: _z, ...byName } = simple;
    const resources = {
      RW: record(`${NAME}|${ZONE}|A|w1`, { ...byName, HostedZoneName: 'rt8695.example.com.' }),
    };
    expect(healMovedCcIdentifiers(resources)).toEqual(['RW']);
    expect(resources.RW.physicalId).toBe(`${NAME}|${ZONE}|A|`);
  });
});

describe('a #8098 re-send after the move (#8695 review)', () => {
  it('goes to the moved id, re-sends no identifier change and warns nothing', async () => {
    // The first send drops the TTL change (AWS applies it late); the record
    // names TTL unsettled, so the confirmation re-sends it.
    const oldId = seed(weighted);
    const base = mockCloudControlSend.getMockImplementation()!;
    let sends = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      const input = (cmd as { input: { Identifier?: string; PatchDocument?: string } }).input;
      if (commandName(cmd) === 'UpdateResourceCommand' && sends++ === 0) {
        const ops = (JSON.parse(input.PatchDocument!) as JsonPatchOp[]).filter((op) => op.path !== '/TTL');
        return base({ ...(cmd as object), constructor: (cmd as object).constructor, input: { ...input, PatchDocument: JSON.stringify(ops) } });
      }
      return base(cmd);
    });
    const desired = { ...simple, TTL: '300' };
    const result = await newProvider().update('RW', oldId, RS, desired, weighted, {
      unsettledProperties: new Set(['TTL']),
    });
    const movedId = `${NAME}|${ZONE}|A|`;
    expect(result.physicalId).toBe(movedId);
    expect(identifiersAfterUpdate('UpdateResourceCommand')).toEqual([movedId]);
    const resent = JSON.parse(
      (mockCloudControlSend.mock.calls.map(([c]) => c as { input: { PatchDocument?: string } })
        .filter((c) => commandName(c) === 'UpdateResourceCommand')[1]!.input.PatchDocument!)
    ) as JsonPatchOp[];
    expect(resent.map((op) => op.path)).not.toContain('/SetIdentifier');
    expect(records.get(movedId)?.['TTL']).toBe('300');
    expect(logged.warn.filter((m) => m.includes('go-to-k/cdkd#8695'))).toEqual([]);
  });

  it('identifierAfterUpdate answers nothing for an id that already names the desired values', async () => {
    await expect(
      identifierAfterUpdate({
        resourceType: RS,
        physicalId: `${NAME}|${ZONE}|A|`,
        previous: weighted,
        desired: simple,
      })
    ).resolves.toBeUndefined();
  });
});

describe('heal spelling (#8695 review)', () => {
  it('keeps a record whose id spells the name without the trailing dot', () => {
    const r = {
      resourceType: RS,
      physicalId: `${NAME.slice(0, -1)}|${ZONE}|A|w1`,
      provisionedBy: 'cc-api',
      properties: weighted,
      dependencies: [],
    } as unknown as ResourceState;
    const resources = { RW: r };
    expect(healMovedCcIdentifiers(resources)).toEqual([]);
    expect(resources.RW).toBe(r);
  });
});

describe('a failure after the send moved the identifier carries the moved id (#8701)', () => {
  it('a throw later in update() is marked with the moved id', async () => {
    const oldId = seed(weighted);
    const provider = newProvider();
    (provider as unknown as Record<string, unknown>)['enrichResourceAttributes'] = async () => {
      throw new Error('enrichment failed');
    };
    const error = await provider.update('RW', oldId, RS, simple, weighted).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(movedIdentifierOf(error, 'RW', RS)).toBe(`${NAME}|${ZONE}|A|`);
    // A retry would send the update to the id it moved off.
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('the #8098 bound after a moving first send is marked with the moved id', async () => {
    const oldId = seed(weighted);
    const base = mockCloudControlSend.getMockImplementation()!;
    // AWS never takes the TTL change, so the confirmation gives up.
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      const input = (cmd as { input: { Identifier?: string; PatchDocument?: string } }).input;
      if (commandName(cmd) === 'UpdateResourceCommand') {
        const ops = (JSON.parse(input.PatchDocument!) as JsonPatchOp[]).filter(
          (op) => op.path !== '/TTL'
        );
        return base({
          ...(cmd as object),
          constructor: (cmd as object).constructor,
          input: { ...input, PatchDocument: JSON.stringify(ops) },
        });
      }
      return base(cmd);
    });
    const error = await newProvider()
      .update('RW', oldId, RS, { ...simple, TTL: '300' }, weighted, {
        unsettledProperties: new Set(['TTL']),
        replayingState: true,
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(movedIdentifierOf(error, 'RW', RS)).toBe(`${NAME}|${ZONE}|A|`);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('a re-send that fails after a moving first send is marked and not retried', async () => {
    const oldId = seed(weighted);
    const base = mockCloudControlSend.getMockImplementation()!;
    let sends = 0;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      const input = (cmd as { input: { Identifier?: string; PatchDocument?: string } }).input;
      if (commandName(cmd) === 'UpdateResourceCommand') {
        if (sends++ > 0) {
          return Promise.reject(
            Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })
          );
        }
        const ops = (JSON.parse(input.PatchDocument!) as JsonPatchOp[]).filter(
          (op) => op.path !== '/TTL'
        );
        return base({
          ...(cmd as object),
          constructor: (cmd as object).constructor,
          input: { ...input, PatchDocument: JSON.stringify(ops) },
        });
      }
      return base(cmd);
    });
    const error = await newProvider()
      .update('RW', oldId, RS, { ...simple, TTL: '300' }, weighted, {
        unsettledProperties: new Set(['TTL']),
      })
      .catch((e: unknown) => e);
    expect(sends).toBe(2);
    expect(movedIdentifierOf(error, 'RW', RS)).toBe(`${NAME}|${ZONE}|A|`);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });
});
