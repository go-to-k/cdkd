import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { displaySafe, safeMsg, terminalSafe } from '../utils/display-safe.js';
import { CdkdError } from '../utils/error-handler.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  formatSecurityChanges,
  isScrutinizedProperty,
  SecurityChanges,
} from './security-changes.js';
import { pendingReferenceSides } from './security-diff-pending-refs.js';
import { shortConstructPath } from './destructive-changes.js';

export interface SecurityDiff {
  broadening: boolean;
  rendered: string;
  /** Grants that read a value only the deploy knows, as `<logical id> (<type>): <property>`. */
  notJudged?: readonly string[];
}

export interface MaskedChange {
  logicalId: string;
  resourceType: string;
  path: string;
}

export interface SecurityDiffTemplates {
  oldTemplate: { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
  newTemplate: { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
  maskedChanges: MaskedChange[];
}

function isSyntheticChange(pc: PropertyChange): boolean {
  return (
    pc.replacementPropagated === true ||
    pc.inPlacePropagated === true ||
    pc.noEchoPromoted === true ||
    pc.unsettled === true
  );
}

function withChanges(
  base: Record<string, unknown> | undefined,
  changes: readonly PropertyChange[],
  side: 'oldValue' | 'newValue',
  changing: ReadonlySet<string> | undefined
): Record<string, unknown> {
  const props: Record<string, unknown> = { ...(base ?? {}) };
  for (const pc of changes) {
    const value =
      changing !== undefined &&
      pc.newValueKnownAfterDeploy === true &&
      pc.newValueTemplate !== undefined
        ? pendingReferenceSides(pc.newValueTemplate, pc.newValue, pc.oldValue, changing)[side]
        : pc[side];
    if (value === undefined) delete props[pc.path];
    else props[pc.path] = value;
  }
  return props;
}

/**
 * Display copies (from the full plan) must never feed the verdict or secret check: an intrinsic
 * can hide a secret or a statement list.
 */
export function securityDiffTemplates(
  changes: Iterable<ResourceChange>,
  records: Readonly<Record<string, ResourceState>>,
  displayPlan?: readonly ResourceChange[]
): SecurityDiffTemplates {
  const oldResources: SecurityDiffTemplates['oldTemplate']['Resources'] = {};
  const newResources: SecurityDiffTemplates['newTemplate']['Resources'] = {};
  const maskedChanges: MaskedChange[] = [];
  const changing = displayPlan
    ? new Set(
        displayPlan
          .filter((c) => c.changeType === 'UPDATE' || c.changeType === 'CREATE')
          .map((c) => c.logicalId)
      )
    : undefined;
  for (const change of changes) {
    const id = change.logicalId;
    const record = Object.hasOwn(records, id) ? records[id] : undefined;
    switch (change.changeType) {
      case 'CREATE':
        newResources[id] = {
          Type: change.resourceType,
          Properties: { ...(change.desiredProperties ?? {}) },
        };
        break;
      case 'DELETE':
        oldResources[id] = {
          Type: record?.resourceType ?? change.resourceType,
          Properties: { ...(change.currentProperties ?? record?.properties ?? {}) },
        };
        break;
      case 'UPDATE': {
        const pcs = change.propertyChanges ?? [];
        const typeChange = pcs.find((pc) => pc.path === 'Type');
        const oldType = record?.resourceType ?? change.resourceType;
        if (typeChange !== undefined || oldType !== change.resourceType) {
          oldResources[id] = {
            Type: typeof typeChange?.oldValue === 'string' ? typeChange.oldValue : oldType,
            Properties: { ...(change.currentProperties ?? record?.properties ?? {}) },
          };
          newResources[id] = {
            Type: change.resourceType,
            Properties: { ...(change.desiredProperties ?? {}) },
          };
          break;
        }
        for (const pc of pcs) {
          if (pc.maskedExpressionChanged === true && !isSyntheticChange(pc)) {
            maskedChanges.push({ logicalId: id, resourceType: change.resourceType, path: pc.path });
          }
        }
        const real = pcs.filter(
          (pc) => !isSyntheticChange(pc) && pc.maskedExpressionChanged !== true
        );
        if (real.length === 0) break;
        const base = change.currentProperties ?? record?.properties;
        oldResources[id] = {
          Type: oldType,
          Properties: withChanges(base, real, 'oldValue', changing),
        };
        newResources[id] = {
          Type: change.resourceType,
          Properties: withChanges(base, real, 'newValue', changing),
        };
        break;
      }
      default:
        break;
    }
  }
  return {
    oldTemplate: { Resources: oldResources },
    newTemplate: { Resources: newResources },
    maskedChanges,
  };
}

export const PERMISSIONS_NO_LONGER_CANCEL =
  'After applying --allow-change, the remaining permission changes no longer cancel out.';

export type UndecidedValue = (value: unknown) => boolean;

const GRANTS_NOTHING: ReadonlySet<string> = new Set(['Description', 'Tags']);

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value === null || typeof value !== 'object') return value;
  return Object.entries(value)
    .filter(([key]) => !GRANTS_NOTHING.has(key))
    .map(([key, item]) => ({ [key]: key === 'Fn::Sub' ? item : withoutDescriptions(item) }));
}

