import { describe, expect, it } from 'vite-plus/test';
import {
  diagnosisTargetOf,
  failedPhysicalId,
  parseEcsServiceId,
  readDiagnosisTarget,
} from '../../../../src/deployment/diagnosis/target.js';
import { ProvisioningError } from '../../../../src/utils/error-handler.js';

const FN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

describe('diagnosisTargetOf', () => {
  it('names an ECS service from the id on the error, with its cluster and task definition', () => {
    expect(
      diagnosisTargetOf(
        'AWS::ECS::Service',
        { Cluster: 'c1', TaskDefinition: 'family:3', Secret: 'x' },
        'svc'
      )
    ).toEqual({ kind: 'ecs-service', cluster: 'c1', service: 'svc', taskDefinition: 'family:3' });
  });

  it.each([
    ['arn:aws:ecs:us-east-1:123456789012:service/c1/svc', { cluster: 'c1', service: 'svc' }],
    ['arn:aws:ecs:us-east-1:123456789012:service/c1/svc|c1', { cluster: 'c1', service: 'svc' }],
    ['svc', { service: 'svc' }],
    ['c1/svc', { cluster: 'c1', service: 'svc' }],
    ['a/b/c', {}],
  ])('parses the service id %s', (id, expected) => {
    expect(parseEcsServiceId(id)).toEqual(expected);
  });

  it.each(['***', '{{resolve:ssm:x}}', { Ref: 'Cluster' }])(
    'does not fall back to the default cluster for an unusable declared one: %j',
    (cluster) => {
      expect(diagnosisTargetOf('AWS::ECS::Service', { Cluster: cluster }, 'svc')).toBeUndefined();
    }
  );

  it('refuses a value holding a known secret', () => {
    expect(
      diagnosisTargetOf('AWS::ECS::Service', { ServiceName: 's3cret' }, undefined, () => false)
    ).toBeUndefined();
    expect(diagnosisTargetOf('Custom::X', { ServiceToken: FN }, undefined, () => false)).toBeUndefined();
  });

  it.each(['Custom::X', 'AWS::CloudFormation::CustomResource'])('takes the function of %s', (type) => {
    expect(diagnosisTargetOf(type, { ServiceToken: FN }, 'id')).toEqual({
      kind: 'custom-resource',
      functionArn: FN,
    });
  });

  it('ignores an SNS-backed custom resource and every other type', () => {
    const topic = 'arn:aws:sns:us-east-1:123456789012:topic';
    expect(diagnosisTargetOf('Custom::X', { ServiceToken: topic }, 'id')).toBeUndefined();
    expect(diagnosisTargetOf('AWS::S3::Bucket', { BucketName: 'b' }, 'b')).toBeUndefined();
  });
});

describe('readDiagnosisTarget', () => {
  it('round-trips what a deploy recorded', () => {
    const target = diagnosisTargetOf('AWS::ECS::Service', { Cluster: 'c1' }, 'svc')!;
    expect(readDiagnosisTarget('AWS::ECS::Service', JSON.parse(JSON.stringify(target)))).toEqual(
      target
    );
    const custom = diagnosisTargetOf('Custom::X', { ServiceToken: FN }, undefined)!;
    expect(readDiagnosisTarget('Custom::X', custom)).toEqual(custom);
  });

  it('refuses a stored value the checks would not have written', () => {
    const stored = { kind: 'ecs-service', service: 'a b\u001b[31m' };
    expect(readDiagnosisTarget('AWS::ECS::Service', stored)).toBeUndefined();
    expect(readDiagnosisTarget('AWS::ECS::Service', 'svc')).toBeUndefined();
  });
});

describe('failedPhysicalId', () => {
  it('reads the id off the failed resource own error, wrapped or not, and no other', () => {
    const own = new ProvisioningError('x', 'AWS::ECS::Service', 'Svc', 'my-svc');
    expect(failedPhysicalId(own, 'Svc')).toBe('my-svc');
    expect(failedPhysicalId(new Error('outer', { cause: own }), 'Svc')).toBe('my-svc');
    expect(failedPhysicalId(own, 'Other')).toBeUndefined();
  });
});
