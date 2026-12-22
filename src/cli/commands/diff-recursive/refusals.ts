import { displayIdent } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import {
  type CreateRouteOf,
  findUpdatePolicyReplacementRefusals,
  replacementCreateRoutesToCloudControl,
} from '../../../deployment/deploy-engine/update-policy.js';
import { acceptedCreateOnlyDropsOf } from '../../../types/state.js';
import {
  findActionableSdkUnwired,
  findHandledUnwrittenCreateOnly,
  unwrittenCreateOnlyReplacement,
} from '../../../provisioning/property-coverage.js';
import { convertScalars, type DiffScalarConversion } from '../../../deployment/scalar-coerce.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  findNestedStackTypeChanges,
  type NestedStackTypeChange,
} from '../../../deployment/type-change-guard.js';
import {
  deferredServiceTokenWarning,
  findServiceTokenRefusals,
  serviceTokenBlockingReason,
} from '../../../deployment/custom-resource-service-token.js';
import {
  ccTopLevelRemovalBlockingReason,
  findCcTopLevelRemovalRefusals,
} from '../../../provisioning/cc-top-level-removals.js';
import {
  ccWriteOnlyRemovalBlockingReason,
  findCcWriteOnlyRemovalRefusals,
} from '../../../provisioning/cc-write-only-removals.js';
import { ccReadbackOmittedRemovalWarning } from '../../../provisioning/cc-readback-omitted-removals.js';
import {
  ccUpdateRefusedMemberBlockingReason,
  ccUpdateResentMemberWarning,
  findCcUpdateRefusedMembers,
} from '../../../provisioning/cc-update-refused-members.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { CcRouteUnavailableReason } from './types.js';
import { findStatefulTemplateReplacementRefusals } from '../../../deployment/deploy-engine/deploy-flow/plan-checks.js';
import {
  findCreateOnlyCredentialReads,
  findMaskedCrossStackReads,
  renderCreateOnlyCredentialReads,
  renderCredentialIdentityReads,
  renderMaskedCrossStackReads,
} from '../../../deployment/create-only-credential-reads.js';
import type { RedactedAttributeRead } from '../../../deployment/intrinsic-resolver/context/refusals.js';

/**
 * The reason a repaired `properties` map puts on the node's `blocking`
 * (go-to-k/cdkd#3335).
 *
 * `cdkd diff` REPAIRS this container and previews the record; `cdkd deploy`
 * REFUSES it inside `DiffCalculator.calculateDiff`, which both deploy paths
 * reach. So the preview is honest about the rows and wrong about what happens
 * next, and this is the sentence that says so.
 *
 * The ids are NOT re-rendered here: they have already been through
 * `malformedResourcePropertiesWarning`'s sanitizer in the warning printed
 * beside this, and the renderer strips control characters from every blocking
 * reason on the way out. The count is what this line adds — and the line does
 * not send the reader to that warning for the names, because the warning caps
 * at five before `and N more`, and under `--json` this reason ships in the
 * payload, where "above" has no referent.
 */
export function deployRefusesPropertiesReason(logicalIds: readonly string[]): string {
  return (
    `${logicalIds.length} resource record(s) hold a 'properties' map that cannot be read. ` +
    `This preview repaired them to empty; 'cdkd deploy' refuses the record instead, so the ` +
    `deploy this previews will not start.`
  );
}

/**
 * The reason one row of the deploy's nested-stack Type-change refusal
 * (`renderNestedStackTypeChangeRefusal`, go-to-k/cdkd#2668) puts on the node's
 * `blocking` (go-to-k/cdkd#3453). One line per row, since the renderer prints
 * each reason on one `!` line; the deploy's own message carries the longer
 * explanation. The id and both types are template- or state-chosen, so each
 * takes `displayIdent`, as the adoption refusals' fields do.
 */
export function nestedStackTypeChangeReason(tc: NestedStackTypeChange): string {
  return (
    `${displayIdent(tc.logicalId)}: Type changes from ${displayIdent(tc.currentType)} to ` +
    `${displayIdent(tc.desiredType)}. cdkd does not replace a resource into or out of ` +
    `${NESTED_STACK_RESOURCE_TYPE}; give the new resource a different logical ` +
    `id, or remove it in one deploy and add its replacement in the next.`
  );
}

