/**
 * go-to-k/cdkd#8814: a measured read-model feature key (#8579's omitted
 * enablers, #8800's off-feature settings) never goes out as the read model
 * holds it because the model read failed or a #8181 re-send skipped it.
 *
 * Driven through `CloudControlProvider.update` over every row of both measured
 * tables, each in the #8073 live-read arms: read, throttled then read, throttled
 * throughout (refused before UpdateResource, naming the key), and a failure a
 * re-run will not clear (gone, denied, no model: sent as generated, #6294).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();
const mockWarn = vi.hoisted(() => vi.fn());
const registry = vi.hoisted(() => ({ schema: '{}' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({ Schema: registry.schema })) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_MODEL_OFF_FEATURE_SETTINGS,
  CC_READ_MODEL_OMITTED_ENABLERS,
  measuredFeatureKeysNeedingModel,
} from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import { withOffFeatureSettingsGuard } from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import { absentDeclaredKeyResender } from '../../../src/provisioning/cloud-control/update-absent-declared-keys.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  isRefusedBeforeSend,
  requireFeatureKeysModel,
} from '../../../src/provisioning/cloud-control/update-live-read.js';

const throttle = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });
const denied = (): Error =>
  Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
const notFound = (): Error =>
  Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });

/** A scalar no table lists: its op writes no measured key and no object. */
const OTHER = 'ZzScalar';
const TAGS_OP: JsonPatchOp = { op: 'add', path: '/Tags', value: [] };
const SETTING = { BucketName: 'b', S3KeyPrefix: 'p/', LogExports: [] };

type Row = { type: string; key: string; kind: 'enabler' | 'off-feature' };

/** Every measured key whose pass needs the model, with the bag that leaves it to that pass. */
const ROWS: Row[] = [
  ...Object.entries(CC_READ_MODEL_OMITTED_ENABLERS).map(
    ([type, e]): Row => ({ type, key: e.key, kind: 'enabler' })
  ),
  ...Object.entries(CC_READ_MODEL_OFF_FEATURE_SETTINGS).flatMap(([type, keys]) =>
    keys.map((key): Row => ({ type, key, kind: 'off-feature' }))
  ),
];

/**
 * The type's other measured keys settled (an off-feature key declared, an
 * enabler not), so only `row` can need the model.
 */
function settled(row: Row): Record<string, unknown> {
  const keys = CC_READ_MODEL_OFF_FEATURE_SETTINGS[row.type] ?? [];
  return Object.fromEntries(keys.filter((k) => k !== row.key).map((k) => [k, SETTING]));
}

/** The template: the row's enabler declared, or its off-feature key not. */
function desiredFor(row: Row, scalar: string): Record<string, unknown> {
  const base = { ...settled(row), [OTHER]: scalar };
  return row.kind === 'enabler' ? { ...base, [row.key]: 'declared' } : base;
}

/** The model AWS holds when the pass has work: an enabler omitted, a setting kept. */
function liveFor(row: Row): Record<string, unknown> {
  return row.kind === 'enabler' ? { [OTHER]: 'a' } : { [OTHER]: 'a', [row.key]: SETTING };
}

/** The op the pass adds from a successful read. */
function correction(row: Row): JsonPatchOp {
  return row.kind === 'enabler'
    ? { op: 'add', path: `/${row.key}`, value: 'declared' }
    : { op: 'remove', path: `/${row.key}` };
}

type Arm = 'read' | 'throttled-then-read' | 'throttled' | 'gone' | 'denied' | 'no-model';

