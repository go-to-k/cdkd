/**
 * go-to-k/cdkd#8807: `drift --revert` of a Cloud Control-routed Redshift
 * cluster whose template removed `LoggingProperties` re-enabled audit logging:
 * the revert's read-back bag carried the setting the read model keeps after
 * logging is off, and the update handler turned logging back on (measured
 * us-east-1, a reverted maintenance window). The read model looks the same
 * whether logging is on or off, so `DescribeLoggingStatus` decides: off, the
 * revert sends the bag without it (the patch removes it, as a deploy's does,
 * #8800); on, it goes as read, which keeps logging on (the revert leaves what
 * did not drift as AWS has it).
 */
import { afterEach, describe, it, expect, vi } from 'vite-plus/test';
import { RedshiftClient } from '@aws-sdk/client-redshift';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import {
  offFeatureKeysWithoutReader,
  revertBagWithoutOffFeatureSettings,
} from '../../../src/cli/commands/drift/revert-off-feature-settings.js';
import { undeclaredOffFeatureSettingKeys } from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const RS = 'AWS::Redshift::Cluster';
const LOGGED = { BucketName: 'b', S3KeyPrefix: 'rs/', LogExports: [] };
const WINDOW = 'sun:08:00-sun:08:30';

afterEach(() => vi.restoreAllMocks());

function loggingStatus(answer: boolean | Error) {
  return vi.spyOn(RedshiftClient.prototype, 'send').mockImplementation(((command: {
    constructor: { name: string };
    input: unknown;
  }) => {
    expect(command.constructor.name).toBe('DescribeLoggingStatusCommand');
    expect(command.input).toEqual({ ClusterIdentifier: 'c' });
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve({ LoggingEnabled: answer });
  }) as never);
}

async function revert(opts: {
  template: Record<string, unknown>;
  recorded?: unknown;
  aws: unknown;
  cc?: boolean;
}) {
  const update = vi.fn<ResourceProvider['update']>(() =>
    Promise.resolve({ physicalId: 'c', wasReplaced: false, attributes: {} })
  );
  const recorded = {
    ClusterIdentifier: 'c',
    PreferredMaintenanceWindow: WINDOW,
    LoggingProperties: opts.recorded ?? opts.aws,
  };
  const aws = {
    ...recorded,
    PreferredMaintenanceWindow: 'tue:06:00-tue:06:30',
    LoggingProperties: opts.aws,
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const tally = {
    totalFailed: 0,
    totalUnsupported: 0,
    totalSucceeded: 0,
    totalUnresolvable: 0,
    reverted: [],
  };
  const args = {
    logger,
    tally,
    report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    outcome: {
      kind: 'drifted',
      logicalId: 'C',
      resourceType: RS,
      changes: [],
      awsProperties: aws,
      uncertifiedPaths: [],
    },
    // The recorded route is deliberately absent (a pre-v7 record): the
    // resolved route decides.
    stateResource: {
      physicalId: 'c',
      resourceType: RS,
      properties: opts.template,
      observedProperties: recorded,
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState,
    provider: { create: vi.fn(), update, delete: vi.fn() },
    secrets: new Map<string, string>(),
    revertBaseline: recorded,
    newProperties: recorded,
    routedThroughCloudControl: opts.cc ?? true,
  } as unknown as ApplyRevertUpdateArgs;
  await applyRevertUpdate(args);
  const call = update.mock.calls[0];
  return {
    update,
    tally,
    logger,
    desired: call?.[3] as Record<string, unknown> | undefined,
    previous: call?.[4] as Record<string, unknown> | undefined,
  };
}

const template = { ClusterIdentifier: 'c', PreferredMaintenanceWindow: WINDOW };

describe('drift --revert and a setting the read model keeps for an off feature (go-to-k/cdkd#8807)', () => {
  it("sends the issue's revert without LoggingProperties when logging is off, so the patch removes it", async () => {
    const send = loggingStatus(false);
    const r = await revert({ template, aws: LOGGED });
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.desired).not.toHaveProperty('LoggingProperties');
    expect(r.desired?.['PreferredMaintenanceWindow']).toBe(WINDOW);
    expect(r.previous?.['LoggingProperties']).toEqual(LOGGED);
    expect(r.logger.debug.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'LoggingProperties goes out removed'
    );
  });

  it('keeps it as read when logging is on (enabled outside cdkd, or accepted): the revert leaves it on', async () => {
    loggingStatus(true);
    const r = await revert({ template, aws: LOGGED });
    expect(r.desired?.['LoggingProperties']).toEqual(LOGGED);
  });

  it('sends nothing and fails the resource when the logging status cannot be read', async () => {
    loggingStatus(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
    const r = await revert({ template, aws: LOGGED });
    expect(r.update).not.toHaveBeenCalled();
    expect(r.tally.totalFailed).toBe(1);
  });

  it('asks nothing for a template value that holds a setting: a drifted declared value is restored', async () => {
    const send = loggingStatus(false);
    const declared = { BucketName: 'declared', S3KeyPrefix: 'd/', LogExports: [] };
    const r = await revert({
      template: { ...template, LoggingProperties: declared },
      recorded: declared,
      aws: LOGGED,
    });
    expect(send).not.toHaveBeenCalled();
    expect(r.desired?.['LoggingProperties']).toEqual(declared);
  });

  it('asks nothing for a never-logged read-back, or a revert not routed through Cloud Control', async () => {
    const send = loggingStatus(false);
    const never = await revert({ template, aws: { LogExports: [] } });
    expect(never.desired?.['LoggingProperties']).toEqual({ LogExports: [] });
    const sdk = await revert({ template, aws: LOGGED, cc: false });
    expect(sdk.desired?.['LoggingProperties']).toEqual(LOGGED);
    expect(send).not.toHaveBeenCalled();
  });

  it('decides the asked keys from bag and template, over every shape', () => {
    const shapes: [unknown, boolean][] = [
      [undefined, false],
      [null, false],
      [{}, false],
      [{ LogExports: [] }, false],
      [{ BucketName: 'b' }, true],
      [LOGGED, true],
      [{ LogDestinationType: 'cloudwatch', LogExports: ['useractivitylog'] }, true],
    ];
    let asked = 0;
    for (const [bag, bagHolds] of shapes) {
      for (const [tpl, tplHolds] of shapes) {
        const desired: Record<string, unknown> = { Other: 1 };
        if (bag !== undefined) desired['LoggingProperties'] = bag;
        const t: Record<string, unknown> = {};
        if (tpl !== undefined) t['LoggingProperties'] = tpl;
        const keys = undeclaredOffFeatureSettingKeys(RS, desired, t);
        expect(keys).toEqual(bagHolds && !tplHolds ? ['LoggingProperties'] : []);
        if (keys.length > 0) asked++;
        expect(undeclaredOffFeatureSettingKeys('AWS::S3::Bucket', desired, t)).toEqual([]);
      }
    }
    expect(asked).toBe(3 * 4);
  });

  it('holds a live-state reader for every measured key (ratchet), and refuses a key without one', async () => {
    expect(offFeatureKeysWithoutReader()).toEqual([]);
    await expect(
      revertBagWithoutOffFeatureSettings({
        resourceType: RS,
        physicalId: 'c',
        region: 'us-east-1',
        desired: { LoggingProperties: LOGGED },
        template: {},
        liveState: {},
      })
    ).rejects.toThrow(/could not read whether the feature LoggingProperties configures is on.*#8807/);
  });
});
