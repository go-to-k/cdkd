import type { TemplateResource } from '../types/resource.js';
import { injectiveKey } from '../state/record-keys.js';
import type { DeleteOrderingResource } from './implicit-delete-deps.js';

export interface DeleteDepEdge {
  before: string;
  after: string;
}

export type ResourceLike = Pick<TemplateResource, 'Type' | 'Properties'>;

export function extractLambdaVpcDeleteDeps(
  resources: Record<string, ResourceLike>
): DeleteDepEdge[] {
  const edges: DeleteDepEdge[] = [];
  const seen = new Set<string>();

  for (const [lambdaId, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::Lambda::Function') continue;

    const vpcConfig = (resource.Properties ?? {})['VpcConfig'];
    if (!isObject(vpcConfig)) continue;

    const targets = new Set<string>();
    collectRefIds(vpcConfig['SubnetIds'], targets);
    collectRefIds(vpcConfig['SecurityGroupIds'], targets);

    for (const targetId of targets) {
      if (targetId === lambdaId) continue;
      if (!Object.hasOwn(resources, targetId)) continue;
      // Encoded key: logical ids from state are unchecked, and a collision would silently drop an
      // edge.
      const key = injectiveKey(lambdaId, targetId);
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ before: lambdaId, after: targetId });
    }
  }

  return edges;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function collectRefIds(value: unknown, out: Set<string>): void {
  if (value === null || value === undefined) return;

  if (Array.isArray(value)) {
    for (const item of value) collectRefIds(item, out);
    return;
  }

  if (!isObject(value)) return;

  if (typeof value['Ref'] === 'string') {
    const ref = value['Ref'];
    if (!ref.startsWith('AWS::')) out.add(ref);
    return;
  }

  if (Array.isArray(value['Fn::GetAtt'])) {
    const arr = value['Fn::GetAtt'];
    if (typeof arr[0] === 'string') out.add(arr[0]);
    return;
  }
}

function namedIds(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) namedIds(item, out);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const ref: unknown = (value as Record<string, unknown>)['Ref'];
  if (typeof ref === 'string') out.add(ref);
  const getAtt: unknown = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') out.add(getAtt[0]);
}

export function lambdaVpcNames(resource: DeleteOrderingResource | undefined): ReadonlySet<string> {
  const named = new Set<string>();
  if (resource?.resourceType !== 'AWS::Lambda::Function') return named;
  const vpcConfig: unknown = resource.properties?.['VpcConfig'];
  if (typeof vpcConfig !== 'object' || vpcConfig === null || Array.isArray(vpcConfig)) return named;
  namedIds((vpcConfig as Record<string, unknown>)['SubnetIds'], named);
  namedIds((vpcConfig as Record<string, unknown>)['SecurityGroupIds'], named);
  return named;
}

export function namesVpcTarget(
  names: ReadonlySet<string>,
  targetId: string,
  target: DeleteOrderingResource | undefined
): boolean {
  if (names.size === 0) return false;
  if (
    target?.resourceType !== 'AWS::EC2::Subnet' &&
    target?.resourceType !== 'AWS::EC2::SecurityGroup'
  ) {
    return false;
  }
  return (
    names.has(targetId) || (typeof target.physicalId === 'string' && names.has(target.physicalId))
  );
}