/**
 * One warning per resource the flag-less `cdkd deploy` of this stack refuses
 * pre-flight because its template drives a Cloud Control route the type does
 * not have (`ProviderRegistry.reportSdkUnwiredDecisions`, issue #5600). Walks
 * what that check walks: every template resource but `AWS::CDK::Metadata`,
 * unchanged rows and `AWS::CloudFormation::Stack` included. A deploy skips a
 * nested stack whose row did not change, so the text says "of this stack". A
 * resource this diff kept over a condition it could not settle
 * (`conditionSettled`) may be pruned by the deploy, so its text is conditional.
 * Ids, types and property names are template-chosen, so each takes
 * `displayIdent`. Exported for its unit test.
 */
export function findUnroutableDropRefusals(
  template: CloudFormationTemplate,
  stateResources: Record<string, ResourceState>,
  ccRouteUnavailableReason: CcRouteUnavailableReason,
  conditionSettled: (name: string) => boolean = () => true
): string[] {
  const reasons: string[] = [];
  for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
    if (!resource || resource.Type === 'AWS::CDK::Metadata') continue;
    const reason = ccRouteUnavailableReason(resource.Type);
    if (reason === undefined) continue;
    const properties = findActionableSdkUnwired(
      resource.Type,
      resource.Properties,
      EMPTY_ALLOW_SET,
      Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId]?.properties : undefined
    ).map(({ property }) => property);
    if (properties.length === 0) continue;
    const keep = properties.map((p) => displayIdent(`${resource.Type}:${p}`)).join(',');
    const condition = resource.Condition;
    const hedge =
      typeof condition === 'string' && !conditionSettled(condition)
        ? `if condition ${displayIdent(condition)} holds, `
        : '';
    reasons.push(
      `${displayIdent(logicalId)} (${displayIdent(resource.Type)}): ${hedge}a deploy of this ` +
        `stack without --prefer-sdk-route refuses ${properties.map((p) => displayIdent(p)).join(', ')}, ` +
        `because the SDK provider does not handle ${properties.length === 1 ? 'it' : 'them'} ` +
        `and this type cannot fall back to Cloud Control API (${reason}). Remove ` +
        `${properties.length === 1 ? 'the property' : 'the properties'}, or deploy with ` +
        `--prefer-sdk-route ${keep}.`
    );
  }
  return reasons;
}

/**
 * One warning per row `cdkd deploy` refuses with
 * `CREATE_ONLY_DROP_NEEDS_REPLACEMENT` (issue #2790), decided by
 * `unwrittenCreateOnlyReplacement` — the engine's own predicate — with the
 * flag-less allow set this preview stands for. Ids and types are template- or
 * state-chosen, so each takes `displayIdent`; the property names come from the
 * record's evidence field, so they do too. Exported for its unit test.
 */
