import { withoutUnmeasuredMoves } from '../../../analyzer/diff-calculator/unmeasured-moves.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import { childLostWithRecreatedParent } from '../../../deployment/child-of-recreated-parent.js';
import { displayIdent } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import {
  type CreateRouteOf,
  findUpdatePolicyReplacementRefusals,
  replacementCreateRoutesToCloudControl,
  replacementCreatesWithSdk,
} from '../../../deployment/deploy-engine/update-policy.js';
import { acceptedCreateOnlyDropsOf } from '../../../types/state.js';
import {
  findActionableSdkUnwired,
  findHandledUnwrittenCreateOnly,
  unwrittenCreateOnlyReplacement,
} from '../../../provisioning/property-coverage.js';
import { childTemplateLoader } from '../../../deployment/nested-output-templates.js';
import {
  numberSpellingRefusals,
  numberSpellingsOf,
  type NumberSpellings,
} from '../../../deployment/number-spelling-refusal.js';
import { withChildSpellings } from '../../../deployment/child-number-spellings.js';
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
import {
  withoutLiveHeldRemovals,
  type CcModelReader,
} from '../../../provisioning/cc-live-held-removals.js';
import { ccReadbackOmittedRemovalWarning } from '../../../provisioning/cc-readback-omitted-removals.js';
import {
  ccUpdateRefusedMemberBlockingReason,
  ccUpdateResentMemberWarning,
  findCcUpdateRefusedMembers,
} from '../../../provisioning/cc-update-refused-members.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import type { CcRouteUnavailableReason, ComputeStackDiffOptions } from './types.js';
import {
  findStatefulTemplateReplacementRefusals,
  planCannotSettle,
} from '../../../deployment/deploy-engine/deploy-flow/plan-checks.js';
import { findRefusedInPlaceUpdates } from '../../../deployment/refused-in-place-updates.js';
import {
  findCreateOnlyCredentialReads,
  findMaskedCrossStackReads,
  renderCreateOnlyCredentialReads,
  renderCredentialIdentityReads,
  renderMaskedCrossStackReads,
} from '../../../deployment/create-only-credential-reads.js';
import type { RedactedAttributeRead } from '../../../deployment/intrinsic-resolver/context/refusals.js';

export function deployRefusesPropertiesReason(logicalIds: readonly string[]): string {
  return (
    `${logicalIds.length} resource record(s) hold a 'properties' map that cannot be read. ` +
    `This preview repaired them to empty; 'cdkd deploy' refuses the record instead, so the ` +
    `deploy this previews will not start.`
  );
}

export function nestedStackTypeChangeReason(tc: NestedStackTypeChange): string {
  return (
    `${displayIdent(tc.logicalId)}: Type changes from ${displayIdent(tc.currentType)} to ` +
    `${displayIdent(tc.desiredType)}. cdkd does not replace a resource into or out of ` +
    `${NESTED_STACK_RESOURCE_TYPE}; give the new resource a different logical ` +
    `id, or remove it in one deploy and add its replacement in the next.`
  );
}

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

