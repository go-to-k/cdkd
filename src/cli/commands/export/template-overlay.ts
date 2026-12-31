import { isDeepStrictEqual } from 'node:util';
import { displayIdent, displaySafe, truncateCodePoints } from '../../../utils/display-safe.js';
import { type Tag as CfnTag } from '@aws-sdk/client-cloudformation';
import { getLogger } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { holdsJsonTextNode } from '../../../utils/json-text-mark.js';
import { type ImportPlanEntry } from './plan-types.js';
import {
  plainOrNotShown,
  quotedOrNotShown,
  rowIdent,
  secretImportIdentifierValues,
  showRecordValue,
} from './render.js';
import { maskSecretSegmentsDeep } from '../../../provisioning/secret-physical-id.js';
import {
  noEchoParametersOf,
  omittedFromPhase1,
  phase1ReferenceRefusalMessage,
  phase1SubstitutionsMessage,
  substitutePhase1References,
  type Phase1Substitution,
} from './phase1-references.js';

/**
 * CFn IMPORT rejects any resource lacking DeletionPolicy. Inject Delete (CFn's usual default), not
 * Retain.
 */
export function injectDeletionPolicyForImport(template: Record<string, unknown>): number {
  const resources = template['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return 0;
  }
  let injected = 0;
  for (const [, resource] of Object.entries(resources as Record<string, unknown>)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    const r = resource as Record<string, unknown>;
    if (r['DeletionPolicy'] === undefined) {
      r['DeletionPolicy'] = 'Delete';
      injected++;
    }
  }
  return injected;
}

export function filterTemplateForImport(
  template: Record<string, unknown>,
  plan: ImportPlanEntry[],
  warnOnRewrite = true,
  records: Record<string, unknown> | undefined
): Record<string, unknown> {
  const allow = new Map(plan.map((p) => [p.logicalId, p] as const));
  const original = template['Resources'] as Record<string, unknown>;
  const isOmitted = omittedFromPhase1(template, allow);
  const noEchoParameters = noEchoParametersOf(template);
  const filteredResources: Record<string, unknown> = {};
  const substituted: Phase1Substitution[] = [];
  for (const [logicalId, resource] of Object.entries(original)) {
    const entry = allow.get(logicalId);
    if (!entry) continue;
    filteredResources[logicalId] = withoutDependsOnOutside(
      overlayResourceIdentifierOnProperties(
        records === undefined
          ? resource
          : withPhase1References(
              logicalId,
              resource,
              records,
              isOmitted,
              noEchoParameters,
              substituted
            ),
        entry,
        warnOnRewrite
      ),
      allow
    );
  }
  if (warnOnRewrite && substituted.length > 0) {
    getLogger().info(phase1SubstitutionsMessage(substituted, 'Phase 1'));
  }

  const result: Record<string, unknown> = { ...template, Resources: filteredResources };

  // CFn IMPORT changesets reject Outputs; the phase-2 UPDATE restores them.
  delete result['Outputs'];

  return result;
}

function withPhase1References(
  logicalId: string,
  resource: unknown,
  records: Record<string, unknown>,
  isOmitted: (logicalId: string) => boolean,
  noEchoParameters: ReadonlySet<string>,
  substituted: Phase1Substitution[]
): unknown {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return resource;
  const r = resource as Record<string, unknown>;
  if (r['Properties'] === undefined) return resource;
  const outcome = substitutePhase1References(
    logicalId,
    r['Properties'],
    Object.hasOwn(records, logicalId) ? records[logicalId] : undefined,
    records,
    isOmitted,
    noEchoParameters
  );
  if (outcome.refusals.length > 0) {
    const resourceType = typeof r['Type'] === 'string' ? r['Type'] : '';
    throw new Error(
      phase1ReferenceRefusalMessage(outcome.refusals.map((x) => ({ ...x, resourceType })))
    );
  }
  if (outcome.substitutions.length === 0) return resource;
  substituted.push(...outcome.substitutions);
  return { ...r, Properties: outcome.value };
}

export function nestedRowWithPhase1References(
  template: Record<string, unknown>,
  logicalId: string,
  row: unknown,
  records: Record<string, unknown>,
  kept: { has(logicalId: string): boolean }
): unknown {
  const substituted: Phase1Substitution[] = [];
  const out = withPhase1References(
    logicalId,
    row,
    records,
    omittedFromPhase1(template, kept),
    noEchoParametersOf(template),
    substituted
  );
  if (substituted.length > 0) {
    getLogger().info(phase1SubstitutionsMessage(substituted, 'Phase 1B'));
  }
  return out;
}

