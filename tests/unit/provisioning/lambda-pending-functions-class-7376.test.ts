/**
 * go-to-k/cdkd#7376 class invariant: EVERY consumer type waits for a function
 * this process left `Pending` when its properties name it, by ANY spelling,
 * unless the type is measured to accept a `Pending` function. Generated over
 * consumer types x reference spellings x near misses, so a matcher keyed on
 * the known instances (a `FunctionName` key, a bare ARN) fails here on cases
 * neither #5002 / #5261 nor #7376 covered.
 */
import { describe, it, expect, beforeEach } from 'vite-plus/test';
import {
  PENDING_TOLERANT_TYPES,
  notePendingLambdaFunction,
  pendingLambdaFunctionsReferencedBy,
  resetPendingLambdaFunctionsForTest,
} from '../../../src/provisioning/lambda-pending-functions.js';

const NAME = 'vpc-fn';
const ARN = `arn:aws:lambda:us-east-1:123456789012:function:${NAME}`;

/** Consumers not measured to accept `Pending`: the known refusers and unknowns. */
const WAITING_TYPES = [
  'AWS::Lambda::Version',
  // Not measured on its Cloud Control route.
  'AWS::Lambda::Alias',
  'AWS::Logs::SubscriptionFilter',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::S3::Bucket',
  'AWS::AppSync::DataSource',
  'AWS::SSM::Parameter',
  'AWS::Unmeasured::Consumer',
  'Custom::Anything',
];

/** Every way a resolved bag can name the function. */
const SPELLINGS: Record<string, unknown> = {
  'bare name': { FunctionName: NAME },
  ARN: { DestinationArn: ARN },
  'qualified ARN': { Target: `${ARN}:live` },
  '$LATEST ARN': { Target: `${ARN}:$LATEST` },
  'API Gateway integration URI': {
    Uri: `arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${ARN}/invocations`,
  },
  'ARN inside a JSON string': { Definition: JSON.stringify({ Resource: ARN }) },
  'deep in an object': { A: { B: { C: { D: ARN } } } },
  'in an array': { Targets: [{ Id: '1' }, { Id: '2', Arn: ARN }] },
  'name in an array': { Names: ['other', NAME] },
};

/** Spellings that name ANOTHER function, or none. */
const NEAR_MISSES: Record<string, unknown> = {
  'longer function name': { DestinationArn: `${ARN}2` },
  'hyphenated longer name': { DestinationArn: `${ARN}-x` },
  'name as a substring': { Description: `prefix-${NAME}` },
  'name with a suffix': { FunctionName: `${NAME}-2` },
  'no strings': { Count: 3, Enabled: true, Nothing: null },
};

describe('lambda-pending-functions: the class invariant (#7376)', () => {
  beforeEach(() => {
    resetPendingLambdaFunctionsForTest();
    notePendingLambdaFunction({} as never, 'Fn', NAME, ARN);
  });

  for (const type of WAITING_TYPES) {
    for (const [spelling, properties] of Object.entries(SPELLINGS)) {
      it(`${type} naming it by ${spelling} waits`, () => {
        expect(pendingLambdaFunctionsReferencedBy(type, properties)).toStrictEqual([ARN]);
      });
    }
    for (const [miss, properties] of Object.entries(NEAR_MISSES)) {
      it(`${type} with ${miss} does not wait`, () => {
        expect(pendingLambdaFunctionsReferencedBy(type, properties)).toStrictEqual([]);
      });
    }
  }

  for (const type of PENDING_TOLERANT_TYPES) {
    for (const [spelling, properties] of Object.entries(SPELLINGS)) {
      it(`${type} (measured to accept Pending) naming it by ${spelling} does not wait`, () => {
        expect(pendingLambdaFunctionsReferencedBy(type, properties)).toStrictEqual([]);
      });
    }
  }

  it('no tolerant type is also a measured refuser', () => {
    for (const refuser of [
      'AWS::Lambda::Version',
      'AWS::Logs::SubscriptionFilter',
      'AWS::ElasticLoadBalancingV2::TargetGroup',
    ]) {
      expect(PENDING_TOLERANT_TYPES.has(refuser)).toBe(false);
    }
  });

  it('nothing recorded: no consumer waits', () => {
    resetPendingLambdaFunctionsForTest();
    for (const type of WAITING_TYPES) {
      for (const properties of Object.values(SPELLINGS)) {
        expect(pendingLambdaFunctionsReferencedBy(type, properties)).toStrictEqual([]);
      }
    }
  });
});
