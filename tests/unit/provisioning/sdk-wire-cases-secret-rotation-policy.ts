import { afterEach, describe, expect, it } from 'vite-plus/test';
import { ACCOUNT, record, setOutputOverrides, type Outcome } from './sdk-wire-harness.js';
import { EmulatorSecretResourcePolicyProvider } from '../../../src/provisioning/providers/secretsmanager-resource-policy-provider.js';
import { EmulatorSecretRotationScheduleProvider } from '../../../src/provisioning/providers/secretsmanager-rotation-schedule-provider.js';

/**
 * `AWS::SecretsManager::ResourcePolicy` and `AWS::SecretsManager::RotationSchedule`
 * on AWS Emulator only (go-to-k/cdkd#8351). They have no committed
 * CloudFormation schema fixture, so the runner pins each serialized write
 * request against the template bag that produced it.
 */
export const SECRET_ROTATION_POLICY_CASES = [
  {
    resourceType: 'AWS::SecretsManager::ResourcePolicy',
    provider: () => new EmulatorSecretResourcePolicyProvider(),
  },
  {
    resourceType: 'AWS::SecretsManager::RotationSchedule',
    provider: () => new EmulatorSecretRotationScheduleProvider(),
  },
];

const ARN = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:wire-AbCdEf`;
const POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { AWS: `arn:aws:iam::${ACCOUNT}:root` },
      Action: 'secretsmanager:GetSecretValue',
      Resource: '*',
    },
  ],
};
const LAMBDA = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:rotate`;

/** Each write as its command and JSON body, the SDK's idempotency token left out. */
function writes(outcome: Outcome): [string, Record<string, unknown>][] {
  if (outcome.threw) throw new Error(outcome.message);
  return outcome.wire
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const request = JSON.parse(line) as unknown[];
      const body = JSON.parse(request.at(-1) as string) as Record<string, unknown>;
      delete body['ClientRequestToken'];
      return [request[0] as string, body];
    });
}

const BAGS: Record<string, { bag: Record<string, unknown>; sent: [string, Record<string, unknown>] }> = {
  'AWS::SecretsManager::ResourcePolicy': {
    bag: { SecretId: ARN, ResourcePolicy: POLICY, BlockPublicPolicy: 'true' },
    sent: [
      'PutResourcePolicyCommand',
      { SecretId: ARN, ResourcePolicy: JSON.stringify(POLICY), BlockPublicPolicy: true },
    ],
  },
  'AWS::SecretsManager::RotationSchedule': {
    bag: {
      SecretId: ARN,
      RotationLambdaARN: LAMBDA,
      RotationRules: { AutomaticallyAfterDays: '30', Duration: '2h' },
      RotateImmediatelyOnUpdate: false,
      ExternalSecretRotationRoleArn: `arn:aws:iam::${ACCOUNT}:role/r`,
      ExternalSecretRotationMetadata: [{ Key: 'k', Value: 'v' }],
    },
    sent: [
      'RotateSecretCommand',
      {
        SecretId: ARN,
        RotationLambdaARN: LAMBDA,
        RotationRules: { AutomaticallyAfterDays: 30, Duration: '2h' },
        ExternalSecretRotationRoleArn: `arn:aws:iam::${ACCOUNT}:role/r`,
        ExternalSecretRotationMetadata: [{ Key: 'k', Value: 'v' }],
        RotateImmediately: false,
      },
    ],
  },
};

const DELETE_COMMAND: Record<string, string> = {
  'AWS::SecretsManager::ResourcePolicy': 'DeleteResourcePolicyCommand',
  'AWS::SecretsManager::RotationSchedule': 'CancelRotateSecretCommand',
};

export function describeSecretRotationPolicyWire(cases: typeof SECRET_ROTATION_POLICY_CASES): void {
  describe.each(cases)('$resourceType SDK wire', ({ provider, resourceType }) => {
    afterEach(() => setOutputOverrides(undefined));

    it('sends every declared property on create', async () => {
      setOutputOverrides({});
      const { bag, sent } = BAGS[resourceType]!;
      const result = await record(() => provider().create('L', resourceType, bag));
      expect(writes(result)).toEqual([sent]);
    });

    it('sends every declared property again on update', async () => {
      setOutputOverrides({});
      const { bag, sent } = BAGS[resourceType]!;
      const result = await record(() => provider().update('L', ARN, resourceType, bag, bag));
      expect(writes(result)).toEqual([sent]);
    });

    it('removes it from the secret on delete', async () => {
      setOutputOverrides({});
      const result = await record(() => provider().delete('L', ARN, resourceType, {}));
      expect(writes(result)).toEqual([[DELETE_COMMAND[resourceType], { SecretId: ARN }]]);
    });
  });
}
