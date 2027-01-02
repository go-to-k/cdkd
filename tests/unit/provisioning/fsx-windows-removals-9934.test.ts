import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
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
  it('leaves non-FSx SDK context and Cloud Control reads alone', () => {
    const fs = record({}, properties('WindowsConfiguration', { AuditLogConfiguration: enabled }));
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

  {
    const key = 'WindowsConfiguration';
    const observed = { AuditLogConfiguration: enabled };
    const attempted = properties(key, {
      AuditLogConfiguration: { ...enabled, FileAccessAuditLogLevel: 'FAILURE_ONLY' },
    });
    it.each(['completed', 'failed'])(
      'restores ' + key + ' from the observation before a %s update',
      async (mode) => {
        const snapshot = {
              AuditLogConfiguration: {
                ...enabled,
                AuditLogDestination: `${enabled.AuditLogDestination}:log-stream:audit_${physicalId}`,
              },
            };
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
            [key]: observed,
          },
        ]);
        for (const reading of [
          undefined,
          properties(key, {}),
          properties(
            key,
            { AuditLogConfiguration: { ...enabled, AuditLogDestination: '***' } }
          ),
        ]) {
          await revert(record(properties(key, {}), reading), attempted);
          expect(updates()).toEqual([]);
        }
      }
    );
  }
});
