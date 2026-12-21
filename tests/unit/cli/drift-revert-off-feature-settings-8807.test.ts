/**
 * go-to-k/cdkd#8807: `drift --revert` of a Cloud Control-routed Redshift
 * cluster whose template removed `LoggingProperties` re-enabled audit logging:
 * the revert's read-back bag carried the setting the read model keeps after
 * logging is off, and the update handler turned logging back on (measured
 * us-east-1, a reverted maintenance window). The revert now sends the bag
 * without it, so the update's patch removes it, as a deploy's does (#8800).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import { withoutUndeclaredOffFeatureSettings } from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const RS = 'AWS::Redshift::Cluster';
const LOGGED = { BucketName: 'b', S3KeyPrefix: 'rs/', LogExports: [] };

async function revert(opts: {
  template: Record<string, unknown>;
  logging: unknown;
  provisionedBy?: string;
}): Promise<{ desired: Record<string, unknown>; previous: Record<string, unknown> }> {
  const update = vi.fn<ResourceProvider['update']>(() =>
    Promise.resolve({ physicalId: 'c', wasReplaced: false, attributes: {} })
  );
  const recorded = {
    ClusterIdentifier: 'c',
    PreferredMaintenanceWindow: 'sun:08:00-sun:08:30',
    LoggingProperties: opts.logging,
  };
  const aws = { ...recorded, PreferredMaintenanceWindow: 'tue:06:00-tue:06:30' };
  const args = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    tally: {
      totalFailed: 0,
      totalUnsupported: 0,
      totalSucceeded: 0,
      totalUnresolvable: 0,
      reverted: [],
    },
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
    stateResource: {
      physicalId: 'c',
      resourceType: RS,
      provisionedBy: opts.provisionedBy ?? 'cc-api',
      properties: opts.template,
      observedProperties: recorded,
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState,
    provider: { create: vi.fn(), update, delete: vi.fn() },
    secrets: new Map<string, string>(),
    revertBaseline: recorded,
    newProperties: recorded,
  } as unknown as ApplyRevertUpdateArgs;
  await applyRevertUpdate(args);
  expect(update).toHaveBeenCalledTimes(1);
  const [, , , desired, previous] = update.mock.calls[0]!;
  return {
    desired: desired as Record<string, unknown>,
    previous: previous as Record<string, unknown>,
  };
}

describe('drift --revert and a setting the read model keeps for an off feature (go-to-k/cdkd#8807)', () => {
  const template = { ClusterIdentifier: 'c', PreferredMaintenanceWindow: 'sun:08:00-sun:08:30' };

  it("sends the issue's revert without the undeclared LoggingProperties, so the patch removes it", async () => {
    const { desired, previous } = await revert({ template, logging: LOGGED });
    expect(desired).not.toHaveProperty('LoggingProperties');
    expect(desired['PreferredMaintenanceWindow']).toBe('sun:08:00-sun:08:30');
    expect(previous['LoggingProperties']).toEqual(LOGGED);
  });

  it('keeps a declared key, a never-logged read-back, and an SDK-provisioned record', async () => {
    const declared = await revert({
      template: { ...template, LoggingProperties: LOGGED },
      logging: LOGGED,
    });
    expect(declared.desired['LoggingProperties']).toEqual(LOGGED);
    const neverLogged = await revert({ template, logging: { LogExports: [] } });
    expect(neverLogged.desired['LoggingProperties']).toEqual({ LogExports: [] });
    const sdk = await revert({ template, logging: LOGGED, provisionedBy: 'sdk' });
    expect(sdk.desired['LoggingProperties']).toEqual(LOGGED);
  });

  it('drops exactly the undeclared keys holding a setting, over every shape', () => {
    const shapes: [unknown, boolean][] = [
      [undefined, false],
      [null, false],
      [{}, false],
      [{ LogExports: [] }, false],
      [{ BucketName: 'b' }, true],
      [LOGGED, true],
      [{ LogDestinationType: 'cloudwatch', LogExports: ['useractivitylog'] }, true],
    ];
    let dropped = 0;
    for (const [value, holds] of shapes) {
      for (const declaredValue of [undefined, null, LOGGED]) {
        const desired: Record<string, unknown> = { Other: 1 };
        if (value !== undefined) desired['LoggingProperties'] = value;
        const tpl: Record<string, unknown> = {};
        if (declaredValue !== undefined) tpl['LoggingProperties'] = declaredValue;
        const out = withoutUndeclaredOffFeatureSettings(RS, desired, tpl);
        const drop = holds && (declaredValue === undefined || declaredValue === null);
        if (drop) {
          expect(out).toEqual({ Other: 1 });
          dropped++;
        } else expect(out).toBe(desired);
      }
      expect(withoutUndeclaredOffFeatureSettings('AWS::S3::Bucket', { LoggingProperties: value }, {})).toEqual({
        LoggingProperties: value,
      });
    }
    expect(dropped).toBeGreaterThan(0);
  });
});