export async function findUnwrittenCreateOnlyRefusals(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  /** Omitted, every type counts as routable. See {@link CcRouteUnavailableReason}. */
  ccRouteUnavailableReason?: CcRouteUnavailableReason,
  /** go-to-k/cdkd#7896: the diff's scalar-conversion scope, so both sides read as it compared them. */
  scalarConversion?: DiffScalarConversion
): Promise<string[]> {
  const reasons: string[] = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (!Object.hasOwn(stateResources, logicalId)) continue;
    const record = stateResources[logicalId];
    if (record === undefined || record.provisionedBy === 'cc-api') continue;
    if (record.resourceType !== change.resourceType) continue;
    // `requiresReplacement` is read before the engine's ceiling lowering, and
    // `desired` is the raw template plus each change's new value, so a row the
    // engine would lower or resolve differently can go unwarned.
    // No `lostWithParent` gate, unlike the engine: no type a recreated
    // parent takes with it has a create-only SDK-unwired property TODAY (fenced in
    // tests/unit/deployment/accepted-create-only-drops.test.ts). Evidence on
    // such a type can still come from an earlier cdkd, written while a since
    // backfilled key was a drop (#5572); for that record this warning can name
    // a refusal the engine skips because the parent re-creates the child. It
    // is a warning, never a blocking reason, so that over-report costs no
    // exit code.
    const propertyChanges = change.propertyChanges ?? [];
    const desired: Record<string, unknown> = { ...(change.desiredProperties ?? {}) };
    for (const pc of propertyChanges) desired[pc.path] = pc.newValue;
    // go-to-k/cdkd#7896: both sides in the schema's scalar types, as the
    // diff compared them and as the deploy's refusal reads them.
    const keys = unwrittenCreateOnlyReplacement(
      change.resourceType,
      (
        await convertScalars(change.resourceType, record.properties ?? {}, {
          ...(scalarConversion?.secretCorpora && { secretCorpora: scalarConversion.secretCorpora }),
        })
      ).properties,
      (
        await convertScalars(change.resourceType, desired, {
          ...(scalarConversion?.secretCorpora && { secretCorpora: scalarConversion.secretCorpora }),
        })
      ).properties,
      new Set<string>(),
      acceptedCreateOnlyDropsOf(record),
      propertyChanges.filter((pc) => pc.requiresReplacement).map((pc) => pc.path)
    );
    if (keys.length === 0) continue;
    // The keep-dropping list the engine's refusal names: the route is per
    // RESOURCE, so the deploy stays on the SDK provider only with every
    // route-driving key allow-listed, not just the unwritten ones.
    const routeDriving = findActionableSdkUnwired(
      change.resourceType,
      desired,
      new Set<string>(),
      record.properties ?? {}
    ).map(({ property }) => property);
    // Issue #5572: keys the SDK provider now writes, which no flag keeps
    // dropped; the engine's refusal names the same subset.
    const nowWritten = findHandledUnwrittenCreateOnly(
      change.resourceType,
      record.properties ?? {},
      acceptedCreateOnlyDropsOf(record)
    ).filter((property) => keys.includes(property));
    const keepKeys = [...new Set([...keys, ...routeDriving])]
      .filter((property) => !nowWritten.includes(property))
      .sort((a, b) => a.localeCompare(b));
    const keep = keepKeys
      .map((property) => displayIdent(`${change.resourceType}:${property}`))
      .join(',');
    const one = keys.length === 1;
    // Issue #5600: a type with no Cloud Control route has no such opt-in, and
    // the pre-flight refusal, which `findUnroutableDropRefusals` words, comes
    // first and reads neither flag.
    const unroutable = ccRouteUnavailableReason?.(change.resourceType) !== undefined;
    if (nowWritten.length > 0) {
      reasons.push(
        `${displayIdent(logicalId)} (${displayIdent(change.resourceType)}): this previews a ` +
          `replacement that would apply create-only ${keys.map((k) => displayIdent(k)).join(', ')}, ` +
          `which the state record holds although the SDK provider that built the resource did ` +
          `not write ${one ? 'it' : 'them'}, so AWS does not. This cdkd version's SDK provider ` +
          `writes ${nowWritten.map((k) => displayIdent(k)).join(', ')}, so a deploy refuses it ` +
          `(CREATE_ONLY_DROP_NEEDS_REPLACEMENT) unless ` +
          `${
            !unroutable
              ? '--recreate-via-cc-api or --replace opts in, whatever --prefer-sdk-route names'
              : keepKeys.length > 0
                ? `--prefer-sdk-route ${keep} with the --replace flag opts in`
                : '--replace opts in'
          }; a deploy with ` +
          `${nowWritten.map((k) => displayIdent(k)).join(', ')} removed from the template` +
          (keepKeys.length > 0 ? ` and --prefer-sdk-route ${keep}` : '') +
          ` changes nothing.`
      );
      continue;
    }
    reasons.push(
      `${displayIdent(logicalId)} (${displayIdent(change.resourceType)}): this previews a ` +
        `replacement that would apply create-only ${keys.map((k) => displayIdent(k)).join(', ')}, ` +
        `which the state record holds although the SDK provider never wrote ` +
        `${one ? 'it' : 'them'}, so AWS does not. ` +
        (unroutable
          ? `A deploy passing --prefer-sdk-route ${keep} changes nothing.`
          : `A deploy without --prefer-sdk-route refuses it ` +
            `(CREATE_ONLY_DROP_NEEDS_REPLACEMENT) unless --recreate-via-cc-api or ` +
            `--replace opts in; a deploy passing --prefer-sdk-route ${keep} changes nothing.`)
    );
  }
  return reasons;
}

