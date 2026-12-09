/**
 * What an EMPTY (`{}`) `AWS::BedrockAgentCore::Runtime` nested struct means,
 * per struct (go-to-k/cdkd#7921).
 *
 * `writeSharedRuntimeMembers` leaves an empty `RequestHeaderConfiguration`,
 * `HooksConfiguration` or `LifecycleConfiguration` out of the request, and
 * `UpdateAgentRuntime` is a full replace, so omission CLEARS the live
 * setting. CloudFormation forwards `RequestHeaderConfiguration: {}` and
 * AgentCore refuses it, so the template deployed with exit 0 under cdkd and
 * cleared the runtime's request-header allowlist. Every other struct is sent
 * as declared, `{}` included, so AgentCore answers it as it answers
 * CloudFormation.
 *
 * The population is every object struct of the type's schema with no
 * `required` member; a struct with one is refused before any call by
 * `nested-required.ts` (`AWS::BedrockAgentCore::Runtime` is in
 * `CFN_ENFORCED_TYPES`). `agentcore-runtime-empty-struct-verdicts-7921.test.ts`
 * derives that population from the schema fixture, requires one row here for
 * each struct, and drives `{}` through `create()` and `update()` for every
 * row, so a struct the schema adds later, or a builder that starts dropping
 * one, fails it.
 *
 * The verdict kinds and the refusal are shared with the other types
 * (`../../empty-struct-refusal.ts`). An `unmeasured` evidence marks a struct
 * no CloudFormation A/B has emptied: cdkd forwards it, so the API receives
 * what CloudFormation's request carries.
 */

import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  emptyStructRefusal,
  refuseEmptyStruct,
} from '../../empty-struct-refusal.js';

/** The go-to-k/cdkd#7683 batch-8 CloudFormation/cdkd A/B (us-west-2, 2026-12-09). */
const BATCH_8 = '#7683 batch 8';

const UNMEASURED = 'unmeasured: forwarded as {}, as CloudFormation sends it';

/**
 * Every object struct of `AWS::BedrockAgentCore::Runtime` whose schema
 * definition has no `required` member, by its schema path (`[]` marks a list
 * element). Tuples rather than an object literal, as the ECS table, so no
 * coverage generator reads them as request members.
 */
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
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource.Tags',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.SelfManagedLatticeResource',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint.ManagedVpcResource',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint.ManagedVpcResource.Tags',
    { kind: 'forward', evidence: UNMEASURED },
  ],
  [
    'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides[].PrivateEndpoint.SelfManagedLatticeResource',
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

/** A struct of {@link AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS}. */
export type AgentCoreRuntimeEmptyStruct = (typeof VERDICT_ROWS)[number][0];

/** Each struct's verdict. */
export const AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS: ReadonlyMap<
  AgentCoreRuntimeEmptyStruct,
  EmptyStructVerdict
> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [AgentCoreRuntimeEmptyStruct, EmptyStructVerdict] => [
    struct,
    verdict,
  ])
);

/** How a runtime refusal reads: `UpdateAgentRuntime` clears what the request leaves out. */
const RUNTIME_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::BedrockAgentCore::Runtime',
  verdicts: AGENTCORE_RUNTIME_EMPTY_STRUCT_VERDICTS,
  consequence:
    'leave the struct out instead, which on an update clears the live setting (UpdateAgentRuntime replaces the whole configuration)',
  replayOutcome: 'leaves the struct out, so an update clears the live setting',
};

/**
 * Where the bag came from:
 * - `template`: a template-path create or update; a refused struct throws
 *   before any AWS call.
 * - `replay`: a state record (`replayingState`); it warns and the builder
 *   sends what a pre-fix binary sent.
 * - `readback`: `drift --revert` (`desiredFromAwsReadback`). `readCurrentState`
 *   writes `{}` for an unset `RequestHeaderConfiguration`, so there `{}` means
 *   "unset": nothing is refused or warned, and the builder leaves it out.
 */
export type RuntimeBagSource = 'template' | 'replay' | 'readback';

/**
 * Refuse each top-level struct of a runtime bag whose verdict is `refuse`,
 * when it is declared but empty or not an object (`refuseEmptyStruct`).
 * Absent (`undefined` / `null`) is not refused: it is a removal.
 *
 * @param physicalId the runtime id on an update; `undefined` on a create.
 */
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
    // Top-level rows only: the verdict test fails on a nested refuse row.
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

/** An update's bag source, from its context. */
export function runtimeBagSource(
  context: { replayingState?: boolean; desiredFromAwsReadback?: boolean } | undefined
): RuntimeBagSource {
  if (context?.desiredFromAwsReadback === true) return 'readback';
  return context?.replayingState === true ? 'replay' : 'template';
}
