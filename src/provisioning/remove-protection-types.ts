import { ccProtectionRegistryTypes } from './cc-protection-properties.js';

export const SDK_REMOVE_PROTECTION_TYPES: readonly string[] = [
  'AWS::Logs::LogGroup',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBCluster',
  'AWS::DocDB::DBCluster',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::DynamoDB::Table',
  'AWS::DynamoDB::GlobalTable',
  'AWS::EC2::Instance',
  'AWS::Cognito::UserPool',
  'AWS::AutoScaling::AutoScalingGroup',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::EMR::Cluster',
];

export function removeProtectionTypes(): string[] {
  return [...SDK_REMOVE_PROTECTION_TYPES, ...ccProtectionRegistryTypes()];
}

export function removeProtectionTypeList(): string {
  const types = removeProtectionTypes();
  if (types.length < 2) return types.join('');
  return `${types.slice(0, -1).join(', ')}, and ${types[types.length - 1]!}`;
}
