import type { MissingContext } from '../../types/assembly.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displayAwsMessage, displaySafe } from '../../utils/display-safe.js';
import { nullPrototypeRecord } from '../../utils/own-keys.js';
import { AZContextProvider } from './az-provider.js';
import { SSMContextProvider } from './ssm-provider.js';
import { HostedZoneContextProvider } from './hosted-zone-provider.js';
import { VpcContextProvider } from './vpc-provider.js';
import { CcApiContextProvider } from './cc-api-provider.js';
import { AmiContextProvider } from './ami-provider.js';
import { SecurityGroupContextProvider } from './security-group-provider.js';
import {
  LoadBalancerContextProvider,
  LoadBalancerListenerContextProvider,
} from './load-balancer-provider.js';
import { KeyContextProvider } from './key-provider.js';
import { EndpointServiceAZContextProvider } from './endpoint-service-az-provider.js';
import { lookupCredentials, type LookupCredentials } from './lookup-client.js';

const PROVIDER_ERROR_KEY = '$providerError';
const TRANSIENT_CONTEXT_KEY = '$dontSaveContext';

export interface ContextProvider {
  /** `credentials` are set for a lookup in another account than the caller's. */
  resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown>;
}

export interface ContextProviderAwsConfig {
  region?: string;
  profile?: string;
  /** The account the current credentials belong to. */
  callerAccount?: string;
}

export class ContextProviderRegistry {
  private logger = getLogger().child('ContextProviderRegistry');
  private providers = new Map<string, ContextProvider>();

  private callerAccount: string | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.callerAccount = awsConfig?.callerAccount;
    this.register('availability-zones', new AZContextProvider(awsConfig));
    this.register('ssm', new SSMContextProvider(awsConfig));
    this.register('hosted-zone', new HostedZoneContextProvider(awsConfig));
    this.register('vpc-provider', new VpcContextProvider(awsConfig));
    this.register('cc-api-provider', new CcApiContextProvider(awsConfig));
    this.register('ami', new AmiContextProvider(awsConfig));
    this.register('security-group', new SecurityGroupContextProvider(awsConfig));
    this.register('load-balancer', new LoadBalancerContextProvider(awsConfig));
    this.register('load-balancer-listener', new LoadBalancerListenerContextProvider(awsConfig));
    this.register('key-provider', new KeyContextProvider(awsConfig));
    this.register(
      'endpoint-service-availability-zones',
      new EndpointServiceAZContextProvider(awsConfig)
    );
  }

  register(name: string, provider: ContextProvider): void {
    this.providers.set(name, provider);
  }

  async resolve(missing: MissingContext[]): Promise<Record<string, unknown>> {
    // Null prototype: a manifest key `__proto__` would otherwise be silently dropped.
    const results = nullPrototypeRecord();
    const assumed = new Map<string, Promise<LookupCredentials>>();

    for (const entry of missing) {
      const provider = this.providers.get(entry.provider);
      // Look up with the raw value; sanitize only what is shown.
      const shownProvider = displaySafe(entry.provider);

      if (!provider) {
        this.logger.warn(`No context provider registered for: ${shownProvider}`);
        results[entry.key] = {
          [PROVIDER_ERROR_KEY]: `Unknown context provider: ${shownProvider}`,
          [TRANSIENT_CONTEXT_KEY]: true,
        };
        continue;
      }

      const shownKey = displaySafe(entry.key);
      try {
        this.logger.debug(`Resolving context: ${shownProvider} (key: ${shownKey})`);
        const credentials = await lookupCredentials(entry.props, this.callerAccount, assumed);
        const value = await (credentials
          ? provider.resolve(entry.props, credentials)
          : provider.resolve(entry.props));
        results[entry.key] = value;
        this.logger.debug(`Resolved context: ${shownKey}`);
      } catch (error) {
        const message = displayAwsMessage(describeAwsFailure(error).detail);
        this.logger.error(`Context provider '${shownProvider}' failed: ${message}`);
        results[entry.key] = {
          [PROVIDER_ERROR_KEY]: message,
          [TRANSIENT_CONTEXT_KEY]: true,
        };
      }
    }

    return results;
  }
}
