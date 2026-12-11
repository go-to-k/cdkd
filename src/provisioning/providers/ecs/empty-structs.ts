/**
 * What an EMPTY (`{}`) `AWS::ECS::Service` nested struct means, per struct
 * (go-to-k/cdkd#7880).
 *
 * Most of the service's structs are converted by a key-case flip, which sends
 * a declared `{}` as `{}`, as CloudFormation does. `NetworkConfiguration` is
 * built by hand from its one member, so `NetworkConfiguration: {}` left the
 * struct out, and `UpdateService` keeps the live network configuration when it
 * is omitted. CloudFormation forwards the struct and ECS refuses it
 * ("AwsVpcConfig cannot be null"), so the template deployed with exit 0 under
 * cdkd and changed nothing, while the state recorded `{}`.
 *
 * The population is every object struct of the type's schema with no
 * `required` member; a struct with one is refused before any call by
 * `nested-required.ts` (`AWS::ECS::Service` is in `CFN_ENFORCED_TYPES`).
 * `ecs-service-empty-struct-verdicts-7880.test.ts` derives that population
 * from the schema fixture, requires one row here for each struct, and drives
 * `{}` through `create()` and `update()` for every row, so a struct the schema
 * adds later, or a converter that starts dropping one, fails it.
 *
 * The verdict kinds and the refusal are shared with the other types
 * (`../../empty-struct-refusal.ts`). An `unmeasured` evidence marks a struct no
 * CloudFormation A/B has emptied: cdkd forwards it, so the API receives what
 * CloudFormation's request carries.
 */

import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  emptyStructRefusal,
  refuseEmptyStruct,
} from '../../empty-struct-refusal.js';

/** The go-to-k/cdkd#7683 batch-7 CloudFormation/cdkd A/B (us-east-1, 2026-12-08). */
const BATCH_7 = '#7683 batch 7';

const UNMEASURED = 'unmeasured: forwarded as {}, as CloudFormation sends it';

/**
 * Every object struct of `AWS::ECS::Service` whose schema definition has no
 * `required` member, by its schema path (`[]` marks a list element). Tuples
 * rather than an object literal: `gen-nested-key-coverage.ts` reads the ECS
 * provider's object-literal keys as request members.
 */
