import { describe, it, expect, vi } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { cleanupDeleteOrder } from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8608: CloudWatch creates the model an ANOMALY_DETECTION_BAND
 * alarm needs when the alarm is evaluated while no detector exists, so a
 * detector deleted before the band alarm comes back after the destroy. Every
 * delete graph deletes a band alarm before each anomaly detector deleted with
 * it: `cdkd destroy` / `cdkd state destroy` (`buildDeleteGraph`), a deploy's
 * removals (`buildDeletionDependencies`) and its cleanup pass of replaced old
 * copies (`cleanupDeleteOrder`).
 */

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

const ALARM = 'AWS::CloudWatch::Alarm';
const DETECTOR = 'AWS::CloudWatch::AnomalyDetector';

const metric = {
  Namespace: 'AWS/SQS',
  MetricName: 'NumberOfMessagesSent',
  Dimensions: [{ Name: 'QueueName', Value: 'q' }],
};

/** The fixture's band alarm (tests/integration/cloudwatch-anomaly-detector). */
const bandAlarmProps = {
  ComparisonOperator: 'GreaterThanUpperThreshold',
  EvaluationPeriods: 2,
  ThresholdMetricId: 'ad1',
  Metrics: [
    { Id: 'm1', MetricStat: { Metric: metric, Period: 300, Stat: 'Sum' }, ReturnData: true },
    { Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1, 2)', ReturnData: true },
  ],
};

const staticAlarmProps = {
  ComparisonOperator: 'GreaterThanThreshold',
  EvaluationPeriods: 1,
  Threshold: 100,
  Period: 300,
  Statistic: 'Sum',
  ...metric,
};

type Records = Record<string, DeleteOrderingResource>;

