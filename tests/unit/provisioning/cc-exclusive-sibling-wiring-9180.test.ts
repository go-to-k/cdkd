import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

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
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { ownWriteSentOf } from '../../../src/deployment/deploy-engine/own-write-omissions.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { templateSideOf } from '../../../src/provisioning/cloud-control/undeclared-resets.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, any>;

const TYPE = 'AWS::Glue::Schema';
const SCHEMA = {
  properties: {
    Arn: { type: 'string' },
    Name: { type: 'string' },
    DataFormat: { type: 'string' },
    Compatibility: { type: 'string' },
    SchemaDefinition: { type: 'string' },
    CheckpointVersion: { $ref: '#/definitions/SchemaVersion' },
  },
  definitions: {
    SchemaVersion: {
      type: 'object',
      properties: { IsLatest: { type: 'boolean' }, VersionNumber: { type: 'integer' } },
    },
  },
  required: ['Name', 'DataFormat', 'Compatibility'],
  createOnlyProperties: ['/properties/Name', '/properties/DataFormat', '/properties/SchemaDefinition'],
  readOnlyProperties: ['/properties/Arn'],
  writeOnlyProperties: ['/properties/SchemaDefinition'],
};
const BASE = { Name: 'orders', DataFormat: 'AVRO' };
const REFUSAL =
  'One of versionNumber or isLatestVersion has to be provided, both cannot be provided. (Service: Glue, Status Code: 400)';

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

let live: Bag;
/** What AWS fills beside the member an accepted request holds. */
let fill: (checkpoint: Bag) => Bag;

beforeEach(() => {
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  live = { ...BASE, Arn: 'arn', Compatibility: 'NONE', CheckpointVersion: { IsLatest: true, VersionNumber: 1 } };
  fill = (checkpoint) => ({ IsLatest: true, VersionNumber: 1, ...checkpoint });
  const outcomes = new Map<string, string | undefined>();
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    const { input } = cmd as { input: Bag };
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const token = `tok${outcomes.size + 1}`;
        const model = structuredClone(live);
        for (const { op, path, value } of JSON.parse(input.PatchDocument) as JsonPatchOp[]) {
          const keys = path.slice(1).split('/');
          const holder = keys.slice(0, -1).reduce<Bag>((at, key) => at[key], model);
          if (op === 'remove') delete holder[keys.at(-1)!];
          else holder[keys.at(-1)!] = value;
        }
        const refused = Object.keys(model['CheckpointVersion'] ?? {}).length !== 1;
        outcomes.set(token, refused ? REFUSAL : undefined);
        if (!refused) live = { ...model, CheckpointVersion: fill(model['CheckpointVersion']) };
        return Promise.resolve({ ProgressEvent: { RequestToken: token } });
      }
      case 'GetResourceRequestStatusCommand': {
        const refused = outcomes.get(input.RequestToken);
        return Promise.resolve({
          ProgressEvent: refused
            ? { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: refused }
            : { OperationStatus: 'SUCCESS', Identifier: 'arn' },
        });
      }
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'arn', Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
});

const BY_NUMBER = { VersionNumber: 1 };
const BY_LATEST = { IsLatest: true };
const bag = (Compatibility: string, CheckpointVersion?: Bag): Bag => ({
  ...BASE,
  Compatibility,
  ...(CheckpointVersion && { CheckpointVersion }),
});
const update = (desired: Bag, previous: Bag, context?: UpdateContext) =>
  new CloudControlProvider().update('Gn', 'arn', TYPE, desired, previous, context);
const removals = (): string[] =>
  sentPatches().at(-1)!.filter(({ op }) => op === 'remove').map(({ path }) => path);

