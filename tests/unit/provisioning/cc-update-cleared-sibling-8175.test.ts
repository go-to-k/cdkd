/**
 * go-to-k/cdkd#8175: removing a SELF_MANAGED StackSet's `ManagedExecution`
 * makes AWS clear its `Description` (measured us-east-1, 2026-12-12). Cloud
 * Control applies cdkd's diff-only patch onto the live model, so no later
 * update sends `Description` again. `CloudControlProvider.update` proves the
 * loss from the record's pre-update snapshot and the post-update read-back,
 * and sends the declared value once more.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => ({ warn: [] as string[], info: [] as string[] }));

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
    info: vi.fn((m: string) => logged.info.push(m)),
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
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';

const SS = 'AWS::CloudFormation::StackSet';
const ID = 'c8175-ss:0000';
const DESC = 'v0 stackset description';
const SCHEMA = {
  typeName: SS,
  properties: {
    StackSetName: { type: 'string' },
    StackSetId: { type: 'string' },
    PermissionModel: { type: 'string' },
    Description: { type: 'string' },
    ManagedExecution: { type: 'object', properties: { Active: { type: 'boolean' } } },
    Tags: {
      type: 'array',
      items: { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } } },
    },
    TemplateBody: { type: 'string' },
    TemplateURL: { type: 'string' },
  },
  required: ['StackSetName', 'PermissionModel'],
  createOnlyProperties: ['/properties/StackSetName', '/properties/PermissionModel'],
  readOnlyProperties: ['/properties/StackSetId'],
  writeOnlyProperties: ['/properties/TemplateURL'],
  primaryIdentifier: ['/properties/StackSetId'],
};

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

let live: Record<string, unknown>;
/** AWS's measured side effect: a ManagedExecution change clears Description. */
let clearsDescription: boolean;
/** A required key the read model omits, refused until a send writes it (#8181). */
let refusedKey: string | undefined;
/** A non-sparse UPDATE event model, or none (as measured for StackSet). */
let eventModel: Record<string, unknown> | undefined;
/** Cloud Control refuses the extra add (the update itself succeeded). */
let refuseDescriptionAdd: boolean;

function apply(ops: JsonPatchOp[]): void {
  for (const op of ops) {
    const key = op.path.slice(1);
    if (op.op === 'remove') delete live[key];
    else live[key] = op.value;
  }
  if (clearsDescription && ops.some((op) => op.path === '/ManagedExecution')) {
    delete live['Description'];
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  logged.warn.length = 0;
  logged.info.length = 0;
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  clearsDescription = true;
  refusedKey = undefined;
  eventModel = undefined;
  refuseDescriptionAdd = false;
  live = {
    StackSetName: 'c8175-ss',
    StackSetId: ID,
    PermissionModel: 'SELF_MANAGED',
    Description: DESC,
    ManagedExecution: { Active: true },
    Tags: [{ Key: 'k1', Value: 'v1' }],
  };
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(
          (cmd as { input: { PatchDocument: string } }).input.PatchDocument
        ) as JsonPatchOp[];
        if (
          refusedKey !== undefined &&
          !(refusedKey in live) &&
          !ops.some((op) => op.path === `/${refusedKey}`)
        ) {
          return Promise.reject(
            Object.assign(
              new Error(`Model validation failed (#: required key [${refusedKey}] not found)`),
              { name: 'ValidationException' }
            )
          );
        }
        if (refuseDescriptionAdd && ops.some((op) => op.op === 'add' && op.path === '/Description')) {
          return Promise.reject(
            Object.assign(new Error('Model validation failed'), { name: 'ValidationException' })
          );
        }
        apply(ops);
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        // As measured: the UPDATE SUCCESS event carries no ResourceModel.
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus: 'SUCCESS',
            Identifier: ID,
            ...(eventModel !== undefined && { ResourceModel: JSON.stringify(eventModel) }),
          },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) },
        });
      default:
        return Promise.resolve({});
    }
  });
});

const v0 = {
  StackSetName: 'c8175-ss',
  PermissionModel: 'SELF_MANAGED',
  Description: DESC,
  ManagedExecution: { Active: true },
  Tags: [{ Key: 'k1', Value: 'v1' }],
};
const { ManagedExecution: _me, ...v1 } = v0;
const observedV0 = { ...v0, StackSetId: ID };

