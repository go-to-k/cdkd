/**
 * go-to-k/cdkd#8592: a metric alarm, a composite alarm and an anomaly detector
 * each write only themselves. The unreviewed sibling-writer table paired them
 * by shared property names, so `drift --revert` refused a metric alarm's
 * `Metrics` beside any anomaly detector, and a composite alarm's `AlarmRule`
 * beside any metric alarm (the layout every composite alarm has).
 */
import { describe, it, expect } from 'vite-plus/test';
import { siblingRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../src/provisioning/unreviewed-sibling-writers.generated.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';

const ALARM = 'AWS::CloudWatch::Alarm';
const COMPOSITE = 'AWS::CloudWatch::CompositeAlarm';
const DETECTOR = 'AWS::CloudWatch::AnomalyDetector';

const PAIRS: readonly (readonly [child: string, parent: string])[] = [
  [DETECTOR, ALARM],
  [ALARM, DETECTOR],
  [COMPOSITE, ALARM],
  [ALARM, COMPOSITE],
];

const outcome = (resourceType: string, paths: readonly string[]) =>
  ({
    resourceType,
    changes: paths.map((path) => ({ path, stateValue: 'a', awsValue: 'b' })),
  }) as unknown as Pick<DriftedOutcome, 'resourceType' | 'changes'>;

describe('CloudWatch alarm / composite alarm / anomaly detector reverts (#8592)', () => {
  it.each(PAIRS)('%s -> %s is reviewed none and gone from the generated table', (child, parent) => {
    expect(
      SIBLING_WRITE_PAIRS.some((p) => p.child === child && p.parent === parent && p.verdict === 'none')
    ).toBe(true);
    expect((UNREVIEWED_SIBLING_WRITERS.get(parent) ?? []).some((w) => w.child === child)).toBe(false);
  });

  const types = new Set([ALARM, COMPOSITE, DETECTOR, 'AWS::Logs::MetricFilter', 'AWS::Logs::LogGroup']);

  it("does not refuse a metric alarm's Metrics or threshold beside a detector and a composite", () => {
    const alarm = outcome(ALARM, [
      'Metrics',
      'ThresholdMetricId',
      'ComparisonOperator',
      'EvaluationPeriods',
      'AlarmDescription',
      'AlarmActions',
    ]);
    expect(siblingRevertRefusal(alarm, types)).toBeUndefined();
    expect(siblingRevertRefusal(alarm, types, { writeOnlyResend: [] })).toBeUndefined();
  });

  it("does not refuse a composite alarm's rule or actions beside its metric alarms", () => {
    const composite = outcome(COMPOSITE, ['AlarmRule', 'AlarmDescription', 'ActionsEnabled', 'AlarmActions']);
    expect(siblingRevertRefusal(composite, types)).toBeUndefined();
    expect(
      siblingRevertRefusal(composite, types, {
        previous: { AlarmRule: 'ALARM(a)', ActionsEnabled: false },
        desired: { AlarmRule: 'ALARM(a) OR ALARM(b)', ActionsEnabled: true },
      })
    ).toBeUndefined();
  });

  it('still refuses what an unreviewed LogAlarm sibling may write', () => {
    const withLogAlarm = new Set([...types, 'AWS::CloudWatch::LogAlarm']);
    expect(siblingRevertRefusal(outcome(COMPOSITE, ['AlarmActions']), withLogAlarm)).toMatch(
      /possible sibling writer AWS::CloudWatch::LogAlarm/
    );
  });
});
