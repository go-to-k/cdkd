import type { ELBv2Provider } from '../elbv2-provider.js';
import {
  DescribeLoadBalancersCommand,
  type DescribeLoadBalancersCommandOutput,
  DescribeTargetGroupsCommand,
  type DescribeTargetGroupsCommandOutput,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { lookupEachName } from '../../name-lookup.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';
import {
  sentElbv2Name,
  explicitElbv2Name,
  onlyNamedMatch,
  loadBalancerAttributes,
  targetGroupAttributes,
} from './shared.js';

export function generatedCreateName(
  this: ELBv2Provider,
  resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  if (
    resourceType !== 'AWS::ElasticLoadBalancingV2::LoadBalancer' &&
    resourceType !== 'AWS::ElasticLoadBalancingV2::TargetGroup'
  ) {
    return undefined;
  }
  const declared = properties['Name'];
  if (declared !== undefined && declared !== null && declared !== '') return undefined;
  return sentElbv2Name(properties, logicalId);
}

export async function holderCreatedAt(
  this: ELBv2Provider,
  resourceType: string,
  physicalId: string
): Promise<number | undefined> {
  if (resourceType !== 'AWS::ElasticLoadBalancingV2::LoadBalancer') return undefined;
  const resp = await this.getClient().send(
    new DescribeLoadBalancersCommand({ LoadBalancerArns: [physicalId] })
  );
  const created = resp.LoadBalancers?.[0]?.CreatedTime;
  return created instanceof Date ? created.getTime() : undefined;
}

/**
 * One Describe per name: a `Names` batch fails if any is missing, and a region listing can omit
 * new resources.
 */
export async function lookupNames(
  this: ELBv2Provider,
  resourceType: string,
  names: readonly string[]
): Promise<Map<string, string>> {
  const lb = resourceType === 'AWS::ElasticLoadBalancingV2::LoadBalancer';
  if (!lb && resourceType !== 'AWS::ElasticLoadBalancingV2::TargetGroup') return new Map();
  const api = lb ? 'elbv2:DescribeLoadBalancers' : 'elbv2:DescribeTargetGroups';
  return lookupEachName(names, api, 3, async (name) => {
    try {
      if (lb) {
        const resp = await this.getClient().send(
          new DescribeLoadBalancersCommand({ Names: [name] })
        );
        return onlyNamedMatch(resp.LoadBalancers, (l) => l.LoadBalancerArn, 'load balancer').arn;
      }
      const resp = await this.getClient().send(new DescribeTargetGroupsCommand({ Names: [name] }));
      return onlyNamedMatch(resp.TargetGroups, (t) => t.TargetGroupArn, 'target group').arn;
    } catch (err) {
      const errName = (err as { name?: unknown }).name;
      if (
        errName === 'LoadBalancerNotFoundException' ||
        errName === 'TargetGroupNotFoundException'
      ) {
        return undefined;
      }
      throw err;
    }
  });
}

export async function importImpl(
  this: ELBv2Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.importLoadBalancer(input);
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      return this.importTargetGroup(input);
    case 'AWS::ElasticLoadBalancingV2::Listener':
      if (input.knownPhysicalId) {
        return { physicalId: input.knownPhysicalId, attributes: {} };
      }
      return null;
    default:
      return null;
  }
}

export async function importLoadBalancer(
  this: ELBv2Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeLoadBalancersCommand({ LoadBalancerArns: [input.knownPhysicalId] })
      );
      const lb = resp.LoadBalancers?.[0];
      return lb?.LoadBalancerArn
        ? {
            physicalId: lb.LoadBalancerArn,
            attributes: loadBalancerAttributes(lb, lb.LoadBalancerArn),
          }
        : null;
    } catch (err) {
      if (this.isNotFoundError(err)) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so it cannot match.
  const name = explicitElbv2Name(input);
  if (name === undefined) return null;
  let resp: DescribeLoadBalancersCommandOutput;
  try {
    resp = await this.getClient().send(new DescribeLoadBalancersCommand({ Names: [name] }));
  } catch (err) {
    // Match the error NAME only: a lookup that did not answer must never read as "name is free".
    if ((err as { name?: unknown }).name === 'LoadBalancerNotFoundException') return null;
    throw err;
  }
  const lb = onlyNamedMatch(resp.LoadBalancers, (l) => l.LoadBalancerArn, 'load balancer');
  return { physicalId: lb.arn, attributes: loadBalancerAttributes(lb.item, lb.arn) };
}

export async function importTargetGroup(
  this: ELBv2Provider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.getClient().send(
        new DescribeTargetGroupsCommand({ TargetGroupArns: [input.knownPhysicalId] })
      );
      const tg = resp.TargetGroups?.[0];
      return tg?.TargetGroupArn
        ? {
            physicalId: tg.TargetGroupArn,
            attributes: targetGroupAttributes(tg, tg.TargetGroupArn),
          }
        : null;
    } catch (err) {
      if (this.isNotFoundError(err)) return null;
      throw err;
    }
  }

  const name = explicitElbv2Name(input);
  if (name === undefined) return null;
  let resp: DescribeTargetGroupsCommandOutput;
  try {
    resp = await this.getClient().send(new DescribeTargetGroupsCommand({ Names: [name] }));
  } catch (err) {
    if ((err as { name?: unknown }).name === 'TargetGroupNotFoundException') return null;
    throw err;
  }
  const tg = onlyNamedMatch(resp.TargetGroups, (t) => t.TargetGroupArn, 'target group');
  return { physicalId: tg.arn, attributes: targetGroupAttributes(tg.item, tg.arn) };
}