/** A rule or statement inside an undecided `Fn::If` parses as no permission at all. */
export function undecidedChanges(
  newTemplate: SecurityDiffTemplates['newTemplate'],
  undecided: UndecidedValue | undefined
): MaskedChange[] {
  if (undecided === undefined) return [];
  return Object.entries(newTemplate.Resources).flatMap(([logicalId, resource]) =>
    Object.entries(resource.Properties)
      .filter(
        ([path, value]) =>
          isScrutinizedProperty(resource.Type, path) &&
          !GRANTS_NOTHING.has(path) &&
          undecided(withoutDescriptions(value))
      )
      .map(([path]) => ({ logicalId, resourceType: resource.Type, path }))
  );
}

function classify(
  { oldTemplate, newTemplate, maskedChanges }: SecurityDiffTemplates,
  undecidedValue?: UndecidedValue
) {
  const undecided = undecidedChanges(newTemplate, undecidedValue);
  const unjudged = maskedChanges.filter((c) => isScrutinizedProperty(c.resourceType, c.path));
  const diff = new SecurityChanges(structuredClone(oldTemplate), structuredClone(newTemplate));
  return {
    diff,
    unjudged,
    undecided,
    broadening: diff.permissionsBroadened || unjudged.length > 0 || undecided.length > 0,
  };
}

/** Fails closed: what cannot be classified may broaden. */
export function mayBroaden(
  templates: SecurityDiffTemplates,
  undecidedValue?: UndecidedValue
): boolean {
  try {
    return classify(templates, undecidedValue).broadening;
  } catch {
    return true;
  }
}

/** Never render pre-approved values here. */
export function permissionsCancelInPlan(
  planned: readonly ResourceChange[],
  records: Readonly<Record<string, ResourceState>>
): boolean {
  try {
    return !classify(securityDiffTemplates(planned, records)).broadening;
  } catch {
    return false;
  }
}

/**
 * Mask secrets in values before rendering: a wrapped table can split a secret past a text mask.
 * Failure to compute throws.
 */
export async function diffSecurity(args: {
  stackName: string;
  changes: Iterable<ResourceChange>;
  fullPlan?: readonly ResourceChange[];
  records: Readonly<Record<string, ResourceState>>;
  template?: CloudFormationTemplate | undefined;
  secretMask?: (() => (text: string) => string) | undefined;
  /** Whether a new value holds an `Fn::If` only the deploy decides. */
  undecidedValue?: UndecidedValue | undefined;
  /** Whether an unresolved new value holds a reference to a secret. */
  readsSecret?: ((value: unknown) => boolean) | undefined;
}): Promise<SecurityDiff> {
  const changes = [...args.changes];
  const templates = securityDiffTemplates(changes, args.records);
  const { oldTemplate, newTemplate } = templates;
  if (
    Object.keys(oldTemplate.Resources).length === 0 &&
    Object.keys(newTemplate.Resources).length === 0 &&
    templates.maskedChanges.length === 0
  ) {
    return { broadening: false, rendered: '' };
  }
  try {
    const { diff, unjudged, undecided, broadening } = classify(templates, args.undecidedValue);
    const noteOf = (rows: readonly MaskedChange[], heading: string): string =>
      rows.length === 0
        ? ''
        : `${heading}\n` +
          rows.map((c) => `  ${c.logicalId} (${c.resourceType}): ${c.path}\n`).join('');
    const unjudgedNote =
      noteOf(
        unjudged,
        'These changed values are masked, so whether they broaden permissions could not be evaluated:'
      ) +
      noteOf(
        undecided,
        'These values depend on a condition only the deploy decides, so whether they broaden permissions could not be evaluated:'
      );
    if (!diff.permissionsBroadened && !diff.permissionsAnyChanges) {
      return { broadening, rendered: terminalSafe(unjudgedNote) };
    }
    // The table is display only: if it cannot be built or secret-checked, omit it; do not fail the
    // gate or print unchecked values.
    let table: string;
    try {
      const display = securityDiffTemplates(changes, args.records, args.fullPlan ?? changes);
      const mask = args.secretMask?.();
      const shown = mask && withholdSecrets(display, mask, templates, args.readsSecret);
      const rendered = shown === undefined || shown.masked === 0 ? display : shown.templates;
      const shownDiff = new SecurityChanges(
        structuredClone(rendered.oldTemplate),
        structuredClone(rendered.newTemplate)
      );
      const paths = logicalIdToPath(args.records, args.template);
      table = formatSecurityChanges(shownDiff, paths, undefined, (id) => {
        const path = Object.hasOwn(paths, id) ? paths[id] : undefined;
        const label = path ? shortConstructPath(path) : id;
        return mask ? mask(displaySafe(mask(label))) : displaySafe(label);
      });
      if (shown !== undefined && shown.masked > 0) {
        table += '(Values that hold a secret are shown as ***.)\n';
      }
    } catch {
      table = 'The security changes are not shown: they could not be checked for secrets.\n';
    }
    return { broadening, rendered: terminalSafe(table + unjudgedNote) };
  } catch (error) {
    throw new CdkdError(
      safeMsg`Could not compute the security diff of stack ${args.stackName}, so whether its changes broaden permissions is unknown: ${describeAwsFailure(error).detail}`,
      'SECURITY_DIFF_FAILED'
    );
  }
}