function stateOf(resources: Records): StackState {
  return {
    version: 18,
    stackName: 'S',
    region: 'us-east-1',
    resources: Object.fromEntries(
      Object.entries(resources).map(([id, r]) => [
        id,
        {
          physicalId: r.physicalId ?? `${id.toLowerCase()}-physical`,
          resourceType: r.resourceType,
          properties: r.properties ?? {},
          ...(r.observedProperties !== undefined && { observedProperties: r.observedProperties }),
          dependencies: [...(r.dependencies ?? [])],
        },
      ])
    ),
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

/** The deletion step of each id in `buildDeleteGraph`'s levels. */
function destroyStep(state: StackState): Map<string, number> {
  const { executionLevels } = buildDeleteGraph(state, logger as never);
  const step = new Map<string, number>();
  executionLevels.forEach((level, index) => {
    for (const id of level) step.set(id, executionLevels.length - 1 - index);
  });
  return step;
}

const edgesOf = (records: Records): string[] =>
  computeImplicitDeleteEdges(records)
    .map(({ before, after }) => `${before}->${after}`)
    .sort();

describe('a band alarm is deleted before the anomaly detector (go-to-k/cdkd#8608)', () => {
  // The fixture's shape: the queue both name, the detector, the band alarm, a
  // static alarm and a composite over the two alarms.
  const fixture: Records = {
    Queue: { resourceType: 'AWS::SQS::Queue', physicalId: 'q' },
    Detector: { resourceType: DETECTOR, properties: { ...metric, Stat: 'Sum' }, dependencies: ['Queue'] },
    BandAlarm: {
      resourceType: ALARM,
      physicalId: 'band',
      properties: bandAlarmProps,
      dependencies: ['Queue'],
    },
    StaticAlarm: {
      resourceType: ALARM,
      physicalId: 'static',
      properties: staticAlarmProps,
      dependencies: ['Queue'],
    },
    Composite: {
      resourceType: 'AWS::CloudWatch::CompositeAlarm',
      properties: { AlarmRule: 'ALARM("band") OR ALARM("static")' },
      dependencies: ['BandAlarm', 'StaticAlarm'],
    },
  };

  it('orders only the band alarm before the detector', () => {
    // The composite's order is recorded (its dependencies), so only the band edge is added.
    expect(edgesOf(fixture)).toEqual(['BandAlarm->Detector']);
  });

  it('destroy / state destroy: the band alarm goes in an earlier step than the detector', () => {
    const step = destroyStep(stateOf(fixture));
    expect(step.get('BandAlarm')!).toBeLessThan(step.get('Detector')!);
  });

  it('deploy removal: the detector waits for the band alarm', () => {
    const state = stateOf(fixture);
    const order = buildDeletionDependencies(new Set(Object.keys(fixture)), state, logger);
    expect(order.get('Detector')).toContain('BandAlarm');
    expect(order.get('Detector')).not.toContain('StaticAlarm');
  });

  it('cleanup pass: an old detector copy waits for an old band alarm copy', () => {
    const nodes = ['Detector', 'BandAlarm', 'StaticAlarm'].map((id) => ({
      id: `old#${id}`,
      kind: 'deferred' as const,
      logicalId: id,
      resourceType: fixture[id]!.resourceType,
      dependencies: [],
      physicalId: `${id}-old`,
      properties: fixture[id]!.properties!,
    }));
    const waits = cleanupDeleteOrder(nodes);
    expect(waits.get('old#Detector')).toContain('old#BandAlarm');
    expect(waits.get('old#Detector')).not.toContain('old#StaticAlarm');
  });
});

describe('which alarms count as band alarms (go-to-k/cdkd#8608)', () => {
  const detector: DeleteOrderingResource = { resourceType: DETECTOR };

  it.each([
    ['ThresholdMetricId alone', { ThresholdMetricId: 'ad1' }],
    ['a lower-case expression', { Metrics: [{ Id: 'ad1', Expression: 'anomaly_detection_band(m1)' }] }],
    ['a band nested in a larger expression', { Metrics: [{ Id: 'e', Expression: 'MAX(ANOMALY_DETECTION_BAND (m1, 3))' }] }],
  ])('%s', (_label, properties) => {
    expect(edgesOf({ Alarm: { resourceType: ALARM, properties }, Detector: detector })).toEqual([
      'Alarm->Detector',
    ]);
  });

  it('reads the observed bag when the declared one carries no band', () => {
    const alarm: DeleteOrderingResource = {
      resourceType: ALARM,
      properties: {},
      observedProperties: bandAlarmProps,
    };
    expect(edgesOf({ Alarm: alarm, Detector: detector })).toEqual(['Alarm->Detector']);
  });

  it.each([
    ['a static alarm', staticAlarmProps],
    ['metric math without a band', { Metrics: [{ Id: 'e', Expression: 'SUM(METRICS())' }] }],
    ['an empty ThresholdMetricId', { ThresholdMetricId: '' }],
    ['a malformed Metrics', { Metrics: 'ANOMALY_DETECTION_BAND(m1)' }],
  ])('%s gets no edge', (_label, properties) => {
    expect(edgesOf({ Alarm: { resourceType: ALARM, properties }, Detector: detector })).toEqual([]);
  });

  it('orders every band alarm before every detector, and nothing without a detector', () => {
    const records: Records = {
      A1: { resourceType: ALARM, properties: bandAlarmProps },
      A2: { resourceType: ALARM, properties: { ThresholdMetricId: 'x' } },
      D1: { resourceType: DETECTOR },
      D2: { resourceType: DETECTOR },
    };
    expect(edgesOf(records)).toEqual(['A1->D1', 'A1->D2', 'A2->D1', 'A2->D2']);
    expect(edgesOf({ A1: records['A1']! })).toEqual([]);
  });

  it('a band on a composite alarm type is not read (composites take no metrics)', () => {
    expect(
      edgesOf({
        Composite: {
          resourceType: 'AWS::CloudWatch::CompositeAlarm',
          properties: { ThresholdMetricId: 'ad1' },
        },
        Detector: detector,
      })
    ).toEqual([]);
  });
});
