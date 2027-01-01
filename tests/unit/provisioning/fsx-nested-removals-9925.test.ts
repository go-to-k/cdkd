import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
  VARIANT_MUTABLE_SUBPROPS,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { recordObservedContext } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import { previousAsSent } from '../../../src/deployment/resent-updates.js';
import {
  replayRollback,
  replayFailedOperations,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { deployOnce } from '../deployment/_held-reference-harness.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '1'.repeat(12) }) },
    credentialConfig: {},
    config: { region: async () => 'us-east-1' },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cloudformation')>()),
  CloudFormationClient: vi.fn(function () {
    return { send: vi.fn().mockRejectedValue(new Error('no schema lookup')) };
  }),
}));

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-fsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(function () {
    return { send };
  }),
}));

const physicalId = 'fs-0123456789abcdef0';
const resourceType = 'AWS::FSx::FileSystem';
const provider = () => new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 1000 });
function record(
  properties: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): ResourceState {
  return {
    physicalId,
    resourceType,
    provisionedBy: 'sdk',
    properties,
    observedProperties,
    attributes: {},
    dependencies: [],
  };
}
const updates = () =>
  send.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd instanceof UpdateFileSystemCommand)
    .map((cmd) => cmd.input);
beforeEach(() => {
  send.mockReset().mockImplementation(async (command) => {
    if (command instanceof UpdateFileSystemCommand) return {};
    if (command instanceof DescribeFileSystemsCommand)
      return {
        FileSystems: [
          { FileSystemId: physicalId, Lifecycle: 'AVAILABLE', AdministrativeActions: [] },
        ],
      };
    throw new Error(command.constructor.name);
  });
});

const routeKeys = Object.keys(VARIANT_MUTABLE_SUBPROPS).filter((key) =>
  VARIANT_MUTABLE_SUBPROPS[key]!.has('RouteTableIds')
);
const a = 'rtb-aaaa';
const b = 'rtb-bbbb';
const enabled = {
  FileAccessAuditLogLevel: 'SUCCESS_ONLY',
  FileShareAccessAuditLogLevel: 'FAILURE_ONLY',
  AuditLogDestination: 'arn:log:prior',
};
const disabled = { FileAccessAuditLogLevel: 'DISABLED', FileShareAccessAuditLogLevel: 'DISABLED' };
const properties = (key: string, fields: Record<string, unknown>) => ({
  FileSystemType: key.replace('Configuration', '').toUpperCase(),
  [key]: { DeploymentType: 'MULTI_AZ_1', ...fields },
});