/**
 * The `outputs` twin of {@link deployRefusesPropertiesReason}, a constant
 * because the bag is refused as a whole and there is nothing to count.
 *
 * `refuseMalformedOutputs` in `DeployEngine` is what refuses it. This arm is
 * the one the issue could not drive end to end — a record whose template
 * declares no Outputs produces no delta at all, so before this the node had
 * nothing to report and `--fail` exited 0.
 */
export const DEPLOY_REFUSES_OUTPUTS_REASON =
  `The 'outputs' bag cannot be read. This preview repaired it to empty; 'cdkd deploy' ` +
  `refuses the record instead, so the deploy this previews will not start.`;

/*

 * The reasons for the containers this command DROPS rather than repairs in
 * place (go-to-k/cdkd#3512): the `resources` bag, a `resources` entry, the
 * `orphans` container and an `orphans` row. Each already puts an entry in one
 * of the node's three unreadable fields, which `--fail` counts; `cdkd deploy`
 * refuses the record over every one of them, so each ALSO carries a blocking
 * reason and exit 3 says so. The rule is the one go-to-k/cdkd#3335 set for the
 * two containers above: a container the deploy refuses is a reason, and
 * whatever unreadable entry it had stays — those fields still mean "dropped
 * from the diff", and exit 3 outranks `--fail` where both fire.
 *
 * Count-only, like {@link deployRefusesPropertiesReason}: the rows are named in
 * those fields and in the warning printed beside this.
 */
export const DEPLOY_REFUSES_RESOURCES_BAG_REASON =
  `The 'resources' map cannot be read. This preview read it as empty; 'cdkd deploy' ` +
  `refuses the record instead, so the deploy this previews will not start.`;

export function deployRefusesResourceEntriesReason(logicalIds: readonly string[]): string {
  return (
    `${logicalIds.length} resource record(s) in 'resources' cannot be read as resources. ` +
    `This preview dropped them; 'cdkd deploy' refuses the record instead, so the deploy ` +
    `this previews will not start.`
  );
}

export const DEPLOY_REFUSES_ORPHANS_CONTAINER_REASON =
  `The 'orphans' field is not a list. This preview read it as empty; 'cdkd deploy' ` +
  `refuses the record instead, so the deploy this previews will not start.`;

export function deployRefusesDroppedOrphanRowsReason(
  logicalIds: ReadonlyArray<string | null>
): string {
  return (
    `${logicalIds.length} rollback-orphan record(s) in 'orphans' cannot be read as resources. ` +
    `This preview dropped them; 'cdkd deploy' refuses the record instead, so the deploy ` +
    `this previews will not start.`
  );
}

export const EMPTY_ALLOW_SET: ReadonlySet<string> = new Set();

/**
 * Whether this diff settled a condition: evaluated (`conditions`) and not
 * among those it could not bind (`stillUnknown`). The deploy prunes by the
 * real value, so a row on an unsettled one may not be deployed at all.
 */
export function conditionSettledIn(
  conditions: Readonly<Record<string, boolean>> | undefined,
  stillUnknown: readonly string[]
): (name: string) => boolean {
  return (name) =>
    conditions !== undefined && Object.hasOwn(conditions, name) && !stillUnknown.includes(name);
}

/** Where the preview reads each row's `Condition`, and whether this diff settled it. */
export interface ConditionScope {
  readonly template: CloudFormationTemplate;
  /** This diff's evaluated conditions ({@link conditionSettledIn}). */
  readonly conditions: Readonly<Record<string, boolean>> | undefined;
  /** The conditions it could not bind. */
  readonly stillUnknown: readonly string[];
}

/**
 * The `Condition` of `logicalId`'s resource when this diff could not settle
 * it (go-to-k/cdkd#8152), else `undefined`. The deploy prunes such a row when
 * the condition is false, deleting or skipping the resource, so a refusal of
 * it is not certain.
 */
export function unsettledConditionOf(
  scope: ConditionScope | undefined,
  logicalId: string | undefined
): string | undefined {
  if (scope === undefined || logicalId === undefined) return undefined;
  const condition = Object.hasOwn(scope.template.Resources ?? {}, logicalId)
    ? scope.template.Resources?.[logicalId]?.Condition
    : undefined;
  if (typeof condition !== 'string') return undefined;
  return conditionSettledIn(scope.conditions, scope.stillUnknown)(condition)
    ? undefined
    : condition;
}