describe('every route to a Cloud Control update (go-to-k/cdkd#9180)', () => {
  const readBack = (compatibility: string): Bag => bag(compatibility, { IsLatest: true, VersionNumber: 1 });
  const ROUTES: [string, Bag, Bag, UpdateContext | undefined, string][] = [
    ['deploy, VersionNumber declared', bag('BACKWARD', BY_NUMBER), bag('NONE', BY_NUMBER), undefined, 'IsLatest'],
    ['deploy, IsLatest declared', bag('BACKWARD', BY_LATEST), bag('NONE', BY_LATEST), undefined, 'VersionNumber'],
    ['rollback, VersionNumber declared', bag('BACKWARD', BY_NUMBER), bag('FULL', BY_NUMBER), { replayingState: true }, 'IsLatest'],
    ['revert, VersionNumber declared', readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate: bag('BACKWARD', BY_NUMBER) }, 'IsLatest'],
    ['revert, IsLatest declared', readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate: bag('BACKWARD', BY_LATEST) }, 'VersionNumber'],
  ];
  it.each(ROUTES)('%s', async (_route, desired, previous, context, removed) => {
    await update(desired, previous, context);
    expect(sentPatches()).toHaveLength(2);
    expect(sentPatches()[0]!.map(({ path }) => path)).toEqual(['/Compatibility']);
    expect(removals()).toEqual([`/CheckpointVersion/${removed}`]);
    expect(live['Compatibility']).toBe('BACKWARD');
    expect(warn.mock.calls.some(([line]) => String(line).includes(`/CheckpointVersion/${removed}`))).toBe(true);
  });

  it('a revert that does not know the template, or whose template lacks the object, stays refused', async () => {
    for (const recordedTemplate of [undefined, bag('BACKWARD')]) {
      mockCloudControlSend.mockClear();
      await expect(
        update(readBack('BACKWARD'), readBack('DISABLED'), { desiredFromAwsReadback: true, recordedTemplate })
      ).rejects.toThrow('both cannot be provided');
      expect(sentPatches()).toHaveLength(1);
    }
  });

  it('a revert that makes AWS change the removed member fails, naming it', async () => {
    fill = (checkpoint) => ({ ...checkpoint, IsLatest: false });
    await expect(
      update(readBack('BACKWARD'), readBack('DISABLED'), {
        desiredFromAwsReadback: true,
        recordedTemplate: bag('BACKWARD', BY_NUMBER),
      })
    ).rejects.toThrow('/CheckpointVersion/IsLatest');
  });

  it('a member removed in the same update leaves nothing to re-send without', async () => {
    await update(bag('BACKWARD', BY_NUMBER), bag('NONE', { IsLatest: true, VersionNumber: 1 }));
    expect(sentPatches()).toHaveLength(1);
    expect(sentPatches()[0]).toContainEqual({ op: 'replace', path: '/CheckpointVersion', value: BY_NUMBER });
  });

  it('a protection flip takes no part', () => {
    expect(templateSideOf(undefined)).toMatchObject({ desiredIsReadBack: false, retryNamedUndeclaredMembers: true });
    expect(templateSideOf({ desiredFromAwsReadback: true })).toEqual({
      desiredIsReadBack: true,
      retryNamedUndeclaredMembers: false,
      recordedTemplate: undefined,
    });
  });
});

describe('the drift baseline after the re-send (go-to-k/cdkd#9180)', () => {
  const record = (properties: Bag, observedProperties?: Bag): any =>
    structuredClone({
      physicalId: 'arn', resourceType: TYPE, provisionedBy: 'cc-api', properties, attributes: {}, dependencies: [],
      ...(observedProperties && { observedProperties }),
    });

  async function deployed(observed: Bag): Promise<{ result: Bag; drift: string[] }> {
    const [before, after] = [bag('NONE', BY_NUMBER), bag('BACKWARD', BY_NUMBER)];
    const result = await update(after, before);
    const provider = new CloudControlProvider();
    const target = record(after);
    await installExpectedBaseline(
      { logger: { debug: vi.fn(), warn: vi.fn() }, providerRegistry: { getProviderFor: () => ({ provider }) } as never },
      'Gn', target, structuredClone(live), { Gn: target }, record(before, observed),
      undefined, [], undefined, ownWriteSentOf(result, record(before, observed))?.resetUndeclared
    );
    const changes = await computeDriftChanges({
      resource: target, logicalId: 'Gn', provider, comparisonBaseline: target.observedProperties,
      aws: structuredClone(live), resolvePrincipalUniqueId: async () => undefined, readContext: {} as never,
    } as never);
    return { result, drift: changes.map(({ path }) => path) };
  }
  const observed = (checkpoint: Bag): Bag => ({ ...BASE, Arn: 'arn', Compatibility: 'NONE', CheckpointVersion: checkpoint });

  it('AWS filling the same value in again resets nothing', async () => {
    const { result, drift } = await deployed(observed({ IsLatest: true, VersionNumber: 1 }));
    expect(result['resetUndeclared']).toBeUndefined();
    expect(drift).toEqual([]);
  });

  it('a value the re-send made AWS change is no drift', async () => {
    fill = (checkpoint) => ({ ...checkpoint, IsLatest: false });
    const { result, drift } = await deployed(observed({ IsLatest: true, VersionNumber: 1 }));
    expect(result['resetUndeclared']).toEqual([['CheckpointVersion', 'IsLatest']]);
    expect(drift).toEqual([]);
  });

  it('a member AWS no longer returns is no drift', async () => {
    fill = (checkpoint) => checkpoint;
    expect((await deployed(observed({ IsLatest: true, VersionNumber: 1 }))).drift).toEqual([]);
  });

  it('an outside change that AWS kept through the removal is still drift', async () => {
    live['CheckpointVersion'].IsLatest = false;
    fill = (checkpoint) => ({ ...checkpoint, IsLatest: false });
    const { result, drift } = await deployed(observed({ IsLatest: true, VersionNumber: 1 }));
    expect(result['resetUndeclared']).toBeUndefined();
    expect(drift).toEqual(['CheckpointVersion.IsLatest']);
  });
});