describe('FSx nested settings after omission', () => {
  it('covers both file system variants with route lists', () => {
    expect(routeKeys.sort()).toEqual(['OntapConfiguration', 'OpenZFSConfiguration']);
  });
  for (const key of routeKeys) {
    const props = (ids?: string[]) => properties(key, ids ? { RouteTableIds: ids } : {});
    it.each([[], [a], [b], [a, b]].map((ids) => ({ ids })))(
      'uses a retained $ids baseline for every explicit ' + key + ' list',
      async ({ ids }) => {
        const previous = record(props(), props(ids));
        const ctx = recordObservedContext(new Set(), previous);
        for (const next of [undefined, [], [a], [b], [b, a]]) {
          send.mockClear();
          await provider().update(
            'Fs',
            physicalId,
            resourceType,
            props(next),
            previous.properties!,
            ctx
          );
          const add = next?.filter((id) => !ids.includes(id)) ?? [];
          const remove = next ? ids.filter((id) => !next.includes(id)) : [];
          const delta = {
            ...(add.length && { AddRouteTableIds: add }),
            ...(remove.length && { RemoveRouteTableIds: remove }),
          };
          expect(updates()).toEqual(
            Object.keys(delta).length ? [{ FileSystemId: physicalId, [key]: delta }] : []
          );
          if (updates().length === 0) expect(send).not.toHaveBeenCalled();
          else expect(send.mock.calls.map(([cmd]) => cmd.constructor)).toEqual([
            UpdateFileSystemCommand, DescribeFileSystemsCommand,
          ]);
        }
      }
    );

    it.each([
      { live: [a], desired: [b], add: [b], remove: [a] },
      { live: [b], desired: [b], add: [], remove: [] },
      { live: [a], desired: [], add: [], remove: [a] },
      { live: [b], desired: [], add: [], remove: [b] },
      { live: [a, b], desired: [a], add: [], remove: [b] },
      { live: [b], desired: [a], add: [a], remove: [b] },
      { live: [a], desired: undefined, add: [], remove: [] },
    ])('reconciles retained ' + key + ' routes after an uncertain write ($live to $desired)', async ({
      live, desired, add, remove,
    }) => {
      const prior = record(props(), props([a]));
      const failed = {
        logicalId: 'Fs',
        resourceType,
        physicalId,
        changeType: 'UPDATE',
        provisionedBy: 'sdk',
        previousState: prior,
        acceptedWrite: true,
        attemptedProperties: props([b]),
      };
      const unrelated = 'rtb-cccc';
      send.mockImplementation(async (cmd) => {
        if (cmd instanceof UpdateFileSystemCommand) return {};
        if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
        expect(cmd.input.FileSystemIds).toEqual([physicalId]);
        const ids = updates().length ? desired! : live;
        return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE',
          ...props([...ids, unrelated]) }] };
      });
      const run = await deployOnce({
        resources: { Fs: prior },
        template: { Resources: { Fs: { Type: resourceType, Properties: props(desired) } } },
        journalSegments: [{ operations: [], failedOperations: [failed] }],
        provider: provider(),
      });
      expect(run.thrown).toBeUndefined();
      const delta = {
        ...(add.length && { AddRouteTableIds: add }),
        ...(remove.length && { RemoveRouteTableIds: remove }),
      };
      expect(updates()).toEqual(
        add.length || remove.length ? [{ FileSystemId: physicalId, [key]: delta }] : []
      );
    });

    it.each([[a], []].map((desired) => ({ desired })))(
      'waits for an earlier ' + key + ' action before reconciling $desired',
      async ({ desired }) => {
        const ctx = recordObservedContext(new Set(), record(props(), props([a])), new Set([key]));
        for (const status of ['PENDING', 'IN_PROGRESS', 'COMPLETED']) {
          send.mockResolvedValueOnce({
            FileSystems: [{
              FileSystemId: physicalId,
              Lifecycle: 'AVAILABLE',
              ...props(status === 'COMPLETED' ? [b] : [a]),
              AdministrativeActions: [
                { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: 'FAILED' },
                { AdministrativeActionType: 'FILE_SYSTEM_UPDATE', Status: status },
              ],
            }],
          });
        }
        await provider().update('Fs', physicalId, resourceType, props(desired), props([b]), ctx);
        expect(updates()).toEqual([{
          FileSystemId: physicalId,
          [key]: { RemoveRouteTableIds: [b], ...(desired.length && { AddRouteTableIds: desired }) },
        }]);
        expect(send.mock.calls.slice(0, 3).map(([cmd]) => cmd.constructor)).toEqual(
          Array(3).fill(DescribeFileSystemsCommand)
        );
      }
    );

    it.each([
      { before: [a], live: [b], saved: [b] },
      { before: [a], live: [b, 'rtb-cccc'], saved: [b] },
      { before: [a], live: [], saved: [] },
      { before: [a], live: [a], saved: [a] },
      { before: [a], live: undefined, saved: [] },
      { before: undefined, live: [b], saved: [b] },
    ])(
      'settles a pending ' + key + ' write before saving an omission for the next clear ($before to $live)', async ({before, live, saved}) => {
      const prior = record(props(), props(before));
      let reads = 0;
      send.mockImplementation(async (cmd) => {
        if (cmd instanceof UpdateFileSystemCommand) return {};
        if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
        const pending = ++reads <= 2;
        return { FileSystems: [{
          FileSystemId: physicalId,
          Lifecycle: 'AVAILABLE',
          ...props(pending ? before : updates().length ? [] : live),
          AdministrativeActions: [{
            AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
            Status: pending ? 'PENDING' : 'COMPLETED',
          }],
        }] };
      });
      const retry = await deployOnce({
        resources: { Fs: prior },
        template: { Resources: { Fs: { Type: resourceType, Properties: props() } } },
        journalSegments: [{ operations: [], failedOperations: [{
          logicalId: 'Fs', resourceType, physicalId, changeType: 'UPDATE', provisionedBy: 'sdk',
          previousState: prior, acceptedWrite: true, attemptedProperties: props(live === undefined ? [] : [b]),
        }] }],
        provider: provider(),
      });
      expect(retry.thrown).toBeUndefined();
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(updates()).toEqual([]);
      const observed = retry.after.resources.Fs?.observedProperties?.[key];
      expect(observed).toMatchObject({ RouteTableIds: saved });
      if (live === undefined) {
        await provider().update('Fs', physicalId, resourceType, props(), props([b]), {
          replayingState: true, restoredObservedProperties: retry.after.resources.Fs!.observedProperties,
        });
        expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [b] } }]);
        send.mockClear();
      }
      const clear = await deployOnce({
        resources: retry.after.resources,
        template: { Resources: { Fs: { Type: resourceType, Properties: props([]) } } },
        provider: provider(),
      });
      expect(clear.thrown).toBeUndefined();
      expect(updates()).toEqual(saved.length ? [{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: saved } }] : []);
    });

    it.each(['declared', 'omitted', 'retry', 'no baseline', 'journal', 'refresh', 'journal change', 'never read', 'readded', 'first read', 'interrupted', 'never applied'])(
      'preserves an outside ' + key + ' route across a sibling edit ($0) and clear', async (mode) => {
        const retry = mode === 'retry' || mode === 'no baseline';
        const interrupted = mode === 'interrupted' || mode === 'never applied';
        const moved = mode === 'journal change' || mode === 'never read' || mode === 'readded' || interrupted;
        const journal = mode === 'journal' || mode === 'refresh' || moved;
        const managed = mode === 'interrupted' ? a : retry || moved ? b : a;
        const outside = mode === 'readded' ? a : 'rtb-cccc';
        const time = { WeeklyMaintenanceStartTime: '2:06:00' };
        const prior = journal
          ? record(properties(key, mode === 'refresh' ? time : { WeeklyMaintenanceStartTime: '1:05:00' }))
          : record(props(mode === 'declared' ? [a] : undefined), mode === 'no baseline' || mode === 'first read' ? undefined : props([a]));
        const op = {
          logicalId: 'Fs', resourceType, physicalId, changeType: 'UPDATE', provisionedBy: 'sdk',
        };
        const initial = record(props(), mode === 'never read' ? undefined : props([a]));
        const segments = journal ? [
          ...(moved ? [{ timestamp: 1, operations: [{
            ...op, previousState: initial, properties: props([b]),
          }] }] : []),
          ...(interrupted ? [{ timestamp: 2, operations: [], failedOperations: [{
            ...op, previousState: record(props([b])), attemptedProperties: props([a]), acceptedWrite: true,
          }] }] : []),
          { timestamp: 3, failedOperations: [{
            ...op, previousState: prior, attemptedProperties: props([outside]), acceptedWrite: false,
          }], operations: [{
            ...op, previousState: moved ? record(props([b])) : initial,
            properties: prior.properties,
          }] },
        ] : [];
        const sends = mode === 'refresh' ? 0 : 1;
        send.mockImplementation(async (cmd) => {
          if (cmd instanceof UpdateFileSystemCommand) return {};
          if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
          const extras = mode === 'first read' ? [] : [outside];
          const routes = updates().length > sends ? extras : [managed, ...extras];
          return { FileSystems: [{
            FileSystemId: physicalId, Lifecycle: 'AVAILABLE',
            ...properties(key, { RouteTableIds: routes, ...time }),
          }] };
        });
        const edit = await deployOnce({
          resources: { Fs: prior },
          template: { Resources: { Fs: { Type: resourceType, Properties: properties(key, time) } } },
          journalSegments: retry ? [{ operations: [], failedOperations: [{
            ...op, previousState: prior, acceptedWrite: true, attemptedProperties: props([b]),
          }] }] : segments,
          provider: provider(),
        });
        expect(edit.thrown).toBeUndefined();
        expect(updates()).toEqual(sends ? [{ FileSystemId: physicalId, [key]: time }] : []);
        expect(edit.after.resources.Fs?.observedProperties?.[key]).toMatchObject({ ...time, RouteTableIds: [managed] });
        const clear = await deployOnce({
          resources: edit.after.resources,
          template: { Resources: { Fs: { Type: resourceType, Properties: properties(key, { ...time, RouteTableIds: [] }) } } },
          provider: provider(),
        });
        expect(clear.thrown).toBeUndefined();
        expect(updates().slice(sends)).toEqual([{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [managed] } }]);
        expect(clear.after.resources.Fs?.observedProperties?.[key]).toMatchObject({ ...time, RouteTableIds: [] });
      }
    );

    it.each([[], [b]].map((desired) => ({ desired })))(
      'applies an explicit $desired directly after a successful ' + key + ' omission with a missed capture',
      async ({ desired }) => {
        const prior = record(props([a]), props([a]));
        const interrupted: ResourceState = { ...record(props()), observedCaptureMissed: true };
        const edit = await deployOnce({
          resources: { Fs: interrupted },
          template: { Resources: { Fs: { Type: resourceType, Properties: props(desired) } } },
          journalSegments: [{ timestamp: 1, operations: [{
            logicalId: 'Fs', resourceType, physicalId, provisionedBy: 'sdk', changeType: 'UPDATE',
            previousState: prior, properties: interrupted.properties,
          }] }],
          provider: provider(),
        });
        expect(edit.thrown).toBeUndefined();
        expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: {
          RemoveRouteTableIds: [a], ...(desired.length && { AddRouteTableIds: desired }),
        } }]);
      }
    );

    it('warns and removes only the attempted ' + key + ' route without an earlier observation', async () => {
      const ctx = recordObservedContext(new Set(), record(props()), new Set([key]));
      const fsx = provider();
      const warn = vi.spyOn(fsx.logger, 'warn').mockImplementation(() => {});
      send.mockResolvedValueOnce({ FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props([b, 'rtb-cccc']) }] });
      await fsx.update('Fs', physicalId, resourceType, props([]), props([b]), ctx);
      expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [b] } }]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('previous RouteTableIds are unknown'));
    });

    it('keeps unrelated ' + key + ' associations when retrying a declared list', async () => {
      const ctx = recordObservedContext(new Set(), record(props([]), props([a])), new Set([key]));
      send.mockResolvedValueOnce({ FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props([a, b]) }] });
      await provider().update('Fs', physicalId, resourceType, props([]), props([b]), ctx);
      expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [b] } }]);
    });

    it('preserves the timeout when a prior ' + key + ' action does not settle', async () => {
      const ctx = recordObservedContext(new Set(), record(props(), props([a])), new Set([key]));
      const fsx = provider();
      const timeout = new ProvisioningError('Timed out waiting for the update', resourceType, 'Fs', physicalId);
      vi.spyOn(fsx, 'waitForUpdateActionComplete').mockRejectedValue(timeout);
      await expect(fsx.update('Fs', physicalId, resourceType, props([b]), props([]), ctx))
        .rejects.toBe(timeout);
      expect(send).not.toHaveBeenCalled();
    });

    it('stops before a ' + key + ' retry when the current list cannot be verified', async () => {
      const ctx = recordObservedContext(new Set(), record(props(), props([a])), new Set([key]));
      send.mockRejectedValueOnce(new Error('read failed'));
      await expect(provider().update('Fs', physicalId, resourceType, props([b]), props([]), ctx))
        .rejects.toThrow(/read FSx route tables/);
      expect(updates()).toEqual([]);
    });

    it('ignores stored observations when reverting drift for ' + key, async () => {
      await provider().update('Fs', physicalId, resourceType, props([b]), props(), {
        desiredFromAwsReadback: true,
        currentRecordObservedProperties: props([b]),
      });
      expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { AddRouteTableIds: [b] } }]);
    });

    it('makes no write without a usable ' + key + ' rollback reading', async () => {
      const revert = () =>
        provider().update('Fs', physicalId, resourceType, props([a]), props(), {
          replayingState: true,
        });
      send.mockRejectedValueOnce(new Error('read failed'));
      await expect(revert()).rejects.toThrow(/read FSx route tables/);
      await expect(revert()).rejects.toThrow(/read FSx route tables/);
      expect(updates()).toEqual([]);
    });

    it('prefers declared and drift readbacks over an older ' + key + ' snapshot', async () => {
      for (const desiredFromAwsReadback of [true, false]) {
        send.mockClear();
        await provider().update('Fs', physicalId, resourceType, props([]), props([a]), {
          desiredFromAwsReadback,
          currentRecordObservedProperties: props([b]),
        });
        expect(updates()).toEqual([
          { FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [a] } },
        ]);
      }
    });
  }
  it('leaves non-FSx SDK context and Cloud Control reads alone', () => {
    const fs = record({}, properties('OntapConfiguration', { RouteTableIds: [a] }));
    expect(recordObservedContext(new Set(), { ...fs, resourceType: 'AWS::S3::Bucket' })).toEqual(
      {}
    );
    expect(recordObservedContext(new Set(), { ...fs, provisionedBy: 'cc-api' })).toEqual({
      observedBeforeUpdate: fs.observedProperties,
    });
    expect(recordObservedContext(new Set(), record({}))).toEqual({ recordedFsxAudit: null });
  });

  it('does not disable auditing when the drift readback is missing', async () => {
    await provider().update(
      'Fs',
      physicalId,
      resourceType,
      properties('WindowsConfiguration', {}),
      properties('WindowsConfiguration', { AuditLogConfiguration: enabled }),
      { desiredFromAwsReadback: true }
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('never disables an imported or unrecorded audit setting just because a read shows it', async () => {
    const key = 'WindowsConfiguration';
    const live = properties(key, { AuditLogConfiguration: enabled });
    const desired = properties(key, { WeeklyMaintenanceStartTime: '1:05:00' });
    for (const ctx of [
      ...[live, undefined].map((obs) =>
        recordObservedContext(new Set(), { ...record(live, obs), awsReadRecordedKeys: [key] })
      ),
      recordObservedContext(new Set(), record(desired, live)),
      recordObservedContext(new Set(), record({}, live)),
      { unsettledProperties: new Set([key]) },
      { unsettledProperties: new Set([key]), unsettledRecordedValues: desired },
    ]) {
      send.mockClear();
      await provider().update('Fs', physicalId, resourceType, desired, live, ctx);
      expect(updates()).toEqual([
        { FileSystemId: physicalId, [key]: { WeeklyMaintenanceStartTime: '1:05:00' } },
      ]);
    }
    send.mockClear();
    await provider().update('Fs', physicalId, resourceType, desired, live, {
      unsettledProperties: new Set([key]),
      unsettledRecordedValues: live,
    });
    expect(updates()).toEqual([
      {
        FileSystemId: physicalId,
        [key]: { WeeklyMaintenanceStartTime: '1:05:00', AuditLogConfiguration: disabled },
      },
    ]);
  });

  it('uses declared levels even if a destination is masked or a failed update changed the input', async () => {
    const key = 'WindowsConfiguration';
    const declared = properties(key, {
      AuditLogConfiguration: { ...enabled, AuditLogDestination: '***' },
    });
    for (const ctx of [undefined, recordObservedContext(new Set(), record(declared))]) {
      send.mockClear();
      await provider().update('Fs', physicalId, resourceType, properties(key, {}), declared, ctx);
      expect(updates()).toEqual([
        { FileSystemId: physicalId, [key]: { AuditLogConfiguration: disabled } },
      ]);
    }
  });

  it('resends the reset through DeployEngine after an unconfirmed disable attempt', async () => {
    const key = 'WindowsConfiguration';
    const on = { ...disabled, FileAccessAuditLogLevel: 'SUCCESS_ONLY' };
    const prior = record(properties(key, { AuditLogConfiguration: on }));
    const failed = {
      logicalId: 'Fs',
      resourceType,
      physicalId,
      changeType: 'UPDATE',
      provisionedBy: 'sdk',
      previousState: prior,
      acceptedWrite: true,
      attemptedProperties: properties(key, { AuditLogConfiguration: disabled }),
    };
    const run = await deployOnce({
      resources: { Fs: prior },
      template: { Resources: { Fs: { Type: resourceType, Properties: properties(key, {}) } } },
      journalSegments: [{ operations: [], failedOperations: [failed] }],
      provider: provider(),
    });
    expect(run.thrown).toBeUndefined();
    expect(updates()).toEqual([
      { FileSystemId: physicalId, [key]: { AuditLogConfiguration: disabled } },
    ]);
  });

  it('checks every recorded declaration and ordering of ambiguous audit writes on retry', async () => {
    const key = 'WindowsConfiguration';
    const desired = properties(key, {});
    const off = properties(key, { AuditLogConfiguration: disabled });
    const on = properties(key, {
      AuditLogConfiguration: { ...disabled, FileAccessAuditLogLevel: 'SUCCESS_ONLY' },
    });
    const keys = new Set([key]);
    for (const prior of [desired, on, off]) {
      for (const attempts of [[on], [off], [on, off], [off, on]]) {
        if (attempts.every((value) => value === prior)) continue;
        const previous = previousAsSent(prior, desired, { keys, attempts }, vi.fn());
        send.mockClear();
        await provider().update(
          'Fs',
          physicalId,
          resourceType,
          desired,
          previous,
          recordObservedContext(new Set(), record(prior), keys)
        );
        expect(updates()).toEqual(
          prior === desired
            ? []
            : [{ FileSystemId: physicalId, [key]: { AuditLogConfiguration: disabled } }]
        );
      }
    }
  });

  it('requires evidence of a real audit removal before resetting', async () => {
    const key = 'WindowsConfiguration';
    for (const value of [
      null,
      '***',
      {},
      { ...enabled, FileAccessAuditLogLevel: 'not a level' },
      { FileShareAccessAuditLogLevel: 'DISABLED', FileAccessAuditLogLevel: 'DISABLED' },
    ]) {
      await provider().update(
        'Fs',
        physicalId,
        resourceType,
        properties(key, {}),
        properties(key, { AuditLogConfiguration: value })
      );
    }
    expect(send).not.toHaveBeenCalled();
  });

  for (const key of [...routeKeys, 'WindowsConfiguration']) {
    const audit = key === 'WindowsConfiguration';
    const observed = audit ? { AuditLogConfiguration: enabled } : { RouteTableIds: [a] };
    const attempted = properties(
      key,
      audit
        ? { AuditLogConfiguration: { ...enabled, FileAccessAuditLogLevel: 'FAILURE_ONLY' } }
        : { RouteTableIds: [b] }
    );
    it.each(['completed', 'failed'])(
      'restores ' + key + ' from the observation before a %s update',
      async (mode) => {
        const snapshot = audit
          ? {
              AuditLogConfiguration: {
                ...enabled,
                AuditLogDestination: `${enabled.AuditLogDestination}:log-stream:audit_${physicalId}`,
              },
            }
          : observed;
        const revert = async (previousState: ResourceState, attempted: Record<string, unknown>) => {
          send.mockClear();
          const op = {
            logicalId: 'Fs',
            changeType: 'UPDATE' as const,
            resourceType,
            physicalId,
            previousState,
            provisionedBy: 'sdk' as const,
          };
          const ctx: RollbackExecutorContext = {
            region: 'us-east-1',
            logger: getLogger(),
            providerRegistry: {
              getProviderFor: () => ({ provider: provider(), provisionedBy: 'sdk' }),
            } as unknown as RollbackExecutorContext['providerRegistry'],
            recordEvent: vi.fn(),
          };
          const resources = { Fs: mode === 'completed' ? record(attempted) : previousState };
          if (mode === 'completed')
            await replayRollback([{ ...op, properties: attempted }], resources, 'stack', ctx);
          else
            await replayFailedOperations(
              [{ ...op, attemptedProperties: attempted }],
              resources,
              'stack',
              ctx
            );
          return resources.Fs;
        };
        await revert(record(properties(key, {}), properties(key, snapshot)), attempted);
        expect(updates()).toEqual([
          {
            FileSystemId: physicalId,
            [key]: audit ? observed : { AddRouteTableIds: [a], RemoveRouteTableIds: [b] },
          },
        ]);
        for (const reading of [
          undefined,
          properties(key, {}),
          properties(
            key,
            audit
              ? { AuditLogConfiguration: { ...enabled, AuditLogDestination: '***' } }
              : { RouteTableIds: ['***'] }
          ),
        ]) {
          await revert(record(properties(key, {}), reading), attempted);
          expect(updates()).toEqual([]);
        }
        if (!audit) {
          const empty = properties(key, { RouteTableIds: [] });
          const omitted = properties(key, {});
          send.mockImplementation(async (cmd) => {
            if (cmd instanceof UpdateFileSystemCommand) return {};
            if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
            return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE',
              ...properties(key, { RouteTableIds: [a] }) }] };
          });
          const restored = await revert(record(omitted, empty), attempted);
          expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: [b] } }]);
          expect(restored.observedProperties?.[key]).toMatchObject({ RouteTableIds: [] });
          send.mockClear();
          await provider().update('Fs', physicalId, resourceType, empty, omitted,
            recordObservedContext(new Set(), restored));
          expect(updates()).toEqual([]);
          for (const reading of [undefined, properties(key, observed)]) {
            for (const ids of [undefined, [], [a], [b], [a, b]]) {
              send.mockResolvedValueOnce({
                FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', [key]: { RouteTableIds: ids } }],
              });
              await revert(record(properties(key, observed), reading), properties(key, {}));
              expect(send.mock.calls[0]![0]).toBeInstanceOf(DescribeFileSystemsCommand);
              expect(updates()).toEqual(
                ids?.includes(a)
                  ? []
                  : [{ FileSystemId: physicalId, [key]: { AddRouteTableIds: [a] } }]
              );
            }
          }
        }
      }
    );
  }
});