/** A refusal keyed by the logical id it refuses; `undefined` when it names no row. */
export type KeyedRefusal = readonly [logicalId: string | undefined, reason: string];

/**
 * The ONE partition every `cdkd diff` preview of a deploy refusal goes
 * through before it reaches a node's `blocking` (go-to-k/cdkd#8100,
 * #8152): a refusal of a row whose `Condition` this diff could not settle (an
 * unbindable parameter, a secret-fed condition) is a warning hedged on that
 * condition, since the deploy prunes the row when it is false; every other
 * refusal blocks (exit 3).
 */
export function partitionByCondition(
  refused: Iterable<KeyedRefusal>,
  scope: ConditionScope | undefined
): { blocking: string[]; warnings: string[] } {
  const blocking: string[] = [];
  const warnings: string[] = [];
  for (const [logicalId, reason] of refused) {
    const condition = unsettledConditionOf(scope, logicalId);
    if (condition === undefined) blocking.push(reason);
    else warnings.push(`If condition ${displayIdent(condition)} holds on deploy: ${reason}`);
  }
  return { blocking, warnings };
}

/**
 * go-to-k/cdkd#6437: `cdkd deploy --update-policy` refuses, at its plan, an
 * `AutoScalingReplacingUpdate` replacement it cannot make, so the preview
 * blocks on it; only a diff run with the flag marks such a replacement.
 * Through the deploy's own finder, one row at a time so each refusal keeps
 * its logical id for {@link partitionByCondition} (go-to-k/cdkd#8152).
 */
export function previewUpdatePolicyRefusals(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  stackHasInstanceId: boolean,
  createRouteOf: CreateRouteOf | undefined,
  /** The template the deploy reads each row's `UpdatePolicy` and `Condition` from. */
  scope: ConditionScope
): { blocking: string[]; warnings: string[] } {
  const refused: KeyedRefusal[] = [];
  for (const [logicalId, change] of changes) {
    for (const reason of findUpdatePolicyReplacementRefusals(
      new Map([[logicalId, change]]),
      scope.template,
      stackHasInstanceId,
      // The deploy's own route decision, through the same registry call.
      createRouteOf === undefined
        ? undefined
        : (id, row) =>
            replacementCreateRoutesToCloudControl(
              createRouteOf,
              row,
              stateResources[id]?.properties
            )
    )) {
      refused.push([logicalId, reason]);
    }
  }
  return partitionByCondition(refused, scope);
}

/**
 * The deploy's nested-stack Type-change refusal (go-to-k/cdkd#3453), its
 * ServiceToken refusal (go-to-k/cdkd#4749), its Cloud Control removal
 * refusal (go-to-k/cdkd#8037) and, with a route, its write-only removal refusal
 * (go-to-k/cdkd#8081) and its refused-member update refusal and warning
 * (go-to-k/cdkd#8140), through the SAME finders over the
 * same two inputs the engine hands them (this diff's `changes` and the state
 * after the orphan splice), so the preview cannot disagree with the deploy
 * about which rows it refuses (moved from `compute-stack-diff.ts`).
 *
 * The Type change blocks at every node, beside the adoption refusals: in a
 * CDK assembly a change to a child's template moves the parent row's
 * `TemplateURL` hash, so the deploy reaches the child engine where it runs.
 * The diff takes no `--recreate-via-*`, so it previews the flag-less deploy;
 * a ServiceToken row the preview cannot judge (the token reads a resource
 * this deploy replaces, or a value it could not resolve) is decided by the
 * deploy once resolved, so it is a warning (the caller masks and prints it).
 *
 * A refusal on a row whose `Condition` this diff could not settle (`scope`)
 * is a warning: the deploy prunes such a row when the condition is false.
 */