describe('a measured feature key never goes out as the read model holds it (go-to-k/cdkd#8814)', () => {
  let sends: JsonPatchOp[][];
  let getCalls: number;

  beforeEach(() => {
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
  });
  afterEach(() => {
    delete ccModelReadRetryDelays.sleep;
  });

  /**
   * `before`: the GetResource answers until the first UpdateResource, `after` from then on.
   * `refuse`: the first UpdateResource's error (the later ones stop the update).
   */
  function wire(
    before: Array<() => Promise<unknown>>,
    after: Array<() => Promise<unknown>> = before,
    refuse?: Error
  ): void {
    clearReadOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    mockCcSend.mockReset();
    mockWarn.mockReset();
    sends = [];
    getCalls = 0;
    let afterCalls = 0;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        getCalls++;
        if (sends.length === 0) return before[Math.min(getCalls - 1, before.length - 1)]!();
        return after[Math.min(afterCalls++, after.length - 1)]!();
      }
      if (command instanceof UpdateResourceCommand) {
        sends.push(JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[]);
        if (sends.length === 1 && refuse) return Promise.reject(refuse);
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  }

  const ok =
    (model: Record<string, unknown>): (() => Promise<unknown>) =>
    () =>
      Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });

  function armReads(arm: Arm, live: Record<string, unknown>): Array<() => Promise<unknown>> {
    switch (arm) {
      case 'read':
        return [ok(live)];
      case 'throttled-then-read':
        return [() => Promise.reject(throttle()), () => Promise.reject(throttle()), ok(live)];
      case 'throttled':
        return [() => Promise.reject(throttle())];
      case 'gone':
        return [() => Promise.reject(notFound())];
      case 'denied':
        return [() => Promise.reject(denied())];
      case 'no-model':
        return [() => Promise.resolve({ ResourceDescription: {} })];
    }
  }

  async function update(
    row: Row,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    readBack = false
  ): Promise<unknown> {
    return new CloudControlProvider()
      .update(
        'R',
        'id-1',
        row.type,
        desired,
        previous,
        readBack ? { desiredFromAwsReadback: true } : undefined
      )
      .then(
        () => undefined,
        (error: unknown) => error
      );
  }

  it("drives #8181's re-send then a #8145 retry through update(): the retry keeps the removal #8181's read found", async () => {
    const row = ROWS.find((r) => r.kind === 'off-feature')!;
    const missing = Object.assign(
      new Error('Model validation failed (#: required key [NodeType] not found)'),
      { name: 'ValidationException' }
    );
    const refusesEmpty = Object.assign(new Error('Invalid request: ZzEmpty cannot be removed'), {
      name: 'ValidationException',
    });
    clearReadOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    clearRemovableMembersCache();
    // ZzEmpty: an optional list, so its empty read-back is removed up front (#8078).
    registry.schema = JSON.stringify({
      properties: { ZzEmpty: { type: 'array' }, [OTHER]: { type: 'string' } },
    });
    mockCcSend.mockReset();
    sends = [];
    // Logging off (no setting) on the update's read; turned on before #8181's read.
    const before = { [OTHER]: 'a', ZzEmpty: [], [row.key]: { LogExports: [] } };
    const after = { [OTHER]: 'a', ZzEmpty: [], [row.key]: SETTING };
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        const model = sends.length === 0 ? before : after;
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sends.push(JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[]);
        if (sends.length === 1) return Promise.reject(missing);
        if (sends.length === 2) return Promise.reject(refusesEmpty);
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
    await update(row, { NodeType: 'dc2.large', [OTHER]: 'b' }, { NodeType: 'dc2.large', [OTHER]: 'a' });
    registry.schema = '{}';
    clearRemovableMembersCache();
    expect(sends).toHaveLength(3);
    // #8181's re-send: the declared key plus the removal its fresh read found.
    expect(sends[1]).toEqual(
      expect.arrayContaining([{ op: 'add', path: '/NodeType', value: 'dc2.large' }, correction(row)])
    );
    // #8145 drops the refused up-front removal and rebuilds from the update's first read,
    // which held no setting: only the read shared with #8181 keeps the removal.
    expect(sends[2]).not.toContainEqual({ op: 'remove', path: '/ZzEmpty' });
    expect(sends[2]).toEqual(
      expect.arrayContaining([{ op: 'add', path: '/NodeType', value: 'dc2.large' }, correction(row)])
    );
  });

  it('covers both measured tables (literal floor: a measured row only joins)', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(3);
    expect(ROWS).toContainEqual({
      type: 'AWS::Redshift::Cluster',
      key: 'LoggingProperties',
      kind: 'off-feature',
    });
    for (const row of ROWS) {
      const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${OTHER}`, value: 'b' }];
      expect(measuredFeatureKeysNeedingModel(row.type, patch, desiredFor(row, 'b'))).toContain(
        row.key
      );
      // Nothing to send needs no model.
      expect(measuredFeatureKeysNeedingModel(row.type, [], desiredFor(row, 'b'))).toEqual([]);
    }
    expect(measuredFeatureKeysNeedingModel('AWS::S3::Bucket', [TAGS_OP], {})).toEqual([]);
    // An empty Region turns the copy off, so no grant goes out and no read is needed for it.
    const off = { DestinationRegion: '', SnapshotCopyGrantName: 'g', LoggingProperties: {} };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/DestinationRegion', value: '' }];
    expect(measuredFeatureKeysNeedingModel('AWS::Redshift::Cluster', patch, off)).toEqual([]);
  });

  it('sends the correction from a read that succeeds, throttled or not', async () => {
    let arms = 0;
    for (const row of ROWS) {
      for (const arm of ['read', 'throttled-then-read'] as const) {
        wire(armReads(arm, liveFor(row)));
        await update(row, desiredFor(row, 'b'), desiredFor(row, 'a'));
        expect(sends[0], `${row.type} ${row.key} ${arm}`).toContainEqual(correction(row));
        arms++;
      }
    }
    expect(arms).toBe(ROWS.length * 2);
  });

  it('refuses before UpdateResource, naming the key, when the read is still throttled', async () => {
    let arms = 0;
    for (const row of ROWS) {
      wire(armReads('throttled', liveFor(row)));
      const error = await update(row, desiredFor(row, 'b'), desiredFor(row, 'a'));
      expect(sends, `${row.type} ${row.key}`).toEqual([]);
      expect(error, `${row.type} ${row.key}`).toBeInstanceOf(ProvisioningError);
      expect((error as Error).message).toContain('could not read the current');
      expect((error as Error).message).toContain(
        row.kind === 'off-feature'
          ? `remove ${row.key}, which the template does not declare, so nothing`
          : `send ${row.key} as declared, not as the read model holds it, so nothing`
      );
      expect((error as Error).message).toContain('nothing was sent to Cloud Control');
      // The read was retried before it counted, and only once for the whole update.
      expect(getCalls).toBe(5);
      arms++;
    }
    expect(arms).toBe(ROWS.length);
  });

  it('still sends as generated when the read fails other than by throttling (#6294)', async () => {
    for (const row of ROWS) {
      for (const arm of ['gone', 'denied', 'no-model'] as const) {
        wire(armReads(arm, liveFor(row)));
        await update(row, desiredFor(row, 'b'), desiredFor(row, 'a'));
        expect(sends[0], `${row.type} ${row.key} ${arm}`).toEqual([
          expect.objectContaining({ path: `/${OTHER}`, value: 'b' }),
        ]);
        expect(getCalls, `${row.type} ${row.key} ${arm}`).toBe(1);
        // ...and says so, naming the key, once per update.
        const warned = mockWarn.mock.calls.map((c) => String(c[0]));
        expect(warned.filter((m) => m.includes(`R: ${row.key} sent`)), `${row.key} ${arm}`).toHaveLength(1);
        expect(warned.join('\n')).toContain(
          row.kind === 'off-feature' ? 'sent without its removal' : 'may stay off'
        );
      }
    }
  });

  it('refuses to turn a feature on without a setting it can take only then, whatever failed the read (#9007)', async () => {
    let arms = 0;
    for (const [type, { key, with: settings, fixedOnceOn }] of Object.entries(CC_READ_MODEL_OMITTED_ENABLERS)) {
      if (fixedOnceOn === undefined) continue;
      const row = ROWS.find((r) => r.type === type && r.key === key)!;
      const off = Object.fromEntries(settings.map((k) => [k, 'declared']));
      for (const arm of ['throttled', 'gone', 'denied', 'no-model'] as const) {
        wire(armReads(arm, {}));
        const error = await update(row, { ...off, [key]: 'on' }, off);
        expect(sends, `${type} ${arm}`).toEqual([]);
        for (const k of fixedOnceOn.keys) expect((error as Error).message).toContain(`send ${k} as declared`);
        arms++;
      }
    }
    expect(arms).toBeGreaterThanOrEqual(4);
  });

  it('names a key the update goes out without, from the record the engine passes, once (#9007)', async () => {
    wire([() => Promise.resolve({ ResourceDescription: { Properties: '{"Name":"c","Type":"FEDERATED"}' } })]);
    const bag = { Name: 'c', Type: 'FEDERATED', ConnectionType: 'secret-value' };
    await new CloudControlProvider()
      .update('R', 'id-1', 'AWS::Athena::DataCatalog', { ...bag, Description: 'b' }, { ...bag, Description: 'a' }, {
        readModelOmittedKeys: ['ConnectionType'],
      })
      .catch(() => undefined);
    expect(sends).toHaveLength(1);
    const warned = mockWarn.mock.calls.map((c) => String(c[0]));
    expect(warned.filter((line) => line.includes('without the declared ConnectionType'))).toHaveLength(1);
    expect(warned.join('\n')).not.toContain('secret-value');
  });

  it('never refuses a throttled read the key does not need: written, the other declaration, a drift --revert bag', async () => {
    for (const row of ROWS) {
      // The key is written by the patch: the pass leaves it to the op.
      const s = settled(row);
      const writes =
        row.kind === 'enabler'
          ? {
              desired: { ...s, [row.key]: 'new', [OTHER]: 'a' },
              previous: { ...s, [row.key]: 'old', [OTHER]: 'a' },
            }
          : { desired: { ...s, [OTHER]: 'a' }, previous: { ...s, [OTHER]: 'a', [row.key]: SETTING } };
      // An enabler left undeclared, an off-feature key declared: neither pass runs.
      const other =
        row.kind === 'enabler'
          ? { desired: { ...s, [OTHER]: 'b' }, previous: { ...s, [OTHER]: 'a' } }
          : {
              desired: { ...s, [OTHER]: 'b', [row.key]: SETTING },
              previous: { ...s, [OTHER]: 'a', [row.key]: SETTING },
            };
      for (const [name, bag, readBack] of [
        ['written', writes, false],
        ['other declaration', other, false],
        ['drift --revert', { desired: desiredFor(row, 'b'), previous: desiredFor(row, 'a') }, true],
      ] as const) {
        wire(armReads('throttled', liveFor(row)));
        const error = await update(row, bag.desired, bag.previous, readBack);
        expect(sends.length, `${row.type} ${row.key} ${name}`).toBe(1);
        expect(String((error as Error).message)).not.toContain('as the template has');
      }
    }
  });

  it("recomputes the off-feature removal on #8181's re-send from that re-send's fresh read", async () => {
    for (const row of ROWS.filter((r) => r.kind === 'off-feature')) {
      const desired = { NodeType: 'dc2.large', [OTHER]: 'b' };
      const previous = { NodeType: 'dc2.large', [OTHER]: 'a' };
      // The first read holds no setting; logging was turned on before the re-send's read.
      const missing = Object.assign(
        new Error('Model validation failed (#: required key [NodeType] not found)'),
        { name: 'ValidationException' }
      );
      wire(
        [ok({ [OTHER]: 'a', [row.key]: { LogExports: [] } })],
        [ok({ [OTHER]: 'a', [row.key]: SETTING })],
        missing
      );
      await update(row, desired, previous);
      expect(sends[0], row.type).not.toContainEqual(correction(row));
      expect(sends[1], row.type).toContainEqual({ op: 'add', path: '/NodeType', value: 'dc2.large' });
      expect(sends[1], row.type).toContainEqual(correction(row));
    }
  });

  it("leaves #8181's re-send of a drift --revert bag as its read-back decides (no type passed)", async () => {
    for (const row of ROWS.filter((r) => r.kind === 'off-feature')) {
      const missing = Object.assign(
        new Error('Model validation failed (#: required key [NodeType] not found)'),
        { name: 'ValidationException' }
      );
      wire(
        [ok({ [OTHER]: 'a', [row.key]: { LogExports: [] } })],
        [ok({ [OTHER]: 'a', [row.key]: SETTING })],
        missing
      );
      await update(
        row,
        { NodeType: 'dc2.large', [OTHER]: 'b' },
        { NodeType: 'dc2.large', [OTHER]: 'a' },
        true
      );
      expect(sends[1], row.type).toContainEqual({ op: 'add', path: '/NodeType', value: 'dc2.large' });
      expect(sends[1], row.type).not.toContainEqual(correction(row));
    }
  });
});

describe('the #8181 re-send and the #8098 re-send keep the measured keys (go-to-k/cdkd#8814 review)', () => {
  const missing = (): Error =>
    Object.assign(new Error('Model validation failed (#: required key [NodeType] not found)'), {
      name: 'ValidationException',
    });

  // The guard (outer) and the #8181 resender (inner) over ONE read function, as update.ts wires them.
  function wired(row: Row, models: Array<Record<string, unknown>>) {
    const desired = { NodeType: 'dc2.large', [OTHER]: 'b' };
    const sends: JsonPatchOp[][] = [];
    let reads = 0;
    const read = (): Promise<Record<string, unknown> | undefined> =>
      Promise.resolve(models[Math.min(reads++, models.length - 1)]);
    const inner = absentDeclaredKeyResender({
      desired,
      previous: { NodeType: 'dc2.large', [OTHER]: 'a' },
      writeOnly: new Set(),
      schema: () => Promise.resolve({ createOnly: [], readOnly: [] }),
      readLiveModel: read,
      onResend: () => undefined,
      resourceType: row.type,
      send: (ops) => {
        sends.push([...ops]);
        return sends.length === 1 ? Promise.reject(missing()) : Promise.resolve('ok');
      },
    });
    const outer = withOffFeatureSettingsGuard(
      { resourceType: row.type, desired, send: inner, readLiveModel: read },
      true
    );
    return { outer, sends };
  }
  const patch: JsonPatchOp[] = [{ op: 'replace', path: `/${OTHER}`, value: 'b' }];
  const NODE = { op: 'add', path: '/NodeType', value: 'dc2.large' };

  it('the latest read, the guard\'s or #8181\'s, decides every later send, in both directions', async () => {
    for (const row of ROWS.filter((r) => r.kind === 'off-feature')) {
      const held = { [OTHER]: 'a', [row.key]: SETTING };
      const absent = { [OTHER]: 'a' };
      const never = { [OTHER]: 'a', [row.key]: { LogExports: [] } };
      // Logging turned on before #8181's read; a later retry (#8145) rebuilds its patch.
      let w = wired(row, [never, held]);
      await w.outer.readLiveModel();
      await w.outer.send(patch);
      await w.outer.send(patch);
      expect(w.sends[1], `${row.type} re-send`).toEqual(expect.arrayContaining([NODE, correction(row)]));
      expect(w.sends[2], `${row.type} later`).toContainEqual(correction(row));
      // #8181 read no key, a later re-read holds a setting: the later send removes it.
      w = wired(row, [never, absent, held]);
      await w.outer.readLiveModel();
      await w.outer.send(patch);
      expect(w.sends[1], `${row.type} re-send`).not.toContainEqual(correction(row));
      await w.outer.readLiveModel();
      await w.outer.send(patch);
      expect(w.sends[2], `${row.type} after re-read`).toContainEqual(correction(row));
      // #8181 read a setting, a later re-read no longer holds the key: the later send drops it.
      w = wired(row, [never, held, absent]);
      await w.outer.readLiveModel();
      await w.outer.send(patch);
      expect(w.sends[1], `${row.type} re-send`).toContainEqual(correction(row));
      await w.outer.readLiveModel();
      await w.outer.send([...patch, correction(row)]);
      expect(w.sends[2], `${row.type} after re-read`).not.toContainEqual(correction(row));
    }
  });

  async function refusal(): Promise<unknown> {
    const row = ROWS.find((r) => r.kind === 'off-feature')!;
    const throttled = Object.assign(new Error('still throttled'), { name: 'ProvisioningError' });
    return requireFeatureKeysModel(
      { logicalId: 'R', resourceType: row.type },
      [{ op: 'replace', path: `/${OTHER}`, value: 'b' }],
      { [OTHER]: 'b' },
      undefined,
      { readRequired: () => Promise.reject(throttled) },
      { warn: () => undefined }
    ).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  it("marks only requireFeatureKeysModel's own refusal as made before any send", async () => {
    const error = await refusal();
    expect(error).toBeInstanceOf(Error);
    expect(isRefusedBeforeSend(error)).toBe(true);
    expect(isRefusedBeforeSend(new Error('x'))).toBe(false);
    expect(isRefusedBeforeSend(undefined)).toBe(false);
  });

  it('a #8098 re-send refused before it sent is a re-send not made, never a failed update', async () => {
    const marked = await refusal();
    let clock = 0;
    const debug = vi.fn();
    const resend = vi.fn(() => Promise.reject(marked));
    const input = {
      logicalId: 'Rs',
      resourceType: 'AWS::Redshift::Cluster',
      physicalId: 'c',
      desired: { Schedule: 's1' },
      context: { unsettledProperties: new Set(['Schedule']) },
      first: { physicalId: 'c', wasReplaced: false },
      // AWS never shows the sent value, so the loop keeps re-sending.
      read: async () => ({ Schedule: 's0' }),
      resend,
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug,
      warn: vi.fn(),
    } as Parameters<typeof confirmLateApplyRevert>[0];
    const result = await confirmLateApplyRevert(input);
    expect(resend).toHaveBeenCalled();
    // The deploy keeps it unsettled for the next deploy, counting no re-send as made.
    expect(result.leftUnsettled).toEqual(['Schedule']);
    expect(input.warn).toHaveBeenCalledWith(expect.stringContaining('(0 re-send(s)'));
    // The cause of every unmade re-send is in the diagnostic.
    expect(input.warn).toHaveBeenCalledWith(
      expect.stringContaining('more not made, as the model each needs could not be read')
    );
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('the re-send was not made'));
    // Any other re-send failure still fails the update.
    clock = 0;
    const other = new Error('boom');
    await expect(
      confirmLateApplyRevert({ ...input, resend: () => Promise.reject(other) })
    ).rejects.toBe(other);
  });
  it('warns once per key per update() call, a #8098 re-run included', async () => {
    const row = ROWS.find((r) => r.kind === 'off-feature')!;
    const log = { warn: vi.fn() };
    for (let i = 0; i < 2; i++) {
      await requireFeatureKeysModel(
        { logicalId: 'R', resourceType: row.type },
        [{ op: 'replace', path: `/${OTHER}`, value: 'b' }],
        { [OTHER]: 'b' },
        undefined,
        { readRequired: () => Promise.resolve(undefined) },
        log
      );
    }
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(`R: ${row.key} sent without its removal`));
  });

  it('a refused re-send never restarts the wait: refused, then made, it settles within the deploy bound', async () => {
    const marked = await refusal();
    let clock = 0;
    let made = false;
    const resend = vi.fn(async () => {
      if (resend.mock.calls.length === 1) throw marked;
      made = true;
      return { physicalId: 'c', wasReplaced: false };
    });
    const result = await confirmLateApplyRevert({
      logicalId: 'Rs',
      resourceType: 'AWS::Redshift::Cluster',
      physicalId: 'c',
      desired: { Schedule: 's1' },
      context: { unsettledProperties: new Set(['Schedule']) },
      first: { physicalId: 'c', wasReplaced: false },
      // AWS holds the sent value once a re-send is made.
      read: async () => ({ Schedule: made ? 's1' : 's0' }),
      resend,
      sleep: async () => undefined,
      pause: async (ms: number) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
    } as Parameters<typeof confirmLateApplyRevert>[0]);
    expect(resend).toHaveBeenCalledTimes(2);
    expect(result.leftUnsettled ?? []).not.toContain('Schedule');
    expect(clock).toBeLessThanOrEqual(180_000);
  });
});
