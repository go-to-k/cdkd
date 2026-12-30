import {
  SSMClient,
  GetParameterCommand,
  type GetParameterCommandOutput,
} from '@aws-sdk/client-ssm';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

export class SSMContextProvider implements ContextProvider {
  private logger = getLogger().child('SSMContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const region = (props['region'] as string) || this.awsConfig?.region;
    const parameterName = props['parameterName'] as string;

    if (!parameterName) {
      throw new Error('SSM context provider requires parameterName property');
    }

    this.logger.debug(`Reading SSM parameter: ${parameterName} (region: ${region})`);

    const client = new SSMClient({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      // `GetParameter` throws `ParameterNotFound` for an absent parameter; treat it as a miss so
      // `dummyValue` is honoured.
      let response: GetParameterCommandOutput;
      try {
        response = await client.send(new GetParameterCommand({ Name: parameterName }));
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name !== 'ParameterNotFound') throw error;
        response = { $metadata: {} };
      }

      if (!response.Parameter || response.Parameter.Value === undefined) {
        const suppressError = props['ignoreErrorOnMissingContext'] === true;
        if (suppressError && 'dummyValue' in props) {
          this.logger.debug(`SSM parameter not found, returning dummy value`);
          return props['dummyValue'];
        }
        throw new Error(`SSM parameter not found: ${parameterName}`);
      }

      this.logger.debug(`SSM parameter resolved: ${parameterName}`);
      return response.Parameter.Value;
    } finally {
      client.destroy();
    }
  }
}
