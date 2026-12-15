import { afterEach, describe, expect, it } from 'vite-plus/test';
import { ACCOUNT, record, setOutputOverrides, type Outcome } from './sdk-wire-harness.js';
import { EmulatorLambdaVersionProvider } from '../../../src/provisioning/providers/lambda-version-provider.js';
import { EmulatorLambdaAliasProvider } from '../../../src/provisioning/providers/lambda-alias-provider.js';

/**
 * `AWS::Lambda::Version` and `AWS::Lambda::Alias` on AWS Emulator only
 * (go-to-k/cdkd#8357). They have no committed CloudFormation schema fixture,
 * so the runner pins each serialized write request (method, path, query and
 * body) against the template bag that produced it.
 */
export const LAMBDA_VERSION_ALIAS_CASES = [
  { resourceType: 'AWS::Lambda::Version', provider: () => new EmulatorLambdaVersionProvider() },
  { resourceType: 'AWS::Lambda::Alias', provider: () => new EmulatorLambdaAliasProvider() },
];

const FN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:wire`;
const ENC = encodeURIComponent(FN);
const FN_PATH = `/2015-03-31/functions/${ENC}`;
/** Each operation's own API version prefix. */
const PC_PATH = `/2019-09-30/functions/${ENC}/provisioned-concurrency`;

/** Each write as [command, method, path, query, body]. */
function writes(outcome: Outcome): unknown[][] {
  if (outcome.threw) throw new Error(outcome.message);
  return outcome.wire
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [command, method, path, query, , body] = JSON.parse(line) as unknown[];
      return [command, method, path, query, body ? JSON.parse(body as string) : null];
    });
}

const READY = {
  GetProvisionedConcurrencyConfigCommand: () => ({ Status: 'READY' }),
  GetFunctionConfigurationCommand: () => ({ State: 'Active', LastUpdateStatus: 'Successful' }),
};

export function describeLambdaVersionAliasWire(_cases: typeof LAMBDA_VERSION_ALIAS_CASES): void {
  describe('AWS::Lambda::Version SDK wire (#8357)', () => {
    afterEach(() => setOutputOverrides(undefined));
    const provider = () => new EmulatorLambdaVersionProvider();

    it('sends every declared property on create', async () => {
      setOutputOverrides({
        ...READY,
        PublishVersionCommand: () => ({ FunctionArn: `${FN}:7`, Version: '7' }),
      });
      const result = await record(() =>
        provider().create('V', 'AWS::Lambda::Version', {
          FunctionName: FN,
          Description: 'd',
          CodeSha256: 'sha',
          RuntimePolicy: { UpdateRuntimeOn: 'Manual', RuntimeVersionArn: 'arn:aws:lambda:us-east-1::runtime:abc' },
          ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 2 },
          FunctionScalingConfig: { MinExecutionEnvironments: 1, MaxExecutionEnvironments: 3 },
        })
      );
      expect(writes(result)).toEqual([
        ['PublishVersionCommand', 'POST', `${FN_PATH}/versions`, {}, { CodeSha256: 'sha', Description: 'd' }],
        [
          'PutRuntimeManagementConfigCommand',
          'PUT',
          `/2021-07-20/functions/${ENC}/runtime-management-config`,
          { Qualifier: '7' },
          { RuntimeVersionArn: 'arn:aws:lambda:us-east-1::runtime:abc', UpdateRuntimeOn: 'Manual' },
        ],
        [
          'PutProvisionedConcurrencyConfigCommand',
          'PUT',
          PC_PATH,
          { Qualifier: '7' },
          { ProvisionedConcurrentExecutions: 2 },
        ],
        [
          'PutFunctionScalingConfigCommand',
          'PUT',
          `/2025-11-30/functions/${ENC}/function-scaling-config`,
          { Qualifier: '7' },
          { FunctionScalingConfig: { MaxExecutionEnvironments: 3, MinExecutionEnvironments: 1 } },
        ],
      ]);
    });

    it('sends the version ARN on delete', async () => {
      setOutputOverrides({});
      const result = await record(() => provider().delete('V', `${FN}:7`, 'AWS::Lambda::Version'));
      expect(writes(result)).toEqual([
        ['DeleteFunctionCommand', 'DELETE', `/2015-03-31/functions/${encodeURIComponent(`${FN}:7`)}`, {}, null],
      ]);
    });
  });

  describe('AWS::Lambda::Alias SDK wire (#8357)', () => {
    afterEach(() => setOutputOverrides(undefined));
    const provider = () => new EmulatorLambdaAliasProvider();
    const bag = {
      FunctionName: FN,
      Name: 'live',
      FunctionVersion: '7',
      Description: 'd',
      RoutingConfig: { AdditionalVersionWeights: [{ FunctionVersion: '6', FunctionWeight: 0.5 }] },
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 2 },
    };

    it('sends every declared property on create', async () => {
      setOutputOverrides({ ...READY, CreateAliasCommand: () => ({ AliasArn: `${FN}:live` }) });
      const result = await record(() => provider().create('A', 'AWS::Lambda::Alias', bag));
      expect(writes(result)).toEqual([
        [
          'CreateAliasCommand',
          'POST',
          `${FN_PATH}/aliases`,
          {},
          {
            Description: 'd',
            FunctionVersion: '7',
            Name: 'live',
            RoutingConfig: { AdditionalVersionWeights: { '6': 0.5 } },
          },
        ],
        [
          'PutProvisionedConcurrencyConfigCommand',
          'PUT',
          PC_PATH,
          { Qualifier: 'live' },
          { ProvisionedConcurrentExecutions: 2 },
        ],
      ]);
    });

    it('sends every declared property again on update', async () => {
      setOutputOverrides(READY);
      const result = await record(() =>
        provider().update('A', `${FN}:live`, 'AWS::Lambda::Alias', bag, {
          ...bag,
          ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 },
        })
      );
      expect(writes(result)).toEqual([
        [
          'UpdateAliasCommand',
          'PUT',
          `${FN_PATH}/aliases/live`,
          {},
          { Description: 'd', FunctionVersion: '7', RoutingConfig: { AdditionalVersionWeights: { '6': 0.5 } } },
        ],
        [
          'PutProvisionedConcurrencyConfigCommand',
          'PUT',
          PC_PATH,
          { Qualifier: 'live' },
          { ProvisionedConcurrentExecutions: 2 },
        ],
      ]);
    });

    it('sends the function ARN and alias name on delete', async () => {
      setOutputOverrides({});
      const result = await record(() => provider().delete('A', `${FN}:live`, 'AWS::Lambda::Alias'));
      expect(writes(result)).toEqual([['DeleteAliasCommand', 'DELETE', `${FN_PATH}/aliases/live`, {}, null]]);
    });
  });
}
