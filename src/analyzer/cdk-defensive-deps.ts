import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';

/**
 * Keep this list narrow: only CDK's VPC route DependsOn is runtime-only, since the create APIs
 * accept a Pending Lambda.
 */
const DEFENSIVE_DEPENDS_ON_TYPE_PAIRS: ReadonlyArray<{
  fromType: string;
  toType: string;
}> = [
  { fromType: 'AWS::IAM::Role', toType: 'AWS::EC2::Route' },
  { fromType: 'AWS::IAM::Role', toType: 'AWS::EC2::SubnetRouteTableAssociation' },
  { fromType: 'AWS::IAM::Policy', toType: 'AWS::EC2::Route' },
  { fromType: 'AWS::IAM::Policy', toType: 'AWS::EC2::SubnetRouteTableAssociation' },

  { fromType: 'AWS::Lambda::Function', toType: 'AWS::EC2::Route' },
  { fromType: 'AWS::Lambda::Function', toType: 'AWS::EC2::SubnetRouteTableAssociation' },

  { fromType: 'AWS::Lambda::Url', toType: 'AWS::EC2::Route' },
  { fromType: 'AWS::Lambda::Url', toType: 'AWS::EC2::SubnetRouteTableAssociation' },

  { fromType: 'AWS::Lambda::EventSourceMapping', toType: 'AWS::EC2::Route' },
  {
    fromType: 'AWS::Lambda::EventSourceMapping',
    toType: 'AWS::EC2::SubnetRouteTableAssociation',
  },
];

export function defensiveDependsOnToSkip(
  resource: TemplateResource,
  template: CloudFormationTemplate
): Set<string> {
  const skip = new Set<string>();

  if (!resource.DependsOn) {
    return skip;
  }

  const dependsOn = Array.isArray(resource.DependsOn) ? resource.DependsOn : [resource.DependsOn];

  for (const dep of dependsOn) {
    if (typeof dep !== 'string') continue;
    const target = template.Resources[dep];
    if (!target) continue;
    const fromType = resource.Type;
    const toType = target.Type;
    if (!fromType || !toType) continue;
    const matched = DEFENSIVE_DEPENDS_ON_TYPE_PAIRS.some(
      (pair) => pair.fromType === fromType && pair.toType === toType
    );
    if (matched) {
      skip.add(dep);
    }
  }

  return skip;
}