const VERDICT_ROWS = [
  ['CapacityProviderStrategy[]', { kind: 'forward', evidence: UNMEASURED }],
  ['DeploymentConfiguration', { kind: 'forward', evidence: UNMEASURED }],
  ['DeploymentConfiguration.CanaryConfiguration', { kind: 'forward', evidence: UNMEASURED }],
  ['DeploymentConfiguration.EarlySuccessCriteria', { kind: 'forward', evidence: UNMEASURED }],
  [
    'DeploymentConfiguration.LifecycleHooks[].TimeoutConfiguration',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  ['DeploymentConfiguration.LinearConfiguration', { kind: 'forward', evidence: UNMEASURED }],
  [
    'DeploymentController',
    {
      kind: 'forward',
      evidence: `${BATCH_7}: CFn and cdkd both refused by ECS ("DeploymentController type can not be blank.")`,
    },
  ],
  [
    'GatewayConnectors[].DeregistrationDelay',
    { kind: 'forward', evidence: `${BATCH_7}: CFn and cdkd both end with no deregistrationDelay` },
  ],
  [
    'GatewayConnectors[].Filters',
    { kind: 'forward', evidence: `${BATCH_7}: CFn and cdkd both keep filters {}` },
  ],
  ['GatewayConnectors[].HealthCheck', { kind: 'forward', evidence: UNMEASURED }],
  ['GatewayConnectors[].HealthCheck.Matcher', { kind: 'forward', evidence: UNMEASURED }],
  ['LoadBalancers[]', { kind: 'forward', evidence: UNMEASURED }],
  [
    'NetworkConfiguration',
    {
      kind: 'refuse',
      members: ['AwsvpcConfiguration'],
      objectMembers: ['AwsvpcConfiguration'],
      evidence: `${BATCH_7} and #7880: CFn refused the update, cdkd kept the live subnets`,
      cfnRefusal: 'ECS answers "AwsVpcConfig cannot be null" on create and update',
      remedy: 'keep AwsvpcConfiguration, or remove NetworkConfiguration',
    },
  ],
  ['NetworkConfiguration.AwsvpcConfiguration', { kind: 'forward', evidence: UNMEASURED }],
  [
    'ServiceConnectConfiguration.ContainerConfigurations[]',
    {
      kind: 'forward',
      evidence: `${BATCH_7}: CFn (model validation) and cdkd (ECS) both refused, nothing changed`,
    },
  ],
  ['ServiceConnectConfiguration.LogConfiguration', { kind: 'forward', evidence: UNMEASURED }],
  [
    'ServiceConnectConfiguration.LogConfiguration.Options',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  ['ServiceConnectConfiguration.Services[].Timeout', { kind: 'forward', evidence: UNMEASURED }],
  [
    'ServiceConnectConfiguration.Services[].Tls.IssuerCertificateAuthority',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  ['ServiceRegistries[]', { kind: 'forward', evidence: UNMEASURED }],
  [
    'Tags[]',
    {
      kind: 'refusedByPreflight',
      evidence: '#3994: tag-list.ts refuses a tag with no string Key before any call',
    },
  ],
  [
    'VolumeConfigurations[].ManagedEBSVolume.TagSpecifications[].Tags[]',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  ['VpcLatticeConfigurations[].AdvancedConfiguration', { kind: 'forward', evidence: UNMEASURED }],
] as const satisfies ReadonlyArray<readonly [string, EmptyStructVerdict]>;

/** A struct of {@link ECS_SERVICE_EMPTY_STRUCT_VERDICTS}. */
export type EcsServiceEmptyStruct = (typeof VERDICT_ROWS)[number][0];

// cfn-verdict: empty-struct-ecs (dated in scripts/cfn-verdicts.ts, #8006)
/** Each struct's verdict. */
export const ECS_SERVICE_EMPTY_STRUCT_VERDICTS: ReadonlyMap<
  EcsServiceEmptyStruct,
  EmptyStructVerdict
> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [EcsServiceEmptyStruct, EmptyStructVerdict] => [
    struct,
    verdict,
  ])
);

/** How an ECS service refusal reads: `UpdateService` keeps what the request leaves out. */
const ECS_SERVICE_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::ECS::Service',
  verdicts: ECS_SERVICE_EMPTY_STRUCT_VERDICTS,
  consequence: 'leave the struct out instead, which on an update keeps the live setting',
  replayOutcome: 'leaves the struct out, so an update keeps the live setting',
};

/**
 * Refuse each top-level struct of a service bag whose verdict is `refuse`,
 * when it is declared but empty or not an object (`refuseEmptyStruct`).
 * Absent (`undefined` / `null`) is not refused: it is a removal.
 *
 * Without `onUnusable` (a template-path create or update) it returns the
 * first refusal, which the caller throws with the logical id before any AWS
 * call. With it (a state replay or `drift --revert`) it warns and returns
 * `undefined`, and the builders send what a pre-fix binary sent.
 */
export function emptyServiceStructRefusal(
  properties: Record<string, unknown>,
  onUnusable?: (message: string) => void
): string | undefined {
  for (const [struct, verdict] of VERDICT_ROWS) {
    if (verdict.kind !== 'refuse') continue;
    // Top-level rows only: a nested row would read the wrong key here and
    // needs the builder that walks to it, as the S3 rows have. The verdict
    // test fails on a nested refuse row.
    const value = properties[struct];
    if (value == null) continue;
    if (onUnusable) {
      refuseEmptyStruct(ECS_SERVICE_POLICY, struct, value, struct, onUnusable);
      continue;
    }
    const refusal = emptyStructRefusal(ECS_SERVICE_POLICY, struct, value, struct);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}