/**
 * CFn IMPORT rejects DependsOn on absent resources. Never mutate the input: phase 2 submits it
 * whole.
 */
export function withoutDependsOnOutside(
  resource: unknown,
  kept: { has(logicalId: string): boolean }
): unknown {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return resource;
  const r = resource as Record<string, unknown>;
  const dependsOn = r['DependsOn'];
  if (dependsOn === undefined) return resource;
  const names = Array.isArray(dependsOn) ? dependsOn : [dependsOn];
  const remaining = names.filter((n) => typeof n !== 'string' || kept.has(n));
  if (remaining.length === names.length) return resource;
  const { DependsOn: _dropped, ...rest } = r;
  if (remaining.length === 0) return rest;
  return { ...rest, DependsOn: Array.isArray(dependsOn) ? remaining : remaining[0] };
}

/**
 * Override only a mismatched literal (CFn requires it to equal the identifier); adding absent
 * names forces REPLACE later.
 */
function overlayResourceIdentifierOnProperties(
  resource: unknown,
  entry: ImportPlanEntry,
  // The overlay runs more than once per export; only the first pass warns.
  warnOnRewrite = true
): unknown {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
    return resource;
  }
  const r = resource as Record<string, unknown>;
  const existingProperties = r['Properties'];
  const properties: Record<string, unknown> =
    existingProperties &&
    typeof existingProperties === 'object' &&
    !Array.isArray(existingProperties)
      ? { ...(existingProperties as Record<string, unknown>) }
      : {};
  // CFn rejects unknown or read-only keys in Properties, so overlay only the writable subset when
  // one is given.
  const overlay = entry.propertiesOverlay ?? entry.resourceIdentifier;
  for (const [field, value] of Object.entries(overlay)) {
    const current = properties[field];
    const kind = classifyOverlayCurrentValue(current);
    if (kind === 'intrinsic' || kind === 'absent') {
      continue;
    }
    if (kind === 'unrepresentable') {
      throw new Error(unrepresentableOverlayMessage(entry, field, current, value));
    }
    if (current !== value) {
      if (warnOnRewrite && typeof current !== 'string') {
        getLogger().warn(
          `${rowIdent(entry.logicalId)} (${rowIdent(entry.resourceType)}): rewriting ` +
            `the identifier property ${displayIdent(field)} from ` +
            `${describeOverlayValueShape(current)} to the scalar ${showRecordValue(value)} ` +
            `recorded in cdkd state. CloudFormation types this property as a string; the ` +
            `exported template will carry the scalar.`
        );
      }
      properties[field] = value;
    }
  }
  return { ...r, Properties: properties };
}

function refusalReason(current: unknown): string {
  if (Array.isArray(current) && current.length === 0) {
    return 'cdkd will not invent a scalar where the template declared no value';
  }
  const carriesIntrinsic =
    Array.isArray(current) &&
    current.some((e) => e !== null && typeof e === 'object' && !Array.isArray(e));
  return carriesIntrinsic
    ? 'cdkd will not rewrite it, because doing so would discard the intrinsic it carries'
    : 'cdkd will not replace a value it cannot represent as the scalar the schema declares';
}

export function unrepresentableOverlayMessage(
  entry: { logicalId: string; resourceType: string },
  field: string,
  current: unknown,
  value: string
): string {
  return (
    `${rowIdent(entry.logicalId)} (${rowIdent(entry.resourceType)}): the identifier ` +
    `property ${displayIdent(field)} is ` +
    `${describeOverlayValueShape(current)}, but CloudFormation types it as a string. ` +
    `${refusalReason(current)}. ` +
    `Declare ${displayIdent(field)} as the scalar ${showRecordValue(value)} (or drop the ` +
    `addPropertyOverride that ` +
    `made it a list) and re-run ${proseQuoted(cdkdRemedy('cdkd export'))}.`
  );
}

/**
 * Refuse during planning: --dry-run returns before the overlay, and nested stacks would fail after
 * partial imports.
 */
export function unrepresentableOverlayFields(
  resource: unknown,
  overlay: Record<string, string>
): { field: string; current: unknown; value: string }[] {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)) return [];
  const props = (resource as Record<string, unknown>)['Properties'];
  if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
  const bag = props as Record<string, unknown>;
  const out: { field: string; current: unknown; value: string }[] = [];
  for (const [field, value] of Object.entries(overlay)) {
    if (classifyOverlayCurrentValue(bag[field]) === 'unrepresentable') {
      out.push({ field, current: bag[field], value });
    }
  }
  return out;
}

