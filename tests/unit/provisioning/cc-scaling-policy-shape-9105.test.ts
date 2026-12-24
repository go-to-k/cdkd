import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackShapeKeyRemovals } from '../../../src/provisioning/cc-read-back-shape-keys.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#9105: a step policy reads back a MetricAggregationType the template never declared,
// and Auto Scaling refuses it on a simple policy (us-east-1, 2026-12-24). AWS refuses every switch
// to or from target tracking and predictive scaling, on CloudFormation too.
const TYPE = 'AWS::AutoScaling::ScalingPolicy';
type Bag = Record<string, unknown>;
const base = { AutoScalingGroupName: 'asg', AdjustmentType: 'ChangeInCapacity' };
const SIMPLE: Bag = { ...base, PolicyType: 'SimpleScaling', ScalingAdjustment: 1, Cooldown: '60' };
const OMITTED: Bag = { ...base, ScalingAdjustment: 1 };
const steps = [{ MetricIntervalLowerBound: 0, ScalingAdjustment: 1 }];
const STEP: Bag = { ...base, PolicyType: 'StepScaling', StepAdjustments: steps };
const STEP_DECLARED: Bag = { ...STEP, MetricAggregationType: 'Maximum' };
const TARGET: Bag = {
  AutoScalingGroupName: 'asg',
  PolicyType: 'TargetTrackingScaling',
  TargetTrackingConfiguration: { TargetValue: 50 },
};

/** The read model AWS answers: a step policy always carries an aggregation type. */
const readModel = (declared: Bag): Bag => ({
  ...declared,
  ...(declared['StepAdjustments'] !== undefined && {
    MetricAggregationType: declared['MetricAggregationType'] ?? 'Average',
  }),
  Arn: 'arn',
});

async function sent(previous: Bag, desired: Bag, live: Bag, context?: { desiredFromAwsReadback: boolean; declaredSetProperties: Set<string> }) {
  const patch = new JsonPatchGenerator().generatePatch(previous, desired);
  const out = await withCcReadBackShapeKeyRemovals(TYPE, patch, desired, () => Promise.resolve(live), context);
  return { patch, out, model: appliedModel(live, out)! };
}

describe('an Auto Scaling policy between step and simple (go-to-k/cdkd#9105)', () => {
  it.each([
    ['step -> simple', STEP, SIMPLE],
    ['step -> simple without a PolicyType', STEP, OMITTED],
    ['step with a declared aggregation -> simple', STEP_DECLARED, SIMPLE],
  ])('%s sends no aggregation type', async (_label, previous, desired) => {
    const { model } = await sent(previous, desired, readModel(previous));
    expect(Object.hasOwn(model, 'MetricAggregationType')).toBe(false);
    expect(model['ScalingAdjustment']).toBe(1);
    expect(Object.hasOwn(model, 'StepAdjustments')).toBe(false);
  });

  it.each([
    ['simple -> step, as a rollback reverts it', SIMPLE, STEP],
    ['simple -> step with a declared aggregation', SIMPLE, STEP_DECLARED],
    ['simple -> simple', SIMPLE, { ...SIMPLE, ScalingAdjustment: 2 }],
    ['step -> step', STEP, { ...STEP, StepAdjustments: [{ MetricIntervalLowerBound: 0, ScalingAdjustment: 2 }] }],
    ['step -> step with a declared aggregation', STEP, STEP_DECLARED],
    ['target tracking -> target tracking', TARGET, { ...TARGET, TargetTrackingConfiguration: { TargetValue: 60 } }],
  ])('%s sends the patch as generated', async (_label, previous, desired) => {
    const { patch, out } = await sent(previous, desired, readModel(previous));
    expect(out).toEqual(patch);
  });

  it('keeps an aggregation type the simple policy declares, for AWS to answer', async () => {
    const { model } = await sent(STEP, { ...SIMPLE, MetricAggregationType: 'Average' }, readModel(STEP));
    expect(model['MetricAggregationType']).toBe('Average');
  });

  it('drift --revert of an out-of-band switch to step leaves no aggregation type', async () => {
    const { model } = await sent(readModel(STEP), SIMPLE, readModel(STEP), {
      desiredFromAwsReadback: true,
      declaredSetProperties: new Set(Object.keys(SIMPLE)),
    });
    expect(Object.hasOwn(model, 'MetricAggregationType')).toBe(false);
  });

  it('drift --revert of an out-of-band switch to simple restores the step policy whole', async () => {
    const baseline = readModel(STEP);
    const { model } = await sent(SIMPLE, baseline, readModel(SIMPLE), {
      desiredFromAwsReadback: true,
      declaredSetProperties: new Set(Object.keys(STEP)),
    });
    expect(model['StepAdjustments']).toEqual(steps);
    expect(Object.hasOwn(model, 'ScalingAdjustment')).toBe(false);
  });
});
