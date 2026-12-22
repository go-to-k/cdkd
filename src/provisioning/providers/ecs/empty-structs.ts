import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  emptyStructRefusal,
  refuseEmptyStruct,
} from '../../empty-struct-refusal.js';

const BATCH_7 = '#7683 batch 7';

const UNMEASURED = 'unmeasured: forwarded as {}, as CloudFormation sends it';

/**
 * Keep tuples, not an object literal: gen-nested-key-coverage.ts reads object-literal keys as
 * request members.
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

export type EcsServiceEmptyStruct = (typeof VERDICT_ROWS)[number][0];

// cfn-verdict: empty-struct-ecs (dated in scripts/cfn-verdicts.ts, #8006)
export const ECS_SERVICE_EMPTY_STRUCT_VERDICTS: ReadonlyMap<
  EcsServiceEmptyStruct,
  EmptyStructVerdict
> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [EcsServiceEmptyStruct, EmptyStructVerdict] => [
    struct,
    verdict,
  ])
);

const ECS_SERVICE_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::ECS::Service',
  verdicts: ECS_SERVICE_EMPTY_STRUCT_VERDICTS,
  consequence: 'leave the struct out instead, which on an update keeps the live setting',
  replayOutcome: 'leaves the struct out, so an update keeps the live setting',
};

export function emptyServiceStructRefusal(
  properties: Record<string, unknown>,
  onUnusable?: (message: string) => void
): string | undefined {
  for (const [struct, verdict] of VERDICT_ROWS) {
    if (verdict.kind !== 'refuse') continue;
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