export async function findUnwrittenCreateOnlyRefusals(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  ccRouteUnavailableReason?: CcRouteUnavailableReason,
  scalarConversion?: DiffScalarConversion
): Promise<string[]> {
  const reasons: string[] = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    if (!Object.hasOwn(stateResources, logicalId)) continue;
    const record = stateResources[logicalId];
    if (record === undefined || record.provisionedBy === 'cc-api') continue;
    if (record.resourceType !== change.resourceType) continue;
    // No `lostWithParent` gate, unlike the engine: `deployRefusalWarnings` calls it uncertain.
    const propertyChanges = change.propertyChanges ?? [];
    const desired: Record<string, unknown> = { ...(change.desiredProperties ?? {}) };
    for (const pc of propertyChanges) desired[pc.path] = pc.newValue;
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
    const routeDriving = findActionableSdkUnwired(
      change.resourceType,
      desired,
      new Set<string>(),
      record.properties ?? {}
    ).map(({ property }) => property);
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

export const DEPLOY_REFUSES_OUTPUTS_REASON =
  `The 'outputs' bag cannot be read. This preview repaired it to empty; 'cdkd deploy' ` +
  `refuses the record instead, so the deploy this previews will not start.`;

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

export function conditionSettledIn(
  conditions: Readonly<Record<string, boolean>> | undefined,
  stillUnknown: readonly string[]
): (name: string) => boolean {
  return (name) =>
    conditions !== undefined && Object.hasOwn(conditions, name) && !stillUnknown.includes(name);
}

export interface ConditionScope {
  readonly stackName: string;
  readonly template: CloudFormationTemplate;
  readonly conditions: Readonly<Record<string, boolean>> | undefined;
  readonly stillUnknown: readonly string[];
}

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

export type KeyedRefusal = readonly [logicalId: string | undefined, reason: string];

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
 * A refusal on a row whose `Condition` is unsettled is only a warning: the deploy may prune that
 * row.
 */
export function previewUpdatePolicyRefusals(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  stackHasInstanceId: boolean,
  createRouteOf: CreateRouteOf | undefined,
  scope: ConditionScope
): { blocking: string[]; warnings: string[] } {
  const refused: KeyedRefusal[] = [];
  for (const [logicalId, change] of changes) {
    for (const reason of findUpdatePolicyReplacementRefusals(
      new Map([[logicalId, change]]),
      scope.template,
      stackHasInstanceId,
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

const recordedRoute =
  (createRouteOf: CreateRouteOf | undefined) =>
  (_logicalId: string, change: ResourceChange, record: ResourceState): boolean =>
    createRouteOf !== undefined &&
    createRouteOf({
      resourceType: change.resourceType,
      properties: change.desiredProperties ?? {},
      previousProperties: record.properties,
      provisionedBy: record.provisionedBy,
    }).provisionedBy !== 'sdk';

/** Removals the record alone would refuse, though Cloud Control returns the property now. */
export async function previewLiveHeldRemovals(
  changes: Map<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  createRouteOf: CreateRouteOf,
  readModel: CcModelReader,
  scope: Pick<ConditionScope, 'template' | 'stackName'>
): Promise<ReadonlySet<string>> {
  const routesToCloudControl = recordedRoute(createRouteOf);
  const recorded = findCcWriteOnlyRemovalRefusals({
    changes,
    template: scope.template,
    stackName: scope.stackName,
    createsWithSdk: replacementCreatesWithSdk(createRouteOf),
    stateResources,
    routesToCloudControl,
  });
  const kept = new Set(await withoutLiveHeldRemovals(recorded, stateResources, readModel));
  return new Set(recorded.filter((row) => !kept.has(row)).map(removalKey));
}

const removalKey = (row: { logicalId: string; property: string }): string =>
  JSON.stringify([row.logicalId, row.property]);

export function previewTypeAndServiceTokenRefusals(
  changes: Map<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  maskForLog: MaskerFn,
  createRouteOf?: CreateRouteOf,
  scope?: ConditionScope,
  liveHeldRemovals?: ReadonlySet<string>
): {
  blocking: string[];
  warnings: string[];
  /** The `warnings` about an update that a deploy makes without refusing it. */
  notes?: string[];
} {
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
  const routesToCloudControl = recordedRoute(createRouteOf);
  const createsWithSdk = createRouteOf && replacementCreatesWithSdk(createRouteOf);
  refused.push(
    ...findCcTopLevelRemovalRefusals({
      changes,
      stateResources,
      routesToCloudControl,
      template: scope?.template,
      stackName: scope?.stackName,
      createsWithSdk,
    }).map((refusal) => [refusal.logicalId, ccTopLevelRemovalBlockingReason(refusal)] as const)
  );
  const resentWarnings: string[] = [];
  if (createRouteOf !== undefined) {
    refused.push(
      ...findCcWriteOnlyRemovalRefusals({
        changes,
        template: scope?.template,
        stackName: scope?.stackName,
        createsWithSdk,
        stateResources,
        routesToCloudControl,
        onUnprovenReadbackOmission: (row) =>
          resentWarnings.push(
            ccReadbackOmittedRemovalWarning(row.logicalId, row.resourceType, row.property)
          ),
      })
        .filter((refusal) => liveHeldRemovals?.has(removalKey(refusal)) !== true)
        .map((refusal) => [refusal.logicalId, ccWriteOnlyRemovalBlockingReason(refusal)] as const)
    );
    const memberHits = findCcUpdateRefusedMembers({
      changes: withoutUnmeasuredMoves(changes),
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
  const { blocking, warnings } = partitionByCondition(refused, scope);
  return {
    blocking,
    warnings: [
      ...serviceTokens.deferred.map(deferredServiceTokenWarning),
      ...warnings,
      ...resentWarnings,
    ],
    ...(resentWarnings.length > 0 && { notes: resentWarnings }),
  };
}

export const STATEFUL_REFUSAL_LEAD_IN =
  'cdkd deploy refuses this stateful replacement at its plan, before any change; ' +
  'the refusal says what lifts it:';

const MASKED_CROSS_STACK_LEAD_IN =
  'cdkd deploy refuses this unless the same run creates the value again:';

/** Whether a resource, or one of its properties, rests on `conditions`, directly or by reference. */
function undecidedIn(
  template: CloudFormationTemplate,
  conditions: ReadonlySet<string>
): {
  resource: (logicalId: string) => boolean;
  property: (logicalId: string, property: string) => boolean;
} {
  if (conditions.size === 0) return { resource: () => false, property: () => false };
  const under = new Set<string>();
  const usesCondition = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(usesCondition);
    if (node === null || typeof node !== 'object') return false;
    return Object.entries(node).some(
      ([key, value]) =>
        (key === 'Fn::If' && Array.isArray(value) && conditions.has(String(value[0]))) ||
        usesCondition(value)
    );
  };
  const parser = new TemplateParser();
  const resources = Object.entries(template.Resources ?? {});
  for (const [id, resource] of resources) {
    if (conditions.has(resource.Condition ?? '') || usesCondition(resource.Properties)) {
      under.add(id);
    }
  }
  for (let size = -1; size !== under.size;) {
    size = under.size;
    for (const [id, resource] of resources) {
      if (under.has(id)) continue;
      if ([...parser.extractReferences(resource.Properties)].some((ref) => under.has(ref))) {
        under.add(id);
      }
    }
  }
  return {
    resource: (logicalId) => under.has(logicalId),
    property: (logicalId, property) => {
      const resource = template.Resources?.[logicalId];
      const value = resource?.Properties?.[property];
      return (
        conditions.has(resource?.Condition ?? '') ||
        usesCondition(value) ||
        [...parser.extractReferences(value)].some((ref) => under.has(ref))
      );
    },
  };
}

function changesUnderReplacedParent(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  template: CloudFormationTemplate
): Map<string, ResourceChange> {
  const replaced = new Set(
    [...changes]
      .filter(([, change]) => change.propertyChanges?.some((pc) => pc.requiresReplacement))
      .map(([logicalId]) => logicalId)
  );
  return new Map(
    [...changes].filter(
      ([logicalId, change]) =>
        childLostWithRecreatedParent({
          resourceType: change.resourceType,
          templateProperties: template.Resources?.[logicalId]?.Properties,
          recreatedUnderSameId: replaced,
          recordedTypeOf: (id) =>
            Object.hasOwn(stateResources, id) ? stateResources[id]?.resourceType : undefined,
        })?.mode === 'recreate'
    )
  );
}

/**
 * Warnings, not blocking: deploy flags lift some of these refusals, so a stack always deployed
 * with the flag would otherwise exit 3 on every diff.
 */
export async function deployRefusalWarnings(
  changes: ReadonlyMap<string, ResourceChange>,
  stateResources: Record<string, ResourceState>,
  options: {
    template: CloudFormationTemplate;
    stackName: string;
    createRouteOf?: CreateRouteOf | undefined;
    ccRouteUnavailableReason: CcRouteUnavailableReason | undefined;
    conditionSettled: (name: string) => boolean;
    scalarConversion?: DiffScalarConversion;
    stackRegion: string;
    replaceResources?: ReadonlySet<string>;
    knownConditions?: Readonly<Record<string, boolean>> | undefined;
    parameters?: Readonly<Record<string, unknown>> | undefined;
    resolveForRedactedReads?: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
    /** Collects the returned reasons that a deploy without flags may still not hit. */
    uncertain?: Set<string>;
    unsettledConditions?: ReadonlySet<string>;
  }
): Promise<string[]> {
  const reasons = await findUnwrittenCreateOnlyRefusals(
    changes,
    stateResources,
    options.ccRouteUnavailableReason,
    options.scalarConversion
  );
  const undecided = undecidedIn(options.template, options.unsettledConditions ?? new Set());
  const undecidedChanges = new Map(
    [...changes].filter(([id, { propertyChanges = [] }]) => {
      const replacing = propertyChanges.filter((pc) => pc.requiresReplacement);
      return replacing.length === 0
        ? undecided.resource(id)
        : replacing.every((pc) => undecided.property(id, pc.path.split('.')[0]!));
    })
  );
  if (options.uncertain !== undefined && reasons.length > 0) {
    for (const reason of await findUnwrittenCreateOnlyRefusals(
      new Map([
        ...changesUnderReplacedParent(changes, stateResources, options.template),
        ...undecidedChanges,
      ]),
      stateResources,
      options.ccRouteUnavailableReason,
      options.scalarConversion
    )) {
      options.uncertain.add(reason);
    }
  }
  const createsWithSdk = options.createRouteOf && replacementCreatesWithSdk(options.createRouteOf);
  const statefulRefusals = (of: ReadonlyMap<string, ResourceChange>): string[] =>
    findStatefulTemplateReplacementRefusals({
      changes: of,
      state: { resources: stateResources },
      template: options.template,
      stackName: options.stackName,
      createsWithSdk,
      stackRegion: options.stackRegion,
      replace: false,
      ...(options.replaceResources !== undefined && { exempt: options.replaceResources }),
    }).map((refusal) => `${STATEFUL_REFUSAL_LEAD_IN}\n${refusal}`);
  reasons.push(...statefulRefusals(changes));
  for (const reason of statefulRefusals(undecidedChanges)) options.uncertain?.add(reason);
  const settled = withoutUnmeasuredMoves(changes);
  for (const { logicalId, property, message } of await findRefusedInPlaceUpdates({
    changes: settled,
    stateResources,
    template: options.template,
    stackRegion: options.stackRegion,
    routesToCloudControl:
      options.createRouteOf === undefined
        ? (_logicalId, _change, record): boolean => record.provisionedBy === 'cc-api'
        : recordedRoute(options.createRouteOf),
    cannotSettle: planCannotSettle,
    replace: false,
    forceStatefulRecreation: false,
    ...(options.replaceResources !== undefined && { exempt: options.replaceResources }),
  })) {
    reasons.push(message);
    if (undecided.property(logicalId, property)) options.uncertain?.add(message);
  }
  // The deploy leaves a reader of an unmeasured attribute as it is instead of refusing it.
  const credentialFindings = await findCreateOnlyCredentialReads({
    changes: settled,
    resources: stateResources,
    template: options.template,
    stackName: options.stackName,
    createsWithSdk,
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
  for (const [reads, render] of [
    [credentialFindings.identity, renderCredentialIdentityReads],
    [credentialFindings.unavailable, renderCreateOnlyCredentialReads],
  ] as const) {
    if (reads.length === 0) continue;
    const reason = render(reads);
    reasons.push(reason);
    if (reads.every(({ consumer, property }) => undecided.property(consumer, property)))
      options.uncertain?.add(reason);
  }
  if (options.resolveForRedactedReads !== undefined) {
    const crossStackReads = await findMaskedCrossStackReads({
      changes: settled,
      template: options.template,
      conditions: options.knownConditions,
      resolve: options.resolveForRedactedReads,
    });
    if (crossStackReads.length > 0) {
      const reason = `${MASKED_CROSS_STACK_LEAD_IN}\n${renderMaskedCrossStackReads(crossStackReads)}`;
      options.uncertain?.add(reason);
      reasons.push(reason);
    }
  }
  const { ccRouteUnavailableReason } = options;
  if (ccRouteUnavailableReason !== undefined) {
    const unroutable = (template: CloudFormationTemplate): string[] =>
      findUnroutableDropRefusals(
        template,
        stateResources,
        ccRouteUnavailableReason,
        options.conditionSettled
      );
    reasons.push(...unroutable(options.template));
    for (const reason of unroutable({
      ...options.template,
      Resources: Object.fromEntries(
        Object.entries(options.template.Resources ?? {}).filter(([id]) => undecided.resource(id))
      ),
    })) {
      options.uncertain?.add(reason);
    }
  }
  return reasons;
}

export const stackSpellings = (
  template: CloudFormationTemplate,
  givenTexts: ReadonlyMap<string, string | readonly string[]> | undefined,
  options: Pick<ComputeStackDiffOptions, 'inheritedInputs' | 'nestedTemplates'>,
  resources: Readonly<Record<string, ResourceState>>
): NumberSpellings =>
  withChildSpellings(
    numberSpellingsOf(
      givenTexts ?? new Map(),
      options.inheritedInputs?.numberRespellings,
      Object.keys(template.Parameters ?? {})
    ),
    template,
    childTemplateLoader(options.nestedTemplates),
    resources
  );

export const respellings = (
  stackName: string,
  { changes }: { changes: ReadonlyMap<string, ResourceChange> },
  template: CloudFormationTemplate,
  spellings: NumberSpellings,
  scope: ConditionScope
): ReturnType<typeof partitionByCondition> =>
  partitionByCondition(
    numberSpellingRefusals(stackName, changes, template.Resources ?? {}, spellings),
    scope
  );
