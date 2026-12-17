/**
 * go-to-k/cdkd#8485 beside the recoveries that skip write-only keys because
 * #809 re-sends them: a key left out as carrying no write-only value is not
 * re-sent, so #8175 (a cleared declared key) and #8181 (a required key the
 * read model lacks) must treat it as readable. The harness is #8175's
 * StackSet with a nested write-only path added under `AutoDeployment`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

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
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';

const SS = 'AWS::CloudFormation::StackSet';
const ID = 'c8485-ss:0000';
const AUTO = { Enabled: true };
const SCHEMA = {
  typeName: SS,
  properties: {
    StackSetName: { type: 'string' },
    StackSetId: { type: 'string' },
    PermissionModel: { type: 'string' },
    Description: { type: 'string' },
    ManagedExecution: { type: 'object', properties: { Active: { type: 'boolean' } } },
    AutoDeployment: {
      type: 'object',
      properties: { Enabled: { type: 'boolean' }, RetainStacksOnAccountRemoval: { type: 'boolean' } },
    },
    Tags: {
      type: 'array',
      items: { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } } },
    },
  },
  required: ['StackSetName', 'PermissionModel'],
  createOnlyProperties: ['/properties/StackSetName', '/properties/PermissionModel'],
  readOnlyProperties: ['/properties/StackSetId'],
  writeOnlyProperties: ['/properties/AutoDeployment/RetainStacksOnAccountRemoval'],
  primaryIdentifier: ['/properties/StackSetId'],
};

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

let live: Record<string, unknown>;
/** The handler's side effect: a ManagedExecution change clears AutoDeployment. */
let clearsAuto: boolean;
/** A required key the read model lacks, refused until a send writes it (#8181). */
let refusedKey: string | undefined;

beforeEach(() => {
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  clearsAuto = false;
  refusedKey = undefined;
  live = {
    StackSetName: 'c8485-ss',
    StackSetId: ID,
    PermissionModel: 'SELF_MANAGED',
    ManagedExecution: { Active: true },
    AutoDeployment: AUTO,
    Tags: [{ Key: 'k1', Value: 'v1' }],
  };
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse((cmd as { input: { PatchDocument: string } }).input.PatchDocument) as JsonPatchOp[];
        if (refusedKey !== undefined && !(refusedKey in live) && !ops.some((op) => op.path === `/${refusedKey}`)) {
          return Promise.reject(
            Object.assign(new Error(`Model validation failed (#: required key [${refusedKey}] not found)`), {
              name: 'ValidationException',
            })
          );
        }
        for (const op of ops) {
          const key = op.path.slice(1);
          if (op.op === 'remove') delete live[key];
          else live[key] = op.value;
        }
        if (clearsAuto && ops.some((op) => op.path === '/ManagedExecution')) delete live['AutoDeployment'];
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: ID } });
      case 'GetResourceCommand':
        return Promise.resolve({ ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) } });
      default:
        return Promise.resolve({});
    }
  });
});

const v0 = {
  StackSetName: 'c8485-ss',
  PermissionModel: 'SELF_MANAGED',
  ManagedExecution: { Active: true },
  AutoDeployment: AUTO,
  Tags: [{ Key: 'k1', Value: 'v1' }],
};
const observedV0 = { ...v0, StackSetId: ID };

describe('a key left out as carrying no write-only value is recovered as readable (go-to-k/cdkd#8485)', () => {
  it('#8175: an update that clears it sends it back once', async () => {
    clearsAuto = true;
    const { ManagedExecution: _me, ...v1 } = v0;
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, { observedBeforeUpdate: observedV0 });
    const patches = sentPatches();
    // Left out of the update itself, then restored by the #8175 send.
    expect(patches[0]).toEqual([{ op: 'remove', path: '/ManagedExecution' }]);
    expect(patches[1]).toEqual([{ op: 'add', path: '/AutoDeployment', value: AUTO }]);
    expect(live['AutoDeployment']).toEqual(AUTO);
  });

  it('#8181: a refusal naming it as a missing required key is re-sent with it', async () => {
    refusedKey = 'AutoDeployment';
    delete live['AutoDeployment'];
    const tagged = { ...v0, Tags: [{ Key: 'k1', Value: 'v2' }] };
    await new CloudControlProvider().update('SS', ID, SS, tagged, v0, { observedBeforeUpdate: observedV0 });
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[0]!.map((op) => op.path)).toEqual(['/Tags']);
    expect(patches[1]).toContainEqual({ op: 'add', path: '/AutoDeployment', value: AUTO });
    expect(live['AutoDeployment']).toEqual(AUTO);
  });
});
