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
import {
  revertDriftedOutcome,
  type ApplyRevertUpdateArgs,
} from '../../../src/cli/commands/drift/revert-outcome.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import type { DriftOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type {
  RevertDriftedOutcomeArgs,
  RevertTally,
} from '../../../src/cli/commands/drift/revert.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { finishRevertRun } from '../../../src/cli/commands/drift/revert-summary.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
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

function loggingStatus(answer: boolean | Error | undefined) {
  return vi.spyOn(RedshiftClient.prototype, 'send').mockImplementation(((command: {
    constructor: { name: string };
    input: unknown;
  }) => {
    expect(command.constructor.name).toBe('DescribeLoggingStatusCommand');
    expect(command.input).toEqual({ ClusterIdentifier: 'c' });
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer === undefined ? {} : { LoggingEnabled: answer });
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
  const tally: RevertTally = {
    totalFailed: 0,
    totalSiblingRefused: 0,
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
    // Info, so a run without --verbose says what the revert left out.
    expect(r.logger.info.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'LoggingProperties goes out removed'
    );
    // The post-revert check reports a key left out on purpose as withheld, not as AWS's failure.
    expect(r.tally.reverted[0]!.withheld).toEqual([
      expect.objectContaining({ path: 'LoggingProperties' }),
    ]);
  });

  it('keeps it as read when logging is on (enabled outside cdkd, or accepted): the revert leaves it on', async () => {
    loggingStatus(true);
    const r = await revert({ template, aws: LOGGED });
    expect(r.desired?.['LoggingProperties']).toEqual(LOGGED);
  });

  it('sends nothing and reports its own outcome, naming the permission, when the logging status cannot be read', async () => {
    const arn = 'arn:aws:iam::123456789012:user/someone';
    for (const answer of [
      Object.assign(new Error(`User: ${arn} is not authorized to perform: redshift:DescribeLoggingStatus`), {
        name: 'AccessDeniedException',
        $fault: 'client',
        $metadata: { httpStatusCode: 403 },
      }),
      undefined, // a successful answer without LoggingEnabled
    ]) {
      loggingStatus(answer);
      const r = await revert({ template, aws: LOGGED });
      expect(r.update).not.toHaveBeenCalled();
      // Not `failed` (the AWS update call failed): no update was sent.
      expect(r.tally.totalFailed).toBe(0);
      expect(r.tally.totalFeatureStatusUnread).toBe(1);
      expect(r.logger.error).not.toHaveBeenCalled();
      const warned = r.logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('could not revert — cdkd could not read whether the feature LoggingProperties');
      expect(warned).toContain('redshift:DescribeLoggingStatus');
      expect(warned).not.toContain('AWS update failed');
      // AWS's text names the caller's ARN: only the debug log carries it.
      expect(warned).not.toContain('123456789012');
      vi.restoreAllMocks();
    }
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

  it('takes the route the registry resolves, not the recorded one, from detection to the update', async () => {
    // A legacy record carries no route; the registry resolves Cloud Control.
    const region = 'us-east-1';
    const producerRegions = { regions: [region], complete: true };
    const quiet = new ConsoleLogger('error', false);
    const recorded = { ClusterIdentifier: 'c', PreferredMaintenanceWindow: WINDOW, LoggingProperties: LOGGED };
    const resource = {
      physicalId: 'c',
      resourceType: RS,
      properties: template,
      observedProperties: recorded,
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    for (const [route, expectDropped] of [
      ['cc-api', true],
      ['sdk', false],
    ] as const) {
      const send = loggingStatus(false);
      const update = vi.fn<ResourceProvider['update']>(() =>
        Promise.resolve({ physicalId: 'c', wasReplaced: false, attributes: {} })
      );
      const provider = { update } as unknown as ResourceProvider;
      const outcomes: DriftOutcome[] = [];
      await compareDriftReadback({
        region,
        resource,
        aws: { ...recorded, PreferredMaintenanceWindow: 'tue:06:00-tue:06:30' },
        provider,
        logicalId: 'C',
        outcomes,
        logger: quiet,
        producerRegions,
        secretResolvers: new DriftSecretResolvers(region),
        stackSecretNames: new Map(),
        printing: new Map(),
        secrets: new Map(),
        resolvePrincipalUniqueId: async () => undefined,
        readOnlyPathsLookup: Promise.resolve([]),
      } as unknown as Parameters<typeof compareDriftReadback>[0]);
      const outcome = outcomes[0]!;
      expect(outcome.kind).toBe('drifted');
      const tally: RevertTally = {
        totalFailed: 0,
        totalSucceeded: 0,
        totalUnsupported: 0,
        totalUnresolvable: 0,
        totalSiblingRefused: 0,
        reverted: [],
      };
      await revertDriftedOutcome({
        logger: quiet,
        tally,
        outcome,
        stackTypes: new Set([RS]),
        report: {
          stackName: 'S',
          region,
          outcomes: [outcome],
          producerRegions,
          etag: 'etag',
          migrationPending: false,
          warnings: [],
          state: { version: 7, stackName: 'S', region, resources: { C: resource }, outputs: {}, lastModified: 0 },
        },
        scope: {
          registry: { getProviderFor: () => ({ provider, provisionedBy: route }) },
        } as unknown as RevertDriftedOutcomeArgs['scope'],
        revertSecretResolvers: new DriftSecretResolvers(region),
        revertProducerRegions: producerRegions,
        narrowedByLogicalId: new Map(),
        reRecordedByLogicalId: new Map(),
        settledByRevert: new Map(),
        writeOnlyResend: [],
        writeOnlyLookupFailed: false,
        createOnlyDrift: [],
        unsetKeys: undefined,
      } as unknown as RevertDriftedOutcomeArgs);
      expect(update, route).toHaveBeenCalledTimes(1);
      const desired = update.mock.calls[0]![3] as Record<string, unknown>;
      expect(Object.hasOwn(desired, 'LoggingProperties'), route).toBe(!expectDropped);
      expect(send.mock.calls.length, route).toBe(expectDropped ? 1 : 0);
      vi.restoreAllMocks();
    }
  });

  it('counts an unreadable status in the summary and exits non-zero', () => {
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ConsoleLogger;
    expect(() =>
      finishRevertRun(
        {
          totalFailed: 0,
          totalSiblingRefused: 0,
          totalUnsupported: 0,
          totalSucceeded: 0,
          totalUnresolvable: 0,
          totalFeatureStatusUnread: 1,
          reverted: [],
        },
        { totalNotApplied: 0, totalWithheld: 0, totalUnverified: 0, totalIntroduced: 0 },
        [],
        logger
      )
    ).toThrow();
    expect(String(info.mock.calls.at(-1)?.[0])).toContain('1 feature status unreadable');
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
    ).resolves.toMatchObject({
      kind: 'unreadable',
      refusal: expect.stringMatching(/could not read whether the feature LoggingProperties configures is on.*#8807/),
    });
  });
});
