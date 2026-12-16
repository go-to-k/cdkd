/**
 * A read-only path CloudFormation applies is never silently dropped from a
 * Cloud Control update (go-to-k/cdkd#8460): `dropDeclaredReadOnlyPaths`
 * (#8048) removes a declared read-only value from both sides because
 * CloudFormation ignores one, but a DLM policy's
 * `PolicyDetails.CrossRegionCopyConfiguration` is marked read-only and
 * CloudFormation applies it, while Cloud Control refuses any patch naming it.
 * A change there is refused with its cause; an unchanged value still leaves
 * the patch as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: {
      send: vi.fn(async () => ({
        Schema: JSON.stringify({
          readOnlyProperties: [
            '/properties/Arn',
            '/properties/PolicyId',
            '/properties/PolicyDetails/CrossRegionCopyConfiguration',
            '/properties/PolicyDetails/CrossRegionCopyConfiguration/CopyInterval',
            '/properties/PolicyDetails/CrossRegionCopyConfiguration/Destinations',
          ],
        }),
      })),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CFN_APPLIED_READ_ONLY_PATHS,
  changedCfnAppliedReadOnlyPaths,
} from '../../../src/provisioning/cc-declared-read-only-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const TYPE = 'AWS::DLM::LifecyclePolicy';
const copy = (interval: number) => ({
  CopyInterval: { Interval: interval, IntervalUnit: 'HOURS' },
  Destinations: [{ TargetRegion: 'us-west-2' }],
});
const policy = (crossRegion: unknown, description = 'd') => ({
  Description: description,
  State: 'ENABLED',
  PolicyDetails: {
    PolicyType: 'EBS_SNAPSHOT_MANAGEMENT',
    ResourceTypes: ['VOLUME'],
    ...(crossRegion === undefined ? {} : { CrossRegionCopyConfiguration: crossRegion }),
  },
});

describe('CFN_APPLIED_READ_ONLY_PATHS (go-to-k/cdkd#8460)', () => {
  it('lists only paths the registry snapshot still marks read-only', () => {
    for (const [type, paths] of CFN_APPLIED_READ_ONLY_PATHS) {
      const snapshot = (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p.join('.'));
      for (const path of paths) expect(snapshot, `${type} ${path}`).toContain(path);
    }
    expect(CFN_APPLIED_READ_ONLY_PATHS.get(TYPE)).toEqual([
      'PolicyDetails.CrossRegionCopyConfiguration',
    ]);
  });

  it('names a change, an addition and a removal, and nothing for an equal value', () => {
    const path = ['PolicyDetails.CrossRegionCopyConfiguration'];
    expect(changedCfnAppliedReadOnlyPaths(TYPE, policy(copy(6)), policy(copy(12)))).toEqual(path);
    expect(changedCfnAppliedReadOnlyPaths(TYPE, policy(undefined), policy(copy(6)))).toEqual(path);
    expect(changedCfnAppliedReadOnlyPaths(TYPE, policy(copy(6)), policy(undefined))).toEqual(path);
    expect(
      changedCfnAppliedReadOnlyPaths(TYPE, policy({ Destinations: [{}] }), policy(copy(6)))
    ).toEqual(path);
    expect(changedCfnAppliedReadOnlyPaths(TYPE, policy(copy(6)), policy(copy(6), 'x'))).toEqual([]);
    expect(changedCfnAppliedReadOnlyPaths('AWS::S3::Bucket', policy(copy(6)), policy(copy(12)))).toEqual(
      []
    );
  });
});

describe('CloudControlProvider.update on a CloudFormation-applied read-only path (go-to-k/cdkd#8460)', () => {
  let sentPatch: JsonPatchOp[] | undefined;

  beforeEach(() => {
    clearReadOnlyPropertiesCache();
    clearWriteOnlyPropertiesCache();
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({
          ResourceDescription: { Properties: JSON.stringify(policy(copy(6))) },
        });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it.each([
    ['a changed CopyInterval', copy(6), copy(12)],
    ['an added configuration', undefined, copy(6)],
    ['a removed configuration', copy(6), undefined],
  ])('refuses %s with its cause instead of reporting no changes', async (_, before, after) => {
    const error = await new CloudControlProvider()
      .update('P', 'policy-1', TYPE, policy(after), policy(before))
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toContain('PolicyDetails.CrossRegionCopyConfiguration changed');
    expect(error?.message).toContain('Cloud Control refuses to update it');
    expect(error?.message).toContain('CloudFormation applies it');
    expect(error?.message).toContain('cdkd deploy --replace-resource P');
    expect(error?.message).not.toContain('Deploy the change');
    expect(sentPatch).toBeUndefined();
  });

  it('refuses beside another change, sending nothing', async () => {
    const error = await new CloudControlProvider()
      .update('P', 'policy-1', TYPE, policy(copy(12), 'new'), policy(copy(6), 'old'))
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toContain('Cloud Control refuses to update it');
    expect(error?.message).toContain('cdkd deploy --replace-resource P');
    expect(sentPatch).toBeUndefined();
  });

  it('sends another change with the unchanged read-only member left out, as before', async () => {
    await new CloudControlProvider()
      .update('P', 'policy-1', TYPE, policy(copy(6), 'new'), policy(copy(6), 'old'))
      .catch(() => undefined);
    expect(sentPatch).toEqual([{ op: 'add', path: '/Description', value: 'new' }]);
  });
});
