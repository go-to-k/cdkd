/**
 * `UpdateAgentRuntime` is a full replace: omitting an empty struct clears the live setting. AWS
 * refuses CloudFormation's `RequestHeaderConfiguration: {}`.
 */

import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  emptyStructRefusal,
  refuseEmptyStruct,
} from '../../empty-struct-refusal.js';

const BATCH_8 = '#7683 batch 8';

const UNMEASURED = 'unmeasured: forwarded as {}, as CloudFormation sends it';

/** Tuples, not an object literal, so coverage generators do not read these as request members. */
const VERDICT_ROWS = [
  [
    'AgentRuntimeArtifact',
    {
      kind: 'forward',
      evidence: `${BATCH_8}: CFn and cdkd both refused ("AgentArtifact must have exactly one configuration")`,
    },
  ],
  [
    'AgentRuntimeArtifact.CodeConfiguration.Code',
    {
      kind: 'forward',
      evidence: `${BATCH_8}: CFn and cdkd both refused ("ZipConfiguration must have exactly one code property")`,
    },
  ],
  [
    'AuthorizerConfiguration',
    {
      kind: 'forward',
      evidence: `${BATCH_8}: CFn and cdkd both refused ("AuthorizerConfiguration must have exactly one configuration")`,
    },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.AllowedWorkloadConfiguration',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.CertificateConfigurations[]',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.CustomClaims[].AuthorizingClaimMatchValue.ClaimMatchValue',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint.ManagedVpcResource.Tags',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'CapacityProviderConfiguration.OperatingSystemConfiguration',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'CapacityProviderConfiguration.OperatingSystemConfiguration.Linux',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'EnvironmentVariables',
    {
      kind: 'forward',
      evidence:
        '#7921 API probe (us-west-2): UpdateAgentRuntime accepted {} and left no environment variables',
    },
  ],
  [
    'FilesystemConfigurations[]',
    {
      kind: 'forward',
      evidence: `${BATCH_8}: CFn and cdkd both refused ("Each filesystemConfigurations entry must specify exactly one of ...")`,
    },
  ],
  [
    'HooksConfiguration',
    {
      kind: 'omitted',
      evidence: `${BATCH_8}: CFn's {} and cdkd's omission both leave no hooksConfiguration`,
    },
  ],
  [
    'HooksConfiguration.Build',
    { kind: 'forward', evidence: `${BATCH_8}: CFn and cdkd both leave no hooksConfiguration` },
  ],
  [
    'LifecycleConfiguration',
    {
      kind: 'omitted',
      evidence:
        '#7921 API probe (us-west-2): UpdateAgentRuntime with {} resets 900 / 28800, as omitting it does; the CDK L2 renders {} by default',
    },
  ],
  [
    'RequestHeaderConfiguration',
    {
      kind: 'refuse',
      members: ['RequestHeaderAllowlist'],
      objectMembers: [],
      evidence: `${BATCH_8} and #7921: CFn refused the update, cdkd cleared the live allowlist`,
      cfnRefusal:
        'AgentCore answers "requestHeaderAllowlist must be provided when requestHeaderConfiguration is specified"',
      remedy: 'keep RequestHeaderAllowlist, or remove RequestHeaderConfiguration',
    },
  ],
  [
    'Tags',
    {
      kind: 'omitted',
      evidence:
        'unmeasured: an empty tag map declares no tags, so create sends none and update untags every live key, as CloudFormation leaves the runtime untagged',
    },
  ],
] as const satisfies ReadonlyArray<readonly [string, EmptyStructVerdict]>;

export type AgentCoreRuntimeEmptyStruct = (typeof VERDICT_ROWS)[number][0];

// cfn-verdict: empty-struct-agentcore-runtime (dated in scripts/cfn-verdicts.ts, #8006)
export const AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS: ReadonlyMap<
  AgentCoreRuntimeEmptyStruct,
  EmptyStructVerdict
> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [AgentCoreRuntimeEmptyStruct, EmptyStructVerdict] => [
    struct,
    verdict,
  ])
);

const RUNTIME_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::BedrockAgentCore::Runtime',
  verdicts: AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS,
  consequence:
    'leave the struct out instead, which on an update clears the live setting (UpdateAgentRuntime replaces the whole configuration)',
  replayOutcome: 'leaves the struct out, so an update clears the live setting',
};

/**
 * `readback` (drift --revert): `readCurrentState` writes `{}` for an unset
 * `RequestHeaderConfiguration`, so `{}` means unset there.
 */
export type RuntimeBagSource = 'template' | 'replay' | 'readback';

export function refuseEmptyRuntimeStructs(
  properties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string | undefined,
  source: RuntimeBagSource,
  warn: (message: string) => void
): void {
  if (source === 'readback') return;
  for (const [struct, verdict] of VERDICT_ROWS) {
    if (verdict.kind !== 'refuse') continue;
    const value = properties[struct];
    if (value == null) continue;
    if (source === 'replay') {
      refuseEmptyStruct(RUNTIME_POLICY, struct, value, struct, (message) =>
        warn(`BedrockAgentCore Runtime ${logicalId}: ${message}`)
      );
      continue;
    }
    const refusal = emptyStructRefusal(RUNTIME_POLICY, struct, value, struct);
    if (refusal !== undefined) {
      const operation = physicalId === undefined ? 'create' : 'update';
      throw new ProvisioningError(
        `Cannot ${operation} BedrockAgentCore Runtime ${logicalId}: ${refusal}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
  }
}

export function runtimeBagSource(
  context: { replayingState?: boolean; desiredFromAwsReadback?: boolean } | undefined
): RuntimeBagSource {
  if (context?.desiredFromAwsReadback === true) return 'readback';
  return context?.replayingState === true ? 'replay' : 'template';
}
