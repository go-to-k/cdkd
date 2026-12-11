/**
 * Pre-flight rule: a property block whose members are ALTERNATIVES — "declare
 * exactly one of" (a schema `oneOf` whose arms each `require` a member set) or
 * "declare at least one of" (`anyOf`), at ANY depth (issue
 * [#7942](https://github.com/go-to-k/cdkd/issues/7942)).
 *
 * The nested and at-least-one twin of {@link ./mutually-exclusive-properties},
 * which covers top-level "at most one" only. CloudFormation refuses a block that
 * matches no alternative; a provider that cannot build such a block used to drop
 * it and report success (`AWS::AutoScaling::AutoScalingGroup.LaunchTemplate`
 * with only `Version`), or forwarded it for the service to refuse after earlier
 * writes had landed. Same layer as {@link ./nested-required} and for the same
 * reason: pre-flight runs on every deploy, not only when the provider is called.
 *
 * cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * Every rule in {@link REQUIRED_ALTERNATIVES} was MEASURED. A schema `oneOf` is
 * not proof by itself: an `AWS::ElasticLoadBalancingV2::Listener` action's
 * `AuthenticateOidcConfig` declaring neither `anyOf` member passed early
 * validation. `tests/unit/provisioning/required-alternatives-coverage.test.ts`
 * holds every schema combinator of a registered type to this table or to its
 * unmeasured list, so a schema refresh adding one fails until it is measured.
 *
 * - "None": refused when NO arm can be satisfied. A member behind an unresolved
 *   intrinsic, or `null`, may still resolve to a value, so it counts as
 *   possibly present — every doubt passes.
 * - "Several": refused only for a rule whose two-arm case was measured
 *   (`refuseSeveral`), and only when two or more arms are satisfied by
 *   members with concrete values.
 * - A block that is absent, or is itself an unresolved intrinsic, is skipped,
 *   as is everything below an intrinsic on the path. Arrays are transparent.
 *
 * ## No override flag, by design
 *
 * The violation is in the TEMPLATE, CloudFormation rejects it too, and the
 * remedy (declare one alternative) is always available.
 *
 * cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { hasOwnKey } from '../utils/own-keys.js';

/** One block whose arms are alternatives. */
export interface RequiredAlternativesRule {
  /** Dotted path of the block, arrays transparent; `''` is the resource's own properties. */
  readonly path: string;
  /** Each arm lists the members that must ALL be present for it to match, sorted. */
  readonly arms: readonly (readonly string[])[];
  /** Two or more satisfied arms were measured to be refused too ("exactly one"). */
  readonly refuseSeveral: boolean;
}

/**
 * Measurement for every schema-derived row (#7942, 2026-12-10, us-west-2): a
 * CREATE change set per block, refused by early validation
 * (`AWS::EarlyValidation::PropertyValidation`) with "Required property [X] not
 * found" naming every arm for the none-case, and "2 subschemas matched instead
 * of one" or "Unsupported property [X]" for the two-arm case. A row with
 * `refuseSeveral: false` on a `oneOf` had an inconclusive two-arm probe.
 *
 * The AutoScalingGroup rows are not in the schema (its `LaunchTemplateSpecification`
 * says "not both" only in prose): a `{Version}`-only block was refused by
 * CloudFormation at UPDATE execution ("Exactly one of LaunchTemplateId and
 * LaunchTemplateName must be specified") at each path; the two-arm case was not
 * measured.
 *
 * Route53 RecordSet `GeoProximityLocation` sits under a definition the
 * registry schema declares but no property reaches (fixture section
 * `orphanRequiredAlternatives`, #7953). Measured 2026-12-10 in us-east-1, one
 * CREATE change set per case, none executed: `{Bias: 10}` was refused at early
 * validation naming all three arms ("Required property [AWSRegion] /
 * [LocalZoneGroup] / [Coordinates] not found"); `AWSRegion` + `LocalZoneGroup`
 * and `AWSRegion` + `Coordinates` were each refused there too (naming the
 * remaining arm), while `AWSRegion` alone and `LocalZoneGroup` alone were
 * `CREATE_COMPLETE`.
 *
 * cfn-verdict: required-alternatives (dated in scripts/cfn-verdicts.ts, #8006)
 */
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

/** One block matching no alternative, or (for a `refuseSeveral` rule) more than one. */
export interface RequiredAlternativesViolation {
  readonly resourceType: string;
  /** Where the block sits, array elements indexed (`Overrides[0].LaunchTemplateSpecification`); `''` = top level. */
  readonly path: string;
  readonly rule: RequiredAlternativesRule;
  /** `none`: no arm matches. `several`: these arms all match. */
  readonly kind: 'none' | 'several';
  /** For `several`, the arms that matched. */
  readonly matched: readonly (readonly string[])[];
}

/** A single-key `Ref` / `Fn::*` object: an intrinsic pre-flight cannot resolve. */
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

/** Check one block; `display` is its indexed path. */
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

/**
 * Find every block of this resource that violates a rule. `rules` defaults to
 * the type's {@link REQUIRED_ALTERNATIVES} row; tests pass their own.
 */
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

/** Render one violation as a per-resource error line. */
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
