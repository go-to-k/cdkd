import { KMSClient, ListAliasesCommand } from '@aws-sdk/client-kms';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

export class KeyContextProvider implements ContextProvider {
  private logger = getLogger().child('KeyContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const region = (props['region'] as string) || this.awsConfig?.region;
    const aliasName = props['aliasName'] as string;

    if (!aliasName) {
      throw new Error('Key context provider requires aliasName property');
    }

    this.logger.debug(`Looking up KMS key by alias: ${aliasName} (region: ${region})`);

    const client = new KMSClient({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      let nextMarker: string | undefined;
      do {
        const response = await client.send(
          new ListAliasesCommand({
            ...(nextMarker && { Marker: nextMarker }),
          })
        );

        const match = (response.Aliases ?? []).find((a) => a.AliasName === aliasName);
        if (match) {
          if (!match.TargetKeyId) {
            throw new Error(`KMS alias '${aliasName}' found but has no target key`);
          }
          this.logger.debug(`Resolved KMS key: ${match.TargetKeyId} (alias: ${aliasName})`);
          return { keyId: match.TargetKeyId };
        }

        nextMarker = response.NextMarker;
      } while (nextMarker);

      const dummyKeyId = (props['dummyValue'] as { keyId?: unknown } | null | undefined)?.keyId;
      if (props['ignoreErrorOnMissingContext'] && dummyKeyId !== undefined) {
        return { keyId: dummyKeyId };
      }
      throw new Error(
        `No KMS key found with alias: ${aliasName}` +
          (aliasName.startsWith('alias/') ? '' : ` (a KMS alias name starts with 'alias/')`)
      );
    } finally {
      client.destroy();
    }
  }
}
