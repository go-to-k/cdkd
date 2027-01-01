import { movedToHint, type MovedTo } from '../../../analyzer/refactor-hints.js';
import {
  describeDestructiveImpact,
  formatChangeCounts,
  orphanedLogicalIds,
} from '../../../analyzer/destructive-changes.js';
import { dependsOnUndecidedCondition } from '../../../analyzer/undecided-gates.js';
import { stripForDisplay } from '../../../utils/regexp.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { ResourceChange } from '../../../types/state.js';
import { INTRINSIC_KEYS } from '../../../analyzer/diff-calculator.js';
import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import {
  displayLogicalId,
  UNREADABLE_ORPHANS_CONTAINER_ROW,
  UNREADABLE_RESOURCES_MAP_ROW,
} from '../../../state/malformed-resources-bag.js';
import { displaySafe } from '../../../utils/display-safe.js';
import type { DiffTreeNode, UnreadableContainer } from './types.js';
import { SDK_MIGRATION_TOKEN } from './routes.js';
import { nodeHasChanges, unreadableCount } from './tree.js';
import { outputNameRow } from './json.js';
import { LEGACY_HANDLE_HEAL_REASON } from '../../../analyzer/diff-calculator/legacy-handle-heal.js';
import { NO_UPDATE_HANDLER_REASON } from '../../../analyzer/diff-calculator/immutable-type-replacement.js';
import { providerReplacementOldDeleted } from '../../../analyzer/diff-calculator/provider-replacement.js';
import { hasReplacementCeiling } from '../../../analyzer/replacement-certainty.js';
import { prefixRenameReason } from '../../../analyzer/diff-calculator/prefix-rename.js';
import { PLANNED_EARLY_DELETE_CONSEQUENCE } from '../../../deployment/rollback-executor/early-deleted-old.js';

const UNREADABLE_CONTAINER_NAMES: Record<UnreadableContainer, string> = {
  resources: UNREADABLE_RESOURCES_MAP_ROW,
  orphans: UNREADABLE_ORPHANS_CONTAINER_ROW,
};

const UNREADABLE_PREVIEW_NAMES = 10;

function isIntrinsic(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length === 1 && INTRINSIC_KEYS.has(keys[0]!);
}

function stripUnchangedValues(value: unknown, other: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value;

  if (isIntrinsic(value)) return undefined;
  if (isIntrinsic(other)) return undefined;

  return value;
}

function isPlainNonIntrinsicObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !isIntrinsic(value)
  );
}

/**
 * Prune both sides in one walk, or a pure key addition shows the full old object against only the
 * new key.
 */
function stripUnchangedValuePair(oldValue: unknown, newValue: unknown): [unknown, unknown] {
  if (!isPlainNonIntrinsicObject(oldValue) || !isPlainNonIntrinsicObject(newValue)) {
    return [stripUnchangedValues(oldValue, newValue), stripUnchangedValues(newValue, oldValue)];
  }

  const oldResult: Record<string, unknown> = {};
  const newResult: Record<string, unknown> = {};
  // `Object.hasOwn`, not `in`: user keys like `toString` or `constructor` exist on the prototype
  // chain.
  const keys = [
    ...Object.keys(oldValue),
    ...Object.keys(newValue).filter((k) => !Object.hasOwn(oldValue, k)),
  ];

  for (const key of keys) {
    const o = oldValue[key];
    const n = newValue[key];

    if (isIntrinsic(o) || isIntrinsic(n)) continue;

    if (JSON.stringify(o) === JSON.stringify(n)) continue;

    if (isPlainNonIntrinsicObject(o) && isPlainNonIntrinsicObject(n)) {
      const [fo, fn] = stripUnchangedValuePair(o, n);
      if (fo !== undefined && JSON.stringify(fo) !== '{}') oldResult[key] = fo;
      if (fn !== undefined && JSON.stringify(fn) !== '{}') newResult[key] = fn;
    } else {
      if (Object.hasOwn(oldValue, key)) oldResult[key] = o;
      if (Object.hasOwn(newValue, key)) newResult[key] = n;
    }
  }

  if (Object.keys(oldResult).length === 0 && Object.keys(newResult).length === 0) {
    return [oldValue, newValue];
  }
  return [oldResult, newResult];
}

function renderDiffValue(
  own: unknown,
  filtered: unknown,
  indent: string,
  isNewSide: boolean
): string {
  if (isIntrinsic(own)) {
    const suffix = isNewSide ? ' (known after deploy)' : '';
    return `${JSON.stringify(own)}${suffix}`;
  }
  return (JSON.stringify(filtered, null, 2) ?? 'undefined').replace(/\n/g, `\n${indent}`);
}