export function previewTypeAndServiceTokenRefusals(
  changes: Map<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  maskForLog: MaskerFn,
  /** Without the deploy's route decision, skip route-specific refusals. */
  createRouteOf?: CreateRouteOf,
  /** Where each row's `Condition` is read, and whether this diff settled it (#8100). */
  scope?: ConditionScope
): { blocking: string[]; warnings: string[] } {
  // [logicalId, reason] per refused row, partitioned by its condition below.
  const refused: Array<readonly [string, string]> = findNestedStackTypeChanges({
    changes,
    stateResources,
  }).map((tc) => [tc.logicalId, nestedStackTypeChangeReason(tc)] as const);
  const serviceTokens = findServiceTokenRefusals({ changes, stateResources });
  refused.push(
    ...serviceTokens.refused.map(
      (refusal) => [refusal.logicalId, serviceTokenBlockingReason(refusal, maskForLog)] as const
    )
  );
  const routesToCloudControl = (
    _logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ): boolean =>
    createRouteOf !== undefined &&
    createRouteOf({
      resourceType: change.resourceType,
      properties: change.desiredProperties ?? {},
      previousProperties: record.properties,
      provisionedBy: record.provisionedBy,
    }).provisionedBy !== 'sdk';
  // go-to-k/cdkd#8037: the deploy's plan-time refusal of a Cloud Control
  // removal AWS cannot apply. No flag lifts it, so it blocks.
  refused.push(
    ...findCcTopLevelRemovalRefusals({ changes, stateResources, routesToCloudControl }).map(
      (refusal) => [refusal.logicalId, ccTopLevelRemovalBlockingReason(refusal)] as const
    )
  );
  // The deploy's top-level required pre-flight (go-to-k/cdkd#8100), which
  // refuses such a removal before the Cloud Control table is read, is
  // previewed with the rest of its pre-flight (`preflight-refusals.ts`, #8796).
  // go-to-k/cdkd#8081: the deploy's plan-time refusal of a write-only removal
  // Cloud Control cannot send. No flag lifts it, so it blocks.
  // The in-place update's route, the record's sticky `provisionedBy` included.
  const resentWarnings: string[] = [];
  if (createRouteOf !== undefined) {
    refused.push(
      ...findCcWriteOnlyRemovalRefusals({
        changes,
        stateResources,
        routesToCloudControl,
        // go-to-k/cdkd#8171: the deploy warns on an unproven read-back omission.
        onUnprovenReadbackOmission: (row) =>
          resentWarnings.push(
            ccReadbackOmittedRemovalWarning(row.logicalId, row.resourceType, row.property)
          ),
      }).map((refusal) => [refusal.logicalId, ccWriteOnlyRemovalBlockingReason(refusal)] as const)
    );
    // go-to-k/cdkd#8140: the deploy's plan-time refusal of an update Cloud
    // Control cannot apply (no flag lifts it, so it blocks), and its warning
    // for a member every Cloud Control update re-sends.
    const memberHits = findCcUpdateRefusedMembers({
      changes,
      stateResources,
      routesToCloudControl,
    });
    refused.push(
      ...memberHits.refused.map(
        (hit) => [hit.logicalId, ccUpdateRefusedMemberBlockingReason(hit)] as const
      )
    );
    resentWarnings.push(...memberHits.resent.map(ccUpdateResentMemberWarning));
  }
  // A row whose `Condition` this diff could not settle is kept by the diff,
  // but the deploy prunes it when the condition is false: its refusal is a
  // warning, never blocking (#8100 review).
  const { blocking, warnings } = partitionByCondition(refused, scope);
  return {
    blocking,
    warnings: [
      ...serviceTokens.deferred.map(deferredServiceTokenWarning),
      ...warnings,
      ...resentWarnings,
    ],
  };
}

/**
 * The line `cdkd diff` prints above each stateful replacement refusal it
 * previews (go-to-k/cdkd#7963, #7089). It names no remedy (go-to-k/cdkd#8154):
 * the refusal below it names the one that applies, and that is
 * `--force-stateful-recreation` alone only in its plain arm. With a declared
 * name the replacement would reuse (#8122) or a name CloudFormation was
 * measured keeping (#7126), the flag alone cannot replace the resource, and a
 * protected resource needs its protection removed first (#2610). A line
 * saying the flag lifts the refusal contradicted those arms.
 */
export const STATEFUL_REFUSAL_LEAD_IN =
  'cdkd deploy refuses this stateful replacement at its plan, before any change; ' +
  'the refusal says what lifts it:';

/**
 * The deploy refusals `cdkd diff` reports as WARNINGS: the #2790 row
 * ({@link findUnwrittenCreateOnlyRefusals}) and, with a route predicate, the
 * pre-flight refusal of a route-driving key on a type with no Cloud Control
 * route (issue #5600), and the plan-time refusal of a stateful replacement the
 * template makes (go-to-k/cdkd#7963). Warnings, not blocking reasons: the
 * deploy refuses the second only without `--prefer-sdk-route` and the third
 * only without `--force-stateful-recreation`, so a stack always deployed WITH
 * the flag would otherwise exit 3 on every `cdkd diff`.
 */