function classifyOverlayCurrentValue(
  current: unknown
): 'absent' | 'intrinsic' | 'literal' | 'unrepresentable' {
  if (current === undefined) {
    return 'absent';
  }
  if (current === null) {
    // An explicit null is 'literal', not 'absent': treating it as absent would leave the null key
    // in the emitted template.
    return 'literal';
  }
  if (Array.isArray(current)) {
    if (current.length === 0) {
      return 'unrepresentable';
    }
    return current.every(
      (e) => typeof e === 'string' || typeof e === 'number' || typeof e === 'boolean'
    )
      ? 'literal'
      : 'unrepresentable';
  }
  if (typeof current === 'object') {
    return 'intrinsic';
  }
  return 'literal';
}

const OVERLAY_PREVIEW_MAX_CODE_POINTS = 120;

function boundedOverlayPreview(value: unknown): string {
  // JSON.stringify leaves C1, U+2028/2029 and bidi controls verbatim, so sanitize too.
  const { text, truncated } = truncateCodePoints(
    displaySafe(JSON.stringify(value)),
    OVERLAY_PREVIEW_MAX_CODE_POINTS
  );
  return truncated ? `${text}…` : text;
}

function describeOverlayValueShape(current: unknown): string {
  if (Array.isArray(current)) {
    if (current.length === 0) return 'an empty list';
    return `a ${current.length}-element list (${boundedOverlayPreview(current)})`;
  }
  if (current === null) return 'an explicit null';
  return `a ${typeof current} (${JSON.stringify(current)})`;
}

/** Phase 1 and phase 2 must apply the same overlay, or CFn may silently REPLACE imported resources. */
export function applyImportOverlayForPhase2(
  template: Record<string, unknown>,
  phase1Imports: ImportPlanEntry[]
): Record<string, unknown> {
  const result = JSON.parse(JSON.stringify(template)) as Record<string, unknown>;
  const resources = result['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return result;
  }
  const resourcesMap = resources as Record<string, unknown>;
  for (const entry of phase1Imports) {
    const r = resourcesMap[entry.logicalId];
    if (r !== undefined) {
      resourcesMap[entry.logicalId] = overlayResourceIdentifierOnProperties(r, entry, false);
    }
  }
  return result;
}

/**
 * Any phase-1 difference from the full template needs the UPDATE; CFn refuses a change set with no
 * changes.
 */
export function phase2UpdateNeeded(args: {
  template: Record<string, unknown>;
  phase1Imports: ImportPlanEntry[];
  records: Record<string, unknown>;
  phase2Count: number;
  adoptedRows?: readonly string[];
}): boolean {
  if (args.phase2Count > 0) return true;
  const imported = filterTemplateForImport(args.template, args.phase1Imports, false, args.records);
  injectDeletionPolicyForImport(imported);
  const full = applyImportOverlayForPhase2(args.template, args.phase1Imports);
  const resources = full['Resources'];
  if (resources && typeof resources === 'object') {
    for (const id of args.adoptedRows ?? []) delete (resources as Record<string, unknown>)[id];
  }
  return !isDeepStrictEqual(imported, full);
}

export interface CrossStackReference {
  consumerStackName: string;
  outputName: string;
  location: string;
}

export function crossStackRefLine(ref: CrossStackReference, exportingStackName: string): string {
  return (
    `  ${quotedOrNotShown(ref.consumerStackName)} → output ${quotedOrNotShown(ref.outputName)} ` +
    `of ${quotedOrNotShown(exportingStackName)} at ` +
    plainOrNotShown(ref.location)
  );
}

export function scanCrossStackReferences(
  stacks: Array<{ stackName: string; template: unknown }>,
  exportingStackName: string
): CrossStackReference[] {
  const refs: CrossStackReference[] = [];
  for (const stack of stacks) {
    if (stack.stackName === exportingStackName) continue;
    walkForGetStackOutput(stack.template, '', (ref) => {
      if (ref.stackName === exportingStackName) {
        refs.push({
          consumerStackName: stack.stackName,
          outputName: ref.outputName,
          location: ref.location,
        });
      }
    });
  }
  return refs;
}