export function renderChangeLines(
  changes: Map<string, ResourceChange>,
  logFn: (msg: string) => void,
  ccApiRoutes?: Map<string, string[]>,
  adoptedOrphans?: readonly string[],
  refactorHints?: ReadonlyMap<string, MovedTo>,
  orphaned?: ReadonlySet<string>,
  constructPath?: DiffTreeNode['constructPath']
): { create: number; update: number; delete: number; orphan: number } {
  let createCount = 0;
  let updateCount = 0;
  let deleteCount = 0;
  let orphanCount = 0;

  const adopted = new Set(adoptedOrphans ?? []);
  const annotateAdoption = (logicalId: string): string =>
    adopted.has(logicalId) ? ' [adopted from a rollback orphan]' : '';

  const annotateRouting = (logicalId: string): string => {
    const props = ccApiRoutes?.get(logicalId);
    if (!props || props.length === 0) return '';
    if (props.length === 1 && props[0] === SDK_MIGRATION_TOKEN) {
      return ` [${SDK_MIGRATION_TOKEN}]`;
    }
    return ` [via CC API: ${props.join(', ')}]`;
  };

  for (const [logicalId, change] of changes.entries()) {
    if (change.changeType === 'NO_CHANGE') continue;
    const path = constructPath?.(logicalId);
    const pathLabel = path ? ` ${path}` : '';
    switch (change.changeType) {
      case 'CREATE':
        createCount++;
        logFn(
          `  [+] ${logicalId} (${change.resourceType})` +
            `${annotateAdoption(logicalId)}${annotateRouting(logicalId)}${pathLabel}`
        );
        break;
      case 'UPDATE': {
        updateCount++;
        logFn(
          `  [~] ${logicalId} (${change.resourceType})` +
            `${annotateAdoption(logicalId)}${annotateRouting(logicalId)}${pathLabel}`
        );
        if (change.providerReplacement === LEGACY_HANDLE_HEAL_REASON) {
          logFn(`      [new physical id: ${LEGACY_HANDLE_HEAL_REASON}]`);
        } else if (change.updateUnsupported !== undefined) {
          logFn(
            `      [${change.updateUnsupported === 'may' ? 'may require' : 'requires'} replacement: ` +
              `${NO_UPDATE_HANDLER_REASON}; deleted, then created again, or created first under ` +
              `another name; kept under UpdateReplacePolicy: Retain] ` +
              `— if deleted first, ${PLANNED_EARLY_DELETE_CONSEQUENCE}`
          );
        } else if (change.providerReplacement !== undefined) {
          const early = providerReplacementOldDeleted(change.resourceType);
          const ceiling = hasReplacementCeiling(change);
          logFn(
            `      [requires replacement: ${stripForDisplay(change.providerReplacement)}; ` +
              (ceiling
                ? `deleted, then created again, or created first if a value marked ` +
                  `"may require replacement" moves]`
                : `deleted, then created again]`) +
              (early === undefined
                ? ''
                : ceiling
                  ? ` — if deleted first, ${PLANNED_EARLY_DELETE_CONSEQUENCE}`
                  : ` — ${PLANNED_EARLY_DELETE_CONSEQUENCE}`)
          );
        }
        if (change.prefixRename !== undefined) {
          logFn(
            `      [requires replacement: ${prefixRenameReason(change.prefixRename)}; ` +
              `created under the new name first, the old one deleted once the deploy ` +
              `succeeds, or kept under UpdateReplacePolicy: Retain]`
          );
        }
        if (change.propertyChanges && change.propertyChanges.length > 0) {
          for (const propChange of change.propertyChanges) {
            // A synthetic `requiresReplacement` is only a ceiling the deploy may lower; do not
            // state it as a verdict.
            const isCeiling =
              propChange.requiresReplacement &&
              (propChange.inPlacePropagated === true ||
                propChange.replacementPropagated === true ||
                propChange.provisionalReplacement === true);
            const requiresReplace = isCeiling
              ? ' [may require replacement]'
              : propChange.requiresReplacement
                ? ' [requires replacement]'
                : '';
            const propagated = propChange.replacementPropagated
              ? ' [replacement propagated]'
              : propChange.readProvenancePromoted === true
                ? ' [read value moved upstream]'
                : propChange.inPlacePropagated
                  ? ' [attribute propagated]'
                  : propChange.maskedExpressionChanged === true
                    ? ' [masked input or expression changed]'
                    : propChange.unsettled === true || propChange.awsUncertain === true
                      ? ' [AWS may not hold this value; sent again]'
                      : propChange.newValueKnownAfterDeploy === true
                        ? ' [reads a resource this deploy changes]'
                        : '';
            const indent = '              ';
            const [oldFiltered, newFiltered] = stripUnchangedValuePair(
              propChange.oldValue,
              propChange.newValue
            );
            // Do not prune a known-after-deploy old side: `newValue` was resolved against the
            // pre-deploy resource.
            const oldStr = renderDiffValue(
              propChange.oldValue,
              propChange.newValueKnownAfterDeploy === true ? propChange.oldValue : oldFiltered,
              indent,
              false
            );
            const newStr =
              propChange.newValueKnownAfterDeploy === true
                ? `${JSON.stringify(propChange.newValueTemplate)} (known after deploy)`
                : renderDiffValue(propChange.newValue, newFiltered, indent, true);
            logFn(`      - ${propChange.path}:${requiresReplace}${propagated}`);
            logFn(`          old: ${oldStr}`);
            logFn(`          new: ${newStr}`);
          }
        }
        if (change.attributeChanges && change.attributeChanges.length > 0) {
          for (const attrChange of change.attributeChanges) {
            logFn(`      - ${attrChange.attribute}: [metadata only, no AWS API call]`);
            logFn(`          old: ${attrChange.oldValue ?? '(unset)'}`);
            logFn(`          new: ${attrChange.newValue ?? '(unset)'}`);
          }
        }
        if (change.nestedChildUnfinished === true) {
          logFn(
            '      - [nested stack deployed again: an earlier deploy left its update unfinished, or its own record changed since]'
          );
        } else if (change.nestedChildSsmKey === true) {
          logFn(
            '      - [nested stack deployed again: it passes a key to an SSM-typed parameter, which is read on every deploy]'
          );
        } else if (change.nestedChildOutsideRead === true) {
          logFn(
            '      - [nested stack deployed again: a value it reads from outside the stack may have changed, or an earlier cdkd published a Number parameter in another spelling]'
          );
        } else if (change.nestedChildMaskedRead === true) {
          logFn(
            '      - [nested stack deployed again: a resource reads an output that cdkd stores masked]'
          );
        } else if (change.nestedChildHeal === true) {
          logFn(
            '      - [nested stack deployed to correct a resource below it; see the note above]'
          );
        }
        if (change.nestedStackTagsChanged === true) {
          logFn('      - [nested stack deployed to apply its changed stack tags]');
        }
        break;
      }
      case 'DELETE':
        {
          const orphan = orphaned?.has(logicalId) === true;
          if (orphan) orphanCount++;
          else deleteCount++;
          const movedTo = refactorHints?.get(logicalId);
          logFn(
            `  [-] ${logicalId} (${change.resourceType})` +
              (orphan ? ' [orphan: its DeletionPolicy keeps it in AWS]' : '') +
              (movedTo !== undefined ? movedToHint(movedTo) : '') +
              pathLabel
          );
        }
        break;
    }
  }

  return { create: createCount, update: updateCount, delete: deleteCount, orphan: orphanCount };
}