export async function deployRefusalWarnings(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  options: {
    template: CloudFormationTemplate;
    ccRouteUnavailableReason: CcRouteUnavailableReason | undefined;
    conditionSettled: (name: string) => boolean;
    scalarConversion?: DiffScalarConversion;
    /** The stack's region, which the stateful refusal's protection note names. */
    stackRegion: string;
    /** The `--replace-resource` targets, whose stateful refusal is previewed with their plan. */
    replaceResources?: ReadonlySet<string>;
    /** The conditions this diff settled (go-to-k/cdkd#8832: an `Fn::If` follows its branch). */
    knownConditions?: Readonly<Record<string, boolean>> | undefined;
    /** The bound parameter values (an `Fn::GetAtt` attribute name given by a `Ref`). */
    parameters?: Readonly<Record<string, unknown>> | undefined;
    /**
     * Resolves `node` through this diff's resolver with `reads` as its
     * redacted-read bag, for the cross-stack preview (go-to-k/cdkd#8832).
     */
    resolveForRedactedReads?: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
  }
): Promise<string[]> {
  const reasons = await findUnwrittenCreateOnlyRefusals(
    changes,
    stateResources,
    options.ccRouteUnavailableReason,
    options.scalarConversion
  );
  // go-to-k/cdkd#7963: the deploy's plan-time stateful refusal. A warning, as
  // for a `--replace-resource` target: `cdkd diff` takes no
  // `--force-stateful-recreation`, which lifts its plain arm.
  for (const refusal of findStatefulTemplateReplacementRefusals({
    changes,
    state: { resources: stateResources },
    template: options.template,
    stackRegion: options.stackRegion,
    // `cdkd diff` takes no `--replace` (go-to-k/cdkd#8125).
    replace: false,
    ...(options.replaceResources !== undefined && { exempt: options.replaceResources }),
  })) {
    reasons.push(`${STATEFUL_REFUSAL_LEAD_IN}\n${refusal}`);
  }
  // go-to-k/cdkd#8832: the deploy refuses this plan before any AWS write. The
  // route is the record's and the template's, as the routing annotation reads
  // it (`routes.ts`): `cdkd diff` takes no `--pin-cc-api`.
  const credentialFindings = await findCreateOnlyCredentialReads({
    changes,
    resources: stateResources,
    template: options.template,
    conditions: options.knownConditions,
    parameters: options.parameters,
    routesToSdk: (logicalId) => {
      const record = Object.hasOwn(stateResources, logicalId)
        ? stateResources[logicalId]
        : undefined;
      const change = changes.get(logicalId);
      return (
        record !== undefined &&
        change !== undefined &&
        record.provisionedBy !== 'cc-api' &&
        findActionableSdkUnwired(
          change.resourceType,
          change.desiredProperties ?? {},
          EMPTY_ALLOW_SET,
          record.properties
        ).length === 0
      );
    },
  });
  if (credentialFindings.identity.length > 0) {
    reasons.push(renderCredentialIdentityReads(credentialFindings.identity));
  }
  if (credentialFindings.unavailable.length > 0) {
    reasons.push(renderCreateOnlyCredentialReads(credentialFindings.unavailable));
  }
  // Its cross-stack twin. A warning too: a producer this same `cdkd deploy`
  // run deploys again supplies the value, which this preview cannot tell.
  if (options.resolveForRedactedReads !== undefined) {
    const crossStackReads = await findMaskedCrossStackReads({
      changes,
      template: options.template,
      conditions: options.knownConditions,
      resolve: options.resolveForRedactedReads,
    });
    if (crossStackReads.length > 0) {
      reasons.push(
        `cdkd deploy refuses this unless the same run creates the value again:\n` +
          renderMaskedCrossStackReads(crossStackReads)
      );
    }
  }
  if (options.ccRouteUnavailableReason !== undefined) {
    reasons.push(
      ...findUnroutableDropRefusals(
        options.template,
        stateResources,
        options.ccRouteUnavailableReason,
        options.conditionSettled
      )
    );
  }
  return reasons;
}
