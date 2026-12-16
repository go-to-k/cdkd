/**
 * go-to-k/cdkd#8431: cdkd's `isSecretCapableGetAtt` mirrors cdk-local's rule of
 * the same name, which `cdk-local/internal` does not export. Parity is read
 * through an export that applies it: `prefetchEcsStateAttributes` skips a
 * `Command` element reading a secret-capable attribute, and reads any other.
 * Population: every row of the generated credential table, the name rule, a
 * custom resource, a nested stack output, and non-secret controls.
 */
import { describe, expect, it } from 'vite-plus/test';
import { prefetchEcsStateAttributes } from 'cdk-local/internal';
import { CREDENTIAL_GETATT_ATTRIBUTES } from '../../../src/utils/credential-attributes.generated.ts';
import { isSecretCapableGetAtt } from '../../../src/utils/stringify.js';

const CASES: Array<[string, string]> = [
  ...Object.entries(CREDENTIAL_GETATT_ATTRIBUTES).flatMap(([type, paths]) =>
    paths.map((p) => [type, p] as [string, string])
  ),
  ['AWS::SQS::Queue', 'Arn'],
  ['AWS::SQS::Queue', 'QueueName'],
  ['AWS::RDS::DBCluster', 'MasterUserSecret.SecretArn'],
  ['AWS::Foo::Bar', 'DbPassword'],
  ['AWS::Foo::Bar', 'ClientSecretId'],
  ['AWS::Foo::Bar', 'Credentials'],
  ['Custom::Thing', 'Token'],
  ['AWS::CloudFormation::CustomResource', 'Name'],
  ['AWS::CloudFormation::Stack', 'Outputs.SomeName'],
  ['AWS::CloudFormation::Stack', 'Arn'],
  ['AWS::Lambda::Function', 'Arn'],
];

async function cdkLocalSkips(type: string, attribute: string): Promise<boolean> {
  const reads: string[] = [];
  const stack = {
    template: {
      Resources: {
        Task: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            ContainerDefinitions: [{ Name: 'app', Command: [{ 'Fn::GetAtt': ['R', attribute] }] }],
          },
        },
      },
    },
  };
  await prefetchEcsStateAttributes(
    {
      resolveAttribute: async (_l: string, _t: string, _p: string, a: string) => {
        reads.push(a);
        return { value: 'v' };
      },
    } as never,
    { R: { physicalId: 'r', resourceType: type, properties: {} } } as never,
    stack as never
  );
  return reads.length === 0;
}

describe("isSecretCapableGetAtt matches cdk-local's rule", () => {
  it('covers the credential table and every arm (population floor)', () => {
    expect(CASES.length).toBeGreaterThan(30);
  });

  it.each(CASES)('%s.%s', async (type, attribute) => {
    expect(isSecretCapableGetAtt(type, attribute)).toBe(await cdkLocalSkips(type, attribute));
  });
});
