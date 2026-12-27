import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import type { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import type { ConnectClient } from '@aws-sdk/client-connect';
import type { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { getAwsClients, type AwsClients } from '../../utils/aws-clients.js';
import { canonicalizeRegion, sameRegion } from '../../utils/aws-partition.js';
import { stripControlChars } from '../../utils/regexp.js';
import { displaySafe } from '../../utils/display-safe.js';
import { operandDisplayTainted } from './display-taint.js';
import { SECRET_MASK } from '../secret-redaction.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import {
  ambientCredentialConfig,
  clientDefaultsFor,
  type CredentialConfig,
} from '../../utils/ambient-client-defaults.js';
import { clientCacheKey, isClientSafeRegion, boundAltered } from './support.js';

export interface ResolverClientsDeps {
  readonly explicitRegion: string | undefined;
  /** A live getter: the guest's creator sets this after construction and may change it later. */
  readonly explicitRegionLogText: () => string | undefined;
  readonly logger: () => Pick<IntrinsicFunctionResolver['logger'], 'debug'>;
}

export class ResolverClients {
  readonly regionScopedClients = new Map<string, AwsClients>();
  readonly serviceDiscoveryClients = new Map<string, Promise<ServiceDiscoveryClient>>();
  readonly connectClients = new Map<string, Promise<ConnectClient>>();
  readonly elbv2Clients = new Map<string, Promise<ElasticLoadBalancingV2Client>>();
  readonly cfnClients = new Map<string, CloudFormationClient>();

  private readonly deps: ResolverClientsDeps;

  constructor(deps: ResolverClientsDeps) {
    this.deps = deps;
  }

  /**
   * For a named region, reuse ambient clients only if their CONFIGURED region equals it: an
   * unconfigured bag resolves its region lazily, possibly differently.
   */
  clientsForRegion(targetRegion: string | undefined, targetLogText?: string): AwsClients {
    const ambient = getAwsClients();
    if (!targetRegion) return ambient;

    const target = canonicalizeRegion(targetRegion);
    const loggedTarget =
      targetLogText ??
      // allow-raw-region-compare: picks the log text of THIS exact string; another spelling of the region prints as `target`.
      (targetRegion === this.deps.explicitRegion ? this.deps.explicitRegionLogText() : undefined) ??
      target;
    if (!isClientSafeRegion(target)) {
      // not-in-class(boundAltered(targetRegion ?? loggedTarget,
      // displaySafe(stripControlChars(loggedTarget)), 64)): a masked region text.
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Refusing to build AWS clients for the region ` +
            `${boundAltered(targetRegion ?? loggedTarget, displaySafe(stripControlChars(loggedTarget)), 64)}: it is not a valid AWS region name, and a ` +
            `region is substituted into the AWS service hostname.`
        )
      );
    }

    if (typeof ambient.withRegion !== 'function') return ambient;

    const cacheKey = clientCacheKey(target, ambient.credentialConfig ?? {});
    const cached = this.regionScopedClients.get(cacheKey);
    if (cached) return cached;

    if (sameRegion(ambient.configuredRegion, target)) return ambient;

    const scoped = ambient.withRegion(target);
    this.regionScopedClients.set(cacheKey, scoped);
    const shownTarget = operandDisplayTainted(undefined) ? SECRET_MASK : loggedTarget;
    // not-in-class(displaySafe(shownTarget)): a region's log text, masked by whoever built it
    // from a template, or by the display frame.
    this.deps.logger().debug(`Using region-scoped AWS clients for ${displaySafe(shownTarget)}`);
    return scoped;
  }

  /**
   * Built here, not on AwsClients: a member would put a static SDK import on every command's
   * startup path.
   */
  async serviceDiscoveryClient(): Promise<ServiceDiscoveryClient> {
    const scoped = this.clientsForRegion(this.deps.explicitRegion);
    const region = scoped.configuredRegion;
    const credentialConfig: CredentialConfig = scoped.credentialConfig ?? {};
    const key = clientCacheKey(region ?? '', credentialConfig);
    const cached = this.serviceDiscoveryClients.get(key);
    if (cached) return cached;

    const building = (async () => {
      const { ServiceDiscoveryClient } = await import('@aws-sdk/client-servicediscovery');
      return new ServiceDiscoveryClient({
        ...clientDefaultsFor(credentialConfig),
        ...(region ? { region } : {}),
      });
    })();
    this.serviceDiscoveryClients.set(key, building);
    building.catch(() => {
      if (this.serviceDiscoveryClients.get(key) === building) {
        this.serviceDiscoveryClients.delete(key);
      }
    });
    return building;
  }

  async connectClient(): Promise<ConnectClient> {
    const scoped = this.clientsForRegion(this.deps.explicitRegion);
    const region = scoped.configuredRegion;
    const credentialConfig: CredentialConfig = scoped.credentialConfig ?? {};
    const key = clientCacheKey(region ?? '', credentialConfig);
    const cached = this.connectClients.get(key);
    if (cached) return cached;

    const building = (async () => {
      const { ConnectClient } = await import('@aws-sdk/client-connect');
      return new ConnectClient({
        ...clientDefaultsFor(credentialConfig),
        ...(region ? { region } : {}),
      });
    })();
    this.connectClients.set(key, building);
    building.catch(() => {
      if (this.connectClients.get(key) === building) this.connectClients.delete(key);
    });
    return building;
  }

  async elbv2Client(): Promise<ElasticLoadBalancingV2Client> {
    const scoped = this.clientsForRegion(this.deps.explicitRegion);
    const region = scoped.configuredRegion;
    const credentialConfig: CredentialConfig = scoped.credentialConfig ?? {};
    const key = clientCacheKey(region ?? '', credentialConfig);
    const cached = this.elbv2Clients.get(key);
    if (cached) return cached;

    const building = (async () => {
      const { ElasticLoadBalancingV2Client } =
        await import('@aws-sdk/client-elastic-load-balancing-v2');
      return new ElasticLoadBalancingV2Client({
        ...clientDefaultsFor(credentialConfig),
        ...(region ? { region } : {}),
      });
    })();
    this.elbv2Clients.set(key, building);
    building.catch(() => {
      if (this.elbv2Clients.get(key) === building) this.elbv2Clients.delete(key);
    });
    return building;
  }

  /**
   * Explicit credentials must spread after the defaults so they outrank an assumed --role-arn
   * role.
   */
  getCfnClient(rawRegion: string): CloudFormationClient {
    const region = canonicalizeRegion(rawRegion);
    const credentialConfig = ambientCredentialConfig();
    const key = clientCacheKey(region, credentialConfig);
    let client = this.cfnClients.get(key);
    if (!client) {
      client = new CloudFormationClient({ ...clientDefaultsFor(credentialConfig), region });
      this.cfnClients.set(key, client);
    }
    return client;
  }
}