export function valueHoldsSecret(value: unknown, mask: (text: string) => string): boolean {
  if (typeof value === 'string') return mask(value) !== value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return mask(String(value)) !== String(value);
  }
  if (Array.isArray(value)) return value.some((v) => valueHoldsSecret(v, mask));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => mask(k) !== k || valueHoldsSecret(v, mask));
  }
  return false;
}

function maskLeaves(value: unknown, mask: (text: string) => string, keys = true): unknown {
  if (Array.isArray(value)) return value.map((v) => maskLeaves(v, mask, keys));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]): [string, unknown] => [
      keys && mask(k) !== k ? '***' : k,
      maskLeaves(v, mask, keys),
    ]);
    // Two keys masked to one would silently drop an entry, so mask the whole object.
    if (new Set(entries.map(([k]) => k)).size < entries.length) return '***';
    return Object.fromEntries(entries);
  }
  return valueHoldsSecret(value, mask) ? '***' : value;
}

/**
 * If a changed property's new side holds a secret, mask all of its old side: it may hold an
 * earlier secret the mask no longer knows.
 */
function withholdSecrets(
  templates: SecurityDiffTemplates,
  mask: (text: string) => string,
  resolved: SecurityDiffTemplates = templates,
  readsSecret: (value: unknown) => boolean = () => false
): { templates: SecurityDiffTemplates; masked: number } {
  const copy = structuredClone(templates);
  let masked = 0;
  const ids = new Set([
    ...Object.keys(copy.oldTemplate.Resources),
    ...Object.keys(copy.newTemplate.Resources),
  ]);
  for (const id of ids) {
    const oldProps = copy.oldTemplate.Resources[id]?.Properties;
    const newProps = copy.newTemplate.Resources[id]?.Properties;
    // Judge on resolved values: a display copy may show an intrinsic where the resolved value held
    // a secret.
    const oldResolved = resolved.oldTemplate.Resources[id]?.Properties;
    const newResolved = resolved.newTemplate.Resources[id]?.Properties;
    const keys = new Set([...Object.keys(oldProps ?? {}), ...Object.keys(newProps ?? {})]);
    for (const key of keys) {
      const oldValue = oldProps?.[key];
      const newValue = newProps?.[key];
      const newHolds =
        valueHoldsSecret(newValue, mask) ||
        valueHoldsSecret(newResolved?.[key], mask) ||
        readsSecret(newResolved?.[key]);
      const oldHolds =
        valueHoldsSecret(oldValue, mask) || valueHoldsSecret(oldResolved?.[key], mask);
      if (!newHolds && !oldHolds) continue;
      masked++;
      if (newProps !== undefined && newValue !== undefined) {
        newProps[key] = maskLeaves(newValue, mask);
      }
      if (oldProps === undefined || oldValue === undefined) continue;
      if (
        newHolds &&
        JSON.stringify(oldResolved?.[key] ?? oldValue) !==
          JSON.stringify(newResolved?.[key] ?? newValue)
      ) {
        oldProps[key] = maskLeaves(oldValue, () => '***', false);
      } else {
        oldProps[key] = maskLeaves(oldValue, mask);
      }
    }
  }
  return { templates: copy, masked };
}

function logicalIdToPath(
  records: Readonly<Record<string, ResourceState>>,
  template: CloudFormationTemplate | undefined
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [id, record] of Object.entries(records)) {
    if (typeof record?.constructPath === 'string') map[id] = record.constructPath;
  }
  for (const [id, resource] of Object.entries(template?.Resources ?? {})) {
    const path = (resource?.Metadata as Record<string, unknown> | undefined)?.['aws:cdk:path'];
    if (typeof path === 'string') map[id] = path;
  }
  return map;
}
