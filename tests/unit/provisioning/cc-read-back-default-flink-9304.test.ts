import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// Kinesis Analytics refuses any value beside `ConfigurationType: DEFAULT` once
// the update sends the block, and its read model spells every value out.

const TYPE = 'AWS::KinesisAnalyticsV2::Application';
const VALUES = {
  CheckpointConfiguration: { CheckpointingEnabled: true, CheckpointInterval: 60000, MinPauseBetweenCheckpoints: 5000 },
  MonitoringConfiguration: { MetricsLevel: 'APPLICATION', LogLevel: 'INFO' },
  ParallelismConfiguration: { Parallelism: 1, ParallelismPerKPU: 1, AutoScalingEnabled: true },
};
type Block = keyof typeof VALUES;
const BLOCKS = Object.keys(VALUES) as Block[];

const model = (custom: readonly Block[], snapshots: boolean) => ({
  ServiceExecutionRole: 'role',
  ApplicationConfiguration: {
    ApplicationSnapshotConfiguration: { SnapshotsEnabled: snapshots },
    FlinkApplicationConfiguration: Object.fromEntries(
      BLOCKS.map((b) => [
        b,
        { ConfigurationType: custom.includes(b) ? 'CUSTOM' : 'DEFAULT', ...VALUES[b] },
      ])
    ),
  },
});
const sent = (custom: readonly Block[]): JsonPatchOp[] => [
  { op: 'add', path: '/ApplicationConfiguration', value: model(custom, false).ApplicationConfiguration },
];
const revert = (custom: readonly Block[], patch: JsonPatchOp[]) =>
  withCcReadBackDefaultRemovals(TYPE, patch, model(custom, false), model(custom, true), true);

const subsets = BLOCKS.reduce<Block[][]>((all, b) => all.concat(all.map((s) => [...s, b])), [[]]);

describe('drift --revert of a Flink application (#9304)', () => {
  it.each(subsets.map((s) => [s.join(', ') || 'none', s] as const))(
    'sends the values of the CUSTOM blocks only (CUSTOM: %s)',
    (_name, custom) => {
      const out = revert(custom, sent(custom));
      expect(out).toEqual([
        {
          op: 'add',
          path: '/ApplicationConfiguration',
          value: {
            ApplicationSnapshotConfiguration: { SnapshotsEnabled: false },
            FlinkApplicationConfiguration: Object.fromEntries(
              BLOCKS.map((b) => [
                b,
                custom.includes(b)
                  ? { ConfigurationType: 'CUSTOM', ...VALUES[b] }
                  : { ConfigurationType: 'DEFAULT' },
              ])
            ),
          },
        },
      ]);
    }
  );

  it('leaves a revert of another property alone, so it does not update the application', () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/ServiceExecutionRole', value: 'role' }];
    expect(revert([], patch)).toBe(patch);
  });

  it('leaves a template update alone: what it declares is sent as written', () => {
    const desired = model([], false);
    const patch = sent([]);
    expect(withCcReadBackDefaultRemovals(TYPE, patch, desired, model([], true))).toBe(patch);
  });
});