describe('CloudControlProvider.update sends back a declared key the update cleared (#8175)', () => {
  it('the measured StackSet case: one extra add /Description, restored, recorded as written', async () => {
    const result = await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(2);
    expect(patches[0]).toEqual([{ op: 'remove', path: '/ManagedExecution' }]);
    expect(patches[1]).toEqual([{ op: 'add', path: '/Description', value: DESC }]);
    expect(live['Description']).toBe(DESC);
    expect(result.sentTopLevelKeys).toContain('Description');
    // The newest read replaces the attributes: Description is back (masked as a non-attribute key).
    expect(Object.keys(result.attributes ?? {})).toContain('Description');
    expect(result.leftUnsettled ?? []).not.toContain('Description');
    expect(logged.info.some((m) => m.includes('[cc-cleared-sibling]'))).toBe(true);
    expect(logged.warn.filter((m) => m.includes('[cc-cleared-sibling]'))).toEqual([]);
  });

  it('a key the extra send does not restore is left unsettled, not recorded as written', async () => {
    // AWS refuses to keep it: every write clears it again.
    const base = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      const out = base(cmd);
      if (commandName(cmd) === 'UpdateResourceCommand') delete live['Description'];
      return out;
    });
    const result = await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(2);
    expect(result.leftUnsettled).toContain('Description');
    expect(result.sentTopLevelKeys ?? []).not.toContain('Description');
    expect(logged.warn.some((m) => m.includes('[cc-cleared-sibling]'))).toBe(true);
  });

  it('sends nothing more without the record snapshot (the context the deploy hands)', async () => {
    await new CloudControlProvider().update('SS', ID, SS, v1, v0);
    expect(sentPatches()).toHaveLength(1);
  });

  it('sends nothing more on a drift --revert or a rollback replay', async () => {
    for (const flag of [{ desiredFromAwsReadback: true }, { replayingState: true }]) {
      vi.clearAllMocks();
      mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
      live['Description'] = DESC;
      live['ManagedExecution'] = { Active: true };
      await new CloudControlProvider()
        .update('SS', ID, SS, v1, v0, { observedBeforeUpdate: observedV0, ...flag })
        .catch(() => undefined);
      expect(sentPatches().filter((p) => p.some((op) => op.path === '/Description'))).toEqual([]);
    }
  });

  it('sends nothing more when AWS kept the key', async () => {
    clearsDescription = false;
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(1);
  });

  it('sends nothing more for a key the record proves the read model omits (#8171)', async () => {
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
      readModelOmittedKeys: ['Description'],
    });
    expect(sentPatches()).toHaveLength(1);
  });

  it('a partial UPDATE event model lacking the key proves nothing: the fresh read holds it (#8175 review)', async () => {
    clearsDescription = false;
    eventModel = { StackSetId: ID, StackSetName: 'c8175-ss', Tags: v0.Tags };
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(1);
  });

  it('a refused extra send leaves the successful update standing, reported with its cause, never unsettled (#8175 review)', async () => {
    refuseDescriptionAdd = true;
    const result = await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(2);
    expect(result.leftUnsettled ?? []).not.toContain('Description');
    expect(result.sentTopLevelKeys ?? []).not.toContain('Description');
    expect(logged.warn.some((m) => m.includes('ValidationException'))).toBe(true);
  });

  it('a read before the send that already lacked the key: lost out of band, nothing sent (T1)', async () => {
    // Removed out of band since the last deploy; the snapshot still holds it.
    delete live['Description'];
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    const reads = mockCloudControlSend.mock.calls.map(([c]) => commandName(c));
    // The pre-send read happened before the update (the path this pins).
    expect(reads.indexOf('GetResourceCommand')).toBeLessThan(reads.indexOf('UpdateResourceCommand'));
    expect(sentPatches()).toHaveLength(1);
  });

  it('a create-only key is never sent back (the schema wiring, path.length === 1)', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        ...SCHEMA,
        createOnlyProperties: [...SCHEMA.createOnlyProperties, '/properties/Description'],
      }),
    });
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(1);
  });

  it('a NESTED create-only path never makes its top-level key create-only (path.length === 1)', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        ...SCHEMA,
        createOnlyProperties: [...SCHEMA.createOnlyProperties, '/properties/Description/Nested'],
      }),
    });
    await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    expect(sentPatches()).toHaveLength(2);
  });

  it('a throttled confirming read is retried, not read as "nothing to send" (K1)', async () => {
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
    try {
      const base = mockCloudControlSend.getMockImplementation()!;
      let updates = 0;
      let throttled = false;
      mockCloudControlSend.mockImplementation((cmd: unknown) => {
        if (commandName(cmd) === 'UpdateResourceCommand') updates += 1;
        // The first read after the sparse read-back is the confirming read.
        if (commandName(cmd) === 'GetResourceCommand' && updates === 1 && !throttled) {
          const reads = mockCloudControlSend.mock.calls.filter(
            ([c]) => commandName(c) === 'GetResourceCommand'
          ).length;
          if (reads >= 3) {
            throttled = true;
            return Promise.reject(
              Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
            );
          }
        }
        return base(cmd);
      });
      await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
        observedBeforeUpdate: observedV0,
      });
      expect(throttled).toBe(true);
      expect(sentPatches()).toHaveLength(2);
      expect(live['Description']).toBe(DESC);
    } finally {
      delete ccModelReadRetryDelays.sleep;
    }
  });

  describe('a #8098 confirmation re-run inside the same update() (T3)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('spends one extra send per update() call: the re-run warns, never sends a fourth', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const base = mockCloudControlSend.getMockImplementation()!;
      let accepted = 0;
      mockCloudControlSend.mockImplementation((cmd: unknown) => {
        const before = live['Tags'];
        const out = base(cmd) as Promise<unknown>;
        if (commandName(cmd) !== 'UpdateResourceCommand') return out;
        accepted += 1;
        // The first Tags write lands late (never, here); the re-run's lands.
        if (accepted === 1) live['Tags'] = before;
        return out;
      });
      const provider = new CloudControlProvider();
      provider.sleep = async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
      };
      const tags = [{ Key: 'k1', Value: 'v2' }];
      await provider.update('SS', ID, SS, { ...v1, Tags: tags }, v0, {
        observedBeforeUpdate: observedV0,
        unsettledProperties: new Set(['Tags']),
      });
      const patches = sentPatches();
      // Run 1: the update, then #8175's add. Run 2 (the #8098 re-send): the update only.
      expect(patches).toHaveLength(3);
      expect(patches[1]).toEqual([{ op: 'add', path: '/Description', value: DESC }]);
      expect(patches[2]!.some((op) => op.path === '/Description')).toBe(false);
      // Run 2 cleared it again: the key run 1 restored is reported, once.
      expect(logged.warn.filter((m) => m.includes('[cc-cleared-sibling]'))).toHaveLength(1);
    });

    /**
     * Run 1: the update clears Description, its Tags write lands late, and the
     * extra add is throttled (interrupted). Run 2 (the #8098 re-send) then
     * reads Description back (`landsLate`) or still lacks it.
     */
    async function interruptedThenRerun(landsLate: boolean) {
      vi.useFakeTimers({ toFake: ['Date'] });
      const base = mockCloudControlSend.getMockImplementation()!;
      let accepted = 0;
      mockCloudControlSend.mockImplementation((cmd: unknown) => {
        if (commandName(cmd) === 'UpdateResourceCommand') {
          const ops = JSON.parse(
            (cmd as { input: { PatchDocument: string } }).input.PatchDocument
          ) as JsonPatchOp[];
          if (ops.some((op) => op.op === 'add' && op.path === '/Description')) {
            // Throttled to cdkd; when it lands late, AWS applies it anyway,
            // and no later write clears it.
            if (landsLate) {
              live['Description'] = DESC;
              clearsDescription = false;
            }
            return Promise.reject(
              Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
            );
          }
          const before = live['Tags'];
          const out = base(cmd) as Promise<unknown>;
          accepted += 1;
          if (accepted === 1) live['Tags'] = before;
          return out;
        }
        return base(cmd);
      });
      const provider = new CloudControlProvider();
      provider.sleep = async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
      };
      const result = await provider.update(
        'SS',
        ID,
        SS,
        { ...v1, Tags: [{ Key: 'k1', Value: 'v2' }] },
        v0,
        { observedBeforeUpdate: observedV0, unsettledProperties: new Set(['Tags']) }
      );
      // The #8098 re-run happened: the update itself was accepted twice.
      expect(accepted).toBe(2);
      return result;
    }

    it('a key an interrupted send left lost, which the re-run reads back, is no longer lost (C13)', async () => {
      const result = await interruptedThenRerun(true);
      expect(live['Description']).toBe(DESC);
      expect(result.leftUnsettled ?? []).not.toContain('Description');
    });

    it('a key an interrupted send left lost, which the re-run still lacks, stays unsettled (C11)', async () => {
      const result = await interruptedThenRerun(false);
      expect(live['Description']).toBeUndefined();
      expect(result.leftUnsettled).toContain('Description');
    });
  });

  it('composes with #8181: its in-send re-send first, then ours once; three sends at most', async () => {
    // A required key the read model omits, refused on the first send.
    refusedKey = 'Tags';
    delete live['Tags'];
    const result = await new CloudControlProvider().update('SS', ID, SS, v1, v0, {
      observedBeforeUpdate: observedV0,
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(3);
    // 1: the update, refused for Tags. 2: #8181's re-send with add /Tags.
    expect(patches[0]!.some((op) => op.path === '/Tags')).toBe(false);
    expect(patches[1]).toContainEqual({ op: 'add', path: '/Tags', value: v0.Tags });
    // 3: ours, after the success, for the cleared Description only.
    // It carries #8181's learned add, so model validation passes as it did.
    expect(patches[2]).toEqual([
      { op: 'add', path: '/Description', value: DESC },
      { op: 'add', path: '/Tags', value: v0.Tags },
    ]);
    expect(result.sentTopLevelKeys).toEqual(expect.arrayContaining(['Tags', 'Description']));
  });
});
