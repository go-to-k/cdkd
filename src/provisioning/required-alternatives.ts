/**
 * Refuse only what CloudFormation was measured to refuse; a schema `oneOf` alone is not proof, and
 * any doubt passes.
 * cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { hasOwnKey } from '../utils/own-keys.js';

export interface RequiredAlternativesRule {
  /** Dotted path, arrays transparent; `''` means the resource's own properties. */
  readonly path: string;
  readonly arms: readonly (readonly string[])[];
  readonly refuseSeveral: boolean;
}

/** cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006) */
export const REQUIRED_ALTERNATIVES: ReadonlyMap<string, readonly RequiredAlternativesRule[]> =
  new Map<string, readonly RequiredAlternativesRule[]>([
    [
      'AWS::AutoScaling::AutoScalingGroup',
      [
        {
          path: 'LaunchTemplate',
          arms: [['LaunchTemplateId'], ['LaunchTemplateName']],
          refuseSeveral: false,
        },
        {
          path: 'MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification',
          arms: [['LaunchTemplateId'], ['LaunchTemplateName']],
          refuseSeveral: false,
        },
        {
          path: 'MixedInstancesPolicy.LaunchTemplate.Overrides.LaunchTemplateSpecification',
          arms: [['LaunchTemplateId'], ['LaunchTemplateName']],
          refuseSeveral: false,
        },
      ],
    ],
    [
      'AWS::BedrockAgentCore::Evaluator',
      [
        {
          path: 'EvaluatorConfig',
          arms: [['CodeBased'], ['Derived'], ['LlmAsAJudge']],
          refuseSeveral: false,
        },
        {
          path: 'EvaluatorConfig.Derived.ModelConfig',
          arms: [['BedrockEvaluatorModelConfig'], ['ResponsesEvaluatorModelConfig']],
          refuseSeveral: true,
        },
        {
          path: 'EvaluatorConfig.LlmAsAJudge.ModelConfig',
          arms: [['BedrockEvaluatorModelConfig'], ['ResponsesEvaluatorModelConfig']],
          refuseSeveral: true,
        },
        {
          path: 'EvaluatorConfig.LlmAsAJudge.RatingScale',
          arms: [['Categorical'], ['MultiDimensional'], ['Numerical']],
          refuseSeveral: false,
        },
        {
          path: 'EvaluatorConfig.LlmAsAJudge.RatingScale.MultiDimensional.DimensionRatingScale',
          arms: [['Categorical'], ['Numerical']],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::BedrockAgentCore::Runtime',
      [
        {
          path: 'AuthorizerConfiguration.CustomJWTAuthorizer.CertificateConfigurations',
          arms: [['S3'], ['SecretsManager']],
          refuseSeveral: true,
        },
        {
          path: 'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint',
          arms: [['ManagedVpcResource'], ['SelfManagedLatticeResource']],
          refuseSeveral: true,
        },
        {
          path: 'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint',
          arms: [['ManagedVpcResource'], ['SelfManagedLatticeResource']],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::CloudWatch::Alarm',
      [
        {
          path: 'EvaluationWindow',
          arms: [['SlidingWindow'], ['WallClockWindow']],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::DynamoDB::GlobalTable',
      [
        {
          path: 'GlobalSecondaryIndexes.WarmThroughput',
          arms: [['ReadUnitsPerSecond'], ['WriteUnitsPerSecond']],
          refuseSeveral: false,
        },
        {
          path: 'Replicas.ReplicaStreamSpecification',
          arms: [['ResourcePolicy'], ['Tags']],
          refuseSeveral: false,
        },
        {
          path: 'WarmThroughput',
          arms: [['ReadUnitsPerSecond'], ['WriteUnitsPerSecond']],
          refuseSeveral: false,
        },
      ],
    ],
    [
      'AWS::DynamoDB::Table',
      [
        {
          path: 'GlobalSecondaryIndexes.WarmThroughput',
          arms: [['ReadUnitsPerSecond'], ['WriteUnitsPerSecond']],
          refuseSeveral: false,
        },
        {
          path: 'WarmThroughput',
          arms: [['ReadUnitsPerSecond'], ['WriteUnitsPerSecond']],
          refuseSeveral: false,
        },
      ],
    ],
    [
      'AWS::EC2::Instance',
      [
        {
          path: 'LaunchTemplate',
          arms: [
            ['LaunchTemplateId', 'Version'],
            ['LaunchTemplateName', 'Version'],
          ],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::Pipes::Pipe',
      [
        {
          path: 'SourceParameters.ActiveMQBrokerParameters.Credentials',
          arms: [['BasicAuth']],
          refuseSeveral: false,
        },
        {
          path: 'SourceParameters.ManagedStreamingKafkaParameters.Credentials',
          arms: [['ClientCertificateTlsAuth'], ['SaslScram512Auth']],
          refuseSeveral: true,
        },
        {
          path: 'SourceParameters.RabbitMQBrokerParameters.Credentials',
          arms: [['BasicAuth']],
          refuseSeveral: false,
        },
        {
          path: 'SourceParameters.SelfManagedKafkaParameters.Credentials',
          arms: [
            ['BasicAuth'],
            ['ClientCertificateTlsAuth'],
            ['SaslScram256Auth'],
            ['SaslScram512Auth'],
          ],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::Route53::RecordSet',
      [
        { path: '', arms: [['HostedZoneId'], ['HostedZoneName']], refuseSeveral: true },
        { path: 'GeoLocation', arms: [['ContinentCode'], ['CountryCode']], refuseSeveral: true },
        {
          path: 'GeoProximityLocation',
          arms: [['AWSRegion'], ['Coordinates'], ['LocalZoneGroup']],
          refuseSeveral: true,
        },
      ],
    ],
    [
      'AWS::S3::Bucket',
      [
        {
          path: 'LoggingConfiguration.TargetObjectKeyFormat',
          arms: [['PartitionedPrefix'], ['SimplePrefix']],
          refuseSeveral: true,
        },
      ],
    ],
  ]);

export interface RequiredAlternativesViolation {
  readonly resourceType: string;
  readonly path: string;
  readonly rule: RequiredAlternativesRule;
  readonly kind: 'none' | 'several';
  readonly matched: readonly (readonly string[])[];
}

function isUnresolvedIntrinsic(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function isConcreteObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isUnresolvedIntrinsic(value)
  );
}

function checkBlock(
  resourceType: string,
  rule: RequiredAlternativesRule,
  block: Record<string, unknown>,
  display: string,
  out: RequiredAlternativesViolation[]
): void {
  const possible = (member: string): boolean => hasOwnKey(block, member);
  const certain = (member: string): boolean =>
    hasOwnKey(block, member) && block[member] !== null && !isUnresolvedIntrinsic(block[member]);
  if (!rule.arms.some((arm) => arm.every(possible))) {
    out.push({ resourceType, path: display, rule, kind: 'none', matched: [] });
    return;
  }
  if (!rule.refuseSeveral) return;
  const matched = rule.arms.filter((arm) => arm.every(certain));
  if (matched.length >= 2) {
    out.push({ resourceType, path: display, rule, kind: 'several', matched });
  }
}

export function findRequiredAlternativesViolations(
  resourceType: string,
  templateProperties: Record<string, unknown> | undefined,
  rules: readonly RequiredAlternativesRule[] | undefined = REQUIRED_ALTERNATIVES.get(resourceType)
): RequiredAlternativesViolation[] {
  if (!rules || !isConcreteObject(templateProperties)) return [];
  const violations: RequiredAlternativesViolation[] = [];
  for (const rule of rules) {
    const segments = rule.path === '' ? [] : rule.path.split('.');
    const visit = (value: unknown, depth: number, display: string): void => {
      if (Array.isArray(value)) {
        value.forEach((element, i) => visit(element, depth, `${display}[${i}]`));
        return;
      }
      if (!isConcreteObject(value)) return;
      if (depth === segments.length) {
        checkBlock(resourceType, rule, value, display, violations);
        return;
      }
      const segment = segments[depth]!;
      if (!hasOwnKey(value, segment)) return;
      visit(value[segment], depth + 1, display ? `${display}.${segment}` : segment);
    };
    visit(templateProperties, 0, '');
  }
  return violations;
}

const spellArm = (arm: readonly string[]): string => arm.join(' + ');

export function buildRequiredAlternativesMessage(
  logicalId: string,
  violation: RequiredAlternativesViolation
): string {
  const where = violation.path === '' ? 'the resource' : violation.path;
  const alternatives = violation.rule.arms.map(spellArm).join(' / ');
  const head = `  - ${logicalId} (${violation.resourceType}): ${where}`;
  return violation.kind === 'none'
    ? `${head} declares none of the alternatives; declare one of: ${alternatives}`
    : `${head} declares ${violation.matched.map(spellArm).join(' and ')}; ` +
        `declare exactly one of: ${alternatives}`;
}
