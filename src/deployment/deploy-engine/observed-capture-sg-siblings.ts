import type { CloudFormationTemplate, ReadCurrentStateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { ObservedCaptureSiblingsDeps } from './observed-capture.js';

const RULE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EC2::SecurityGroupEgress',
]);

const IDENTITY_KEYS = [
  'IpProtocol',
  'FromPort',
  'ToPort',
  'CidrIp',
  'CidrIpv6',
  'SourceSecurityGroupId',
  'SourceSecurityGroupName',
  'SourcePrefixListId',
  'DestinationSecurityGroupId',
  'DestinationPrefixListId',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function namesGroup(groupId: unknown, logicalId: string, physicalId: string): boolean {
  if (groupId === physicalId) return true;
  if (!isPlainRecord(groupId)) return false;
  if (groupId['Ref'] === logicalId) return true;
  const getAtt = groupId['Fn::GetAtt'];
  return Array.isArray(getAtt) && getAtt[0] === logicalId && getAtt[1] === 'GroupId';
}

export async function buildSgRuleCaptureSiblings(
  deps: ObservedCaptureSiblingsDeps,
  capturedLogicalId: string,
  capturedPhysicalId: string,
  template: CloudFormationTemplate | undefined,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>
): Promise<ReadCurrentStateContext | undefined> {
  const siblings: NonNullable<ReadCurrentStateContext['siblings']> = {};
  for (const [lid, rec] of Object.entries(stateResources)) {
    if (lid === capturedLogicalId || !RULE_TYPES.has(rec?.resourceType)) continue;
    if (!isPlainRecord(rec.properties) || rec.properties['GroupId'] !== capturedPhysicalId)
      continue;
    siblings[lid] = { resourceType: rec.resourceType, properties: rec.properties };
  }

  let resolverContext: ReturnType<ObservedCaptureSiblingsDeps['buildResolverContext']> | undefined;
  for (const [lid, res] of Object.entries(template?.Resources ?? {})) {
    if (lid === capturedLogicalId || !RULE_TYPES.has(res.Type)) continue;
    if (
      conditions !== undefined &&
      res.Condition !== undefined &&
      conditions[res.Condition] === false
    ) {
      continue;
    }
    const props = res.Properties;
    if (
      !isPlainRecord(props) ||
      !namesGroup(props['GroupId'], capturedLogicalId, capturedPhysicalId)
    ) {
      continue;
    }
    resolverContext ??= deps.buildResolverContext(
      {
        template: template!,
        resources: stateResources,
        ...(parameterValues && { parameters: parameterValues }),
        ...(conditions && { conditions }),
      },
      stackName
    );
    let resolved: unknown;
    try {
      // Resolve only identity keys: `Description` may hold a secret reference that must not be
      // fetched.
      const identity = Object.fromEntries(
        IDENTITY_KEYS.filter((key) => props[key] !== undefined).map((key) => [key, props[key]])
      );
      resolved = await deps.resolver.resolve(identity, resolverContext);
    } catch {
      continue;
    }
    if (!isPlainRecord(resolved)) continue;
    // The recorded rule keeps its own key: it stays live until this deploy's operation on it runs.
    const key = siblings[lid] === undefined ? lid : `${lid}#template`;
    siblings[key] = {
      resourceType: res.Type,
      properties: { ...resolved, GroupId: capturedPhysicalId },
    };
  }
  return Object.keys(siblings).length > 0 ? { siblings } : undefined;
}