const redactedLegacyPlaintext = (): string =>
  `<redacted: may be legacy plaintext in state — run ${proseQuoted(cdkdRemedy('cdkd scrub'), '`')}>`;

/** C1, bidi and U+2028/9 only: C0 here is just the JSON pretty-printer's newlines. */
function stripDisplayOnlyChars(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/[\u2028\u2029]/g, ' ')
  );
}

export function renderOutputChangeLines(
  outputChanges: readonly OutputChange[],
  logFn: (msg: string) => void
): { add: number; change: number; remove: number } {
  const counts = { add: 0, change: 0, remove: 0 };
  if (outputChanges.length === 0) return counts;

  logFn('\n  Outputs:');
  const indent = '            ';
  const render = (value: unknown): string =>
    stripDisplayOnlyChars(
      (JSON.stringify(value, null, 2) ?? 'undefined').replace(/\n/g, `\n${indent}`)
    );
  const renderNew = (change: OutputChange): string =>
    change.newValueKnownAfterDeploy ? '(known after deploy)' : render(change.newValue);
  const renderOld = (change: OutputChange): string =>
    !change.oldValueRedacted
      ? render(change.oldValue)
      : change.oldValueUnproven
        ? '<not shown: this diff cannot tell whether it holds a secret>'
        : redactedLegacyPlaintext();

  for (const change of outputChanges) {
    const exported = change.isExport ? ' [export]' : '';
    const name = outputNameRow(change);
    switch (change.changeType) {
      case 'ADD':
        counts.add++;
        logFn(`    [+] ${name}${exported}`);
        logFn(`          new: ${renderNew(change)}`);
        break;
      case 'MODIFY':
        counts.change++;
        logFn(`    [~] ${name}${exported}`);
        logFn(`          old: ${renderOld(change)}`);
        logFn(`          new: ${renderNew(change)}`);
        break;
      case 'REMOVE':
        counts.remove++;
        logFn(`    [-] ${name}${exported}`);
        logFn(`          old: ${renderOld(change)}`);
        break;
    }
  }
  return counts;
}

