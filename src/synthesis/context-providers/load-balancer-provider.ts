import {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeListenersCommand,
  DescribeTagsCommand,
  type Listener,
  type LoadBalancer,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

/** AWS's limit on `DescribeTags` resource ARNs per call. */
const DESCRIBE_TAGS_MAX_ARNS = 20;

interface LoadBalancerQuery {
  readonly loadBalancerArn: string | undefined;
  readonly loadBalancerType: string | undefined;
  readonly loadBalancerTags: readonly { key: string; value: string }[] | undefined;
}

function loadBalancerQuery(props: Record<string, unknown>): LoadBalancerQuery {
  return {
    loadBalancerArn: props['loadBalancerArn'] as string | undefined,
    loadBalancerType: props['loadBalancerType'] as string | undefined,
    loadBalancerTags: props['loadBalancerTags'] as LoadBalancerQuery['loadBalancerTags'],
  };
}

function shownQuery(query: LoadBalancerQuery): string {
  return JSON.stringify(query);
}

async function findLoadBalancers(
  client: ElasticLoadBalancingV2Client,
  query: LoadBalancerQuery
): Promise<LoadBalancer[]> {
  const found: LoadBalancer[] = [];
  let marker: string | undefined;
  do {
    const response = await client.send(
      new DescribeLoadBalancersCommand({
        ...(query.loadBalancerArn && { LoadBalancerArns: [query.loadBalancerArn] }),
        ...(marker && { Marker: marker }),
      })
    );
    found.push(...(response.LoadBalancers ?? []));
    marker = response.NextMarker;
  } while (marker);

  const ofType = found.filter((lb) => lb.Type === query.loadBalancerType);
  const wanted = query.loadBalancerTags;
  if (!wanted) return ofType;

  const matching = new Set<string | undefined>();
  for (let i = 0; i < ofType.length; i += DESCRIBE_TAGS_MAX_ARNS) {
    const response = await client.send(
      new DescribeTagsCommand({
        ResourceArns: ofType.slice(i, i + DESCRIBE_TAGS_MAX_ARNS).map((lb) => lb.LoadBalancerArn!),
      })
    );
    for (const { ResourceArn, Tags } of response.TagDescriptions ?? []) {
      if (wanted.every((w) => Tags?.some((tag) => tag.Key === w.key && tag.Value === w.value))) {
        matching.add(ResourceArn);
      }
    }
  }
  return ofType.filter((lb) => matching.has(lb.LoadBalancerArn));
}

async function findOneLoadBalancer(
  client: ElasticLoadBalancingV2Client,
  query: LoadBalancerQuery
): Promise<LoadBalancer> {
  const loadBalancers = await findLoadBalancers(client, query);
  if (loadBalancers.length === 0) {
    throw new Error(`No load balancer found matching ${shownQuery(query)}`);
  }
  if (loadBalancers.length > 1) {
    throw new Error(
      `Multiple load balancers found matching ${shownQuery(query)}: ` +
        `${loadBalancers.map((lb) => lb.LoadBalancerArn).join(', ')}. Use more specific criteria`
    );
  }
  return loadBalancers[0]!;
}

async function findListeners(
  client: ElasticLoadBalancingV2Client,
  loadBalancerArn: string
): Promise<Listener[]> {
  const found: Listener[] = [];
  let marker: string | undefined;
  do {
    const response = await client.send(
      new DescribeListenersCommand({
        LoadBalancerArn: loadBalancerArn,
        ...(marker && { Marker: marker }),
      })
    );
    found.push(...(response.Listeners ?? []));
    marker = response.NextMarker;
  } while (marker);
  return found;
}

export class LoadBalancerContextProvider implements ContextProvider {
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const query = loadBalancerQuery(props);
    if (!query.loadBalancerArn && !query.loadBalancerTags) {
      throw new Error('Load balancer lookup: specify loadBalancerArn or loadBalancerTags');
    }

    const client = new ElasticLoadBalancingV2Client({
      ...lookupClientConfig(props, this.awsConfig, credentials),
    });
    try {
      const lb = await findOneLoadBalancer(client, query);
      return {
        loadBalancerArn: lb.LoadBalancerArn,
        loadBalancerCanonicalHostedZoneId: lb.CanonicalHostedZoneId,
        loadBalancerDnsName: lb.DNSName,
        vpcId: lb.VpcId,
        securityGroupIds: lb.SecurityGroups ?? [],
        ipAddressType: lb.IpAddressType === 'ipv4' ? 'ipv4' : 'dualstack',
      };
    } finally {
      client.destroy();
    }
  }
}

export class LoadBalancerListenerContextProvider implements ContextProvider {
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const listenerArn = props['listenerArn'] as string | undefined;
    const listenerPort = props['listenerPort'] as number | undefined;
    const listenerProtocol = props['listenerProtocol'] as string | undefined;
    const query = loadBalancerQuery(props);
    if (!listenerArn && !query.loadBalancerArn && !query.loadBalancerTags) {
      throw new Error(
        'Load balancer listener lookup: specify listenerArn, loadBalancerArn or loadBalancerTags'
      );
    }

    const client = new ElasticLoadBalancingV2Client({
      ...lookupClientConfig(props, this.awsConfig, credentials),
    });
    try {
      if (listenerArn) {
        const response = await client.send(
          new DescribeListenersCommand({ ListenerArns: [listenerArn] })
        );
        const listener = response.Listeners?.[0];
        if (!listener) throw new Error(`No load balancer listener found with ARN ${listenerArn}`);
        const lb = await findOneLoadBalancer(client, {
          ...query,
          loadBalancerArn: listener.LoadBalancerArn || query.loadBalancerArn,
        });
        return listenerContext(listener, lb);
      }

      const loadBalancers = await findLoadBalancers(client, query);
      const matches: { listener: Listener; lb: LoadBalancer }[] = [];
      for (const lb of loadBalancers) {
        for (const listener of await findListeners(client, lb.LoadBalancerArn!)) {
          if (listenerPort && listener.Port !== listenerPort) continue;
          if (listenerProtocol && listener.Protocol !== listenerProtocol) continue;
          matches.push({ listener, lb });
        }
      }

      const shown = shownQuery(query) + ` (port: ${listenerPort}, protocol: ${listenerProtocol})`;
      if (matches.length === 0) {
        throw new Error(
          loadBalancers.length === 0
            ? `No load balancer found for the listener lookup ${shown}`
            : `No load balancer listener found matching ${shown}`
        );
      }
      if (matches.length > 1) {
        throw new Error(
          `Multiple load balancer listeners found matching ${shown}: ` +
            `${matches.map((m) => m.listener.ListenerArn).join(', ')}. Use more specific criteria`
        );
      }
      return listenerContext(matches[0]!.listener, matches[0]!.lb);
    } finally {
      client.destroy();
    }
  }
}

function listenerContext(listener: Listener, lb: LoadBalancer): Record<string, unknown> {
  return {
    listenerArn: listener.ListenerArn,
    listenerPort: listener.Port,
    securityGroupIds: lb.SecurityGroups ?? [],
  };
}