function walkForGetStackOutput(
  node: unknown,
  jsonPath: string,
  emit: (ref: { stackName: string; outputName: string; location: string }) => void
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((item, i) => walkForGetStackOutput(item, `${jsonPath}[${i}]`, emit));
    return;
  }
  const obj = node as Record<string, unknown>;
  const intrinsic = obj['Fn::GetStackOutput'];
  if (intrinsic !== undefined) {
    if (intrinsic && typeof intrinsic === 'object' && !Array.isArray(intrinsic)) {
      const i = intrinsic as Record<string, unknown>;
      const stackName = typeof i['StackName'] === 'string' ? i['StackName'] : undefined;
      const outputName = typeof i['OutputName'] === 'string' ? i['OutputName'] : undefined;
      if (stackName && outputName) {
        emit({ stackName, outputName, location: jsonPath });
      }
    } else if (Array.isArray(intrinsic) && intrinsic.length === 2) {
      const arr = intrinsic as unknown[];
      const stackName = arr[0];
      const outputName = arr[1];
      if (typeof stackName === 'string' && typeof outputName === 'string') {
        emit({ stackName, outputName, location: jsonPath });
      }
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    walkForGetStackOutput(value, jsonPath ? `${jsonPath}.${key}` : key, emit);
  }
}

export function printPlan(plan: ImportPlanEntry[], cfnStackName: string): void {
  const logger = getLogger();
  logger.info('');
  logger.info(`Import plan for CloudFormation stack ${quotedOrNotShown(cfnStackName)}:`);
  const secrets = secretImportIdentifierValues(plan);
  for (const entry of plan) {
    // State physicalIds are unvalidated and print right above the destructive confirmation: keep
    // them escaped.
    const idStr = Object.entries(entry.resourceIdentifier)
      .map(([k, v]) => `${displayIdent(k)}=${showRecordValue(maskSecretSegmentsDeep(v, secrets))}`)
      .join(', ');
    logger.info(`  ${rowIdent(entry.logicalId)} (${rowIdent(entry.resourceType)}) ← ${idStr}`);
  }
  logger.info('');
}

export function getResourceFromTemplate(
  template: Record<string, unknown>,
  logicalId: string
): Record<string, unknown> | undefined {
  const resources = template['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return undefined;
  const r = (resources as Record<string, unknown>)[logicalId];
  if (!r || typeof r !== 'object' || Array.isArray(r)) return undefined;
  return r as Record<string, unknown>;
}

/**
 * CFn nested-stack import needs DeletionPolicy Retain and row Tags matching the child stack's
 * actual tags.
 */
export function injectRetainAndRewriteTemplateUrl(
  originalRow: Record<string, unknown>,
  newTemplateUrl: string,
  childActualTags?: ReadonlyArray<CfnTag>
): Record<string, unknown> {
  const cloned: Record<string, unknown> = { ...originalRow };
  cloned['DeletionPolicy'] = 'Retain';
  const existingProps = cloned['Properties'];
  const properties: Record<string, unknown> =
    existingProps && typeof existingProps === 'object' && !Array.isArray(existingProps)
      ? { ...(existingProps as Record<string, unknown>) }
      : {};
  properties['TemplateURL'] = newTemplateUrl;
  if (childActualTags && childActualTags.length > 0) {
    // CFn rejects user-supplied tags with the `aws:` prefix.
    const forwardable = childActualTags.filter(
      (t) => t.Key !== undefined && t.Value !== undefined && !t.Key.startsWith('aws:')
    );
    if (forwardable.length > 0) {
      properties['Tags'] = forwardable.map((t) => ({ Key: t.Key, Value: t.Value }));
    }
  }
  cloned['Properties'] = properties;
  return cloned;
}

/** CloudFormation does not escape the values cdkd's own expansion of `Fn::ToJsonString` left. */
export function refuseCdkdOnlyJsonText(template: unknown, stackName: string): void {
  const resources = (template as { Resources?: unknown } | undefined)?.Resources;
  const at = Object.entries({
    ...(resources as object | undefined),
    Outputs: (template as { Outputs?: unknown } | undefined)?.Outputs,
  }).find(([, value]) => holdsJsonTextNode(value))?.[0];
  if (at === undefined) return;
  throw new Error(
    `cdkd export: ${quotedOrNotShown(at)} of stack ${quotedOrNotShown(stackName)} uses ` +
      `Fn::ToJsonString over a value only the deploy knows. cdkd escapes that value itself, which ` +
      `CloudFormation would not do in the exported template. Pass a literal value from the parent ` +
      `stack, or build the document without Fn::ToJsonString, deploy, and export again.`
  );
}