function unreadableRowNames(node: DiffTreeNode, limit: number): string[] {
  const names: string[] = [];
  if (node.unreadableContainers.includes('resources')) {
    names.push(UNREADABLE_CONTAINER_NAMES.resources);
  }
  for (const id of node.unreadable) {
    if (names.length >= limit) break;
    names.push(displayLogicalId(id));
  }
  if (node.unreadableContainers.includes('orphans') && names.length < limit) {
    names.push(UNREADABLE_CONTAINER_NAMES.orphans);
  }
  for (const id of node.unreadableOrphans) {
    if (names.length >= limit) break;
    names.push(displayLogicalId(id ?? ''));
  }
  return names;
}

export function renderDiffTree(
  node: DiffTreeNode,
  isRoot: boolean,
  logFn: (msg: string) => void
): void {
  const hasChanges = nodeHasChanges(node);
  if (hasChanges || node.blocking.length > 0) {
    logFn(
      isRoot
        ? `\nStack ${stripForDisplay(node.stackName)}:`
        : `\nNested stack: ${stripForDisplay(node.displayName)}`
    );
  }
  if (hasChanges) {
    const counts = renderChangeLines(
      node.changes,
      logFn,
      node.ccApiRoutes,
      node.adoptedOrphans,
      node.refactorHints,
      orphanedLogicalIds(node.destructiveChanges),
      node.constructPath
    );
    const outputs = renderOutputChangeLines(node.outputChanges, logFn);
    logFn(`\n${formatChangeCounts(counts)}`);
    if (outputs.add + outputs.change + outputs.remove > 0) {
      logFn(
        `${outputs.add} output(s) to add, ${outputs.change} to change, ${outputs.remove} to remove`
      );
    }
    if (node.adoptedOrphans.length > 0) {
      logFn(
        `${node.adoptedOrphans.length} resource(s) to adopt from a previous rollback: ` +
          `${node.adoptedOrphans.map((id) => displayLogicalId(id)).join(', ')}`
      );
    }
    // Ids and types only: an old copy's physical id can spell a secret-derived name.
    const oldCopies = node.destructiveChanges.filter((change) => change.oldCopy === true);
    if (oldCopies.length > 0) {
      logFn(
        `${oldCopies.length} old resource(s) an earlier deploy replaced, to delete: ` +
          oldCopies
            .map(
              (change) =>
                `${displayLogicalId(change.logicalId)} (${displaySafe(change.resourceType)})`
            )
            .join(', ')
      );
    }
    const undecided = node.destructiveChanges.filter(dependsOnUndecidedCondition);
    if (undecided.length > 0) {
      logFn(
        `${undecided.length} resource(s) this diff cannot decide, because their condition reads a value only the deploy knows: ` +
          undecided
            .map(
              (change) =>
                `${displayLogicalId(change.logicalId)} (${displaySafe(change.resourceType)}) ${describeDestructiveImpact(change.impact)}`
            )
            .join(', ')
      );
    }
    const undecidedOutputs = node.undecidedOutputs ?? [];
    if (undecidedOutputs.length > 0) {
      logFn(
        `${undecidedOutputs.length} output(s) the deploy may add, change or remove, because they depend on a value only the deploy knows: ` +
          undecidedOutputs.map((name) => displayLogicalId(name)).join(', ')
      );
    }
    const unreadableTotal = unreadableCount(node);
    if (unreadableTotal > 0) {
      const named = unreadableRowNames(node, UNREADABLE_PREVIEW_NAMES);
      const rest = unreadableTotal - named.length;
      const onlyContainerRows = node.unreadable.length === 0 && node.unreadableOrphans.length === 0;
      logFn(
        `${unreadableTotal} state record row(s) could not be read: ` +
          `${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.` +
          (onlyContainerRows
            ? ''
            : ` One the template still declares is shown above as a create; one it no ` +
              `longer declares is not shown above.`)
      );
    }
  }
  const kept = node.keptOldCopies ?? [];
  if (kept.length > 0) {
    if (!hasChanges && node.blocking.length === 0) {
      logFn(`\nStack ${stripForDisplay(node.stackName)}: no changes`);
    }
    logFn(
      `${kept.length} old resource(s) an earlier deploy replaced, kept, not deleted: ` +
        kept
          .map(
            (copy) =>
              `${displayLogicalId(copy.logicalId)} (${displaySafe(copy.resourceType)}), ` +
              `still used by ${copy.heldBy.map((name) => displaySafe(name)).join(', ')}`
          )
          .join('; ')
    );
  }
  for (const warning of node.ownNameHolders ?? []) {
    logFn(`  Warning: ${stripForDisplay(warning)}`);
  }
  if (node.blocking.length > 0) {
    logFn('\n  Blocking (cdkd deploy will refuse):');
    for (const reason of node.blocking) {
      logFn(`    ! ${stripForDisplay(reason)}`);
    }
  }
  for (const child of node.children) {
    renderDiffTree(child, false, logFn);
  }
}
