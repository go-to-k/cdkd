import type { MovedTo } from '../../../analyzer/refactor-hints.js';
import type { ResourceChange } from '../../../types/state.js';
import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import {
  WITHHELD_NAME_DISPLAY,
  displayTextOrWithheld,
  secretSafeKeyDisplay,
  type SecretSafeKeyDisplay,
} from '../../../deployment/outputs-export-alias.js';
import type { DestructiveImpact, KeptOldCopy } from '../../../analyzer/destructive-changes.js';
import type { PlannedEarlyDelete } from '../../../deployment/rollback-executor/early-deleted-old.js';
import type { DiffTreeNode, UnreadableContainer } from './types.js';

export interface DiffChangeJson {
  logicalId: string;
  changeType: ResourceChange['changeType'];
  resourceType: string;
  propertyChanges?: ResourceChange['propertyChanges'];
  attributeChanges?: ResourceChange['attributeChanges'];
  nestedChildHeal?: true;
  nestedChildUnfinished?: true;
  nestedChildSsmKey?: true;
  nestedChildOutsideRead?: true;
  nestedChildMaskedRead?: true;
  nestedStackTagsChanged?: true;
  providerReplacement?: string;
  updateUnsupported?: 'will' | 'may';
  prefixRename?: ResourceChange['prefixRename'];
  ccApi?: string[];
  movedTo?: MovedTo;
}

export interface DiffOutputChangeJson {
  name: string;
  changeType: OutputChange['changeType'];
  oldValue?: unknown;
  newValue?: unknown;
  newValueKnownAfterDeploy?: true;
  oldValueRedacted?: boolean;
  export: boolean;
  nameRedacted?: boolean;
}

function outputNameDisplay(change: OutputChange): SecretSafeKeyDisplay {
  return change.nameDisplay ?? secretSafeKeyDisplay(change.name, new Map());
}

function outputNameJson(change: OutputChange): { name: string; nameRedacted?: true } {
  const display = outputNameDisplay(change);
  if (display.kind === 'safe') return { name: change.name };
  return { name: displayTextOrWithheld(display), nameRedacted: true };
}

export function outputNameRow(change: OutputChange): string {
  const display = outputNameDisplay(change);
  switch (display.kind) {
    case 'safe':
      return display.text;
    case 'masked':
      return /[^ -~]/.test(display.text)
        ? WITHHELD_NAME_DISPLAY
        : `${display.text} (name masked: it contains a secret)`;
    case 'withheld':
      return WITHHELD_NAME_DISPLAY;
  }
}

export interface DiffNodeJson {
  stack: string;
  region: string;
  changes: DiffChangeJson[];
  outputChanges: DiffOutputChangeJson[];
  adoptedOrphans: string[];
  blocking: string[];
  unreadable: string[];
  unreadableContainers: UnreadableContainer[];
  unreadableOrphans: Array<string | null>;
  destructiveChanges: DestructiveChangeJson[];
  keptOldCopies?: Array<Omit<KeptOldCopy, 'stackName'>>;
  ownNameHolders?: string[];
  undecidedOutputs?: string[];
  children: DiffNodeJson[];
}

export interface DestructiveChangeJson {
  logicalId: string;
  resourceType: string;
  constructPath?: string;
  impact: DestructiveImpact;
  movedTo?: MovedTo;
  earlyDelete?: PlannedEarlyDelete;
  oldCopy?: true;
}

/** `children` is always present so the JSON key set stays stable. */
export function diffTreeToJson(node: DiffTreeNode): DiffNodeJson {
  const changes: DiffChangeJson[] = [];
  for (const change of node.changes.values()) {
    if (change.changeType === 'NO_CHANGE') continue;
    const ccApi = node.ccApiRoutes.get(change.logicalId);
    const movedTo =
      change.changeType === 'DELETE' ? node.refactorHints?.get(change.logicalId) : undefined;
    changes.push({
      logicalId: change.logicalId,
      changeType: change.changeType,
      resourceType: change.resourceType,
      ...(change.propertyChanges && change.propertyChanges.length > 0
        ? { propertyChanges: change.propertyChanges }
        : {}),
      ...(change.attributeChanges && change.attributeChanges.length > 0
        ? { attributeChanges: change.attributeChanges }
        : {}),
      ...(change.nestedChildUnfinished === true
        ? { nestedChildUnfinished: true as const }
        : change.nestedChildSsmKey === true
          ? { nestedChildSsmKey: true as const }
          : change.nestedChildOutsideRead === true
            ? { nestedChildOutsideRead: true as const }
            : change.nestedChildMaskedRead === true
              ? { nestedChildMaskedRead: true as const }
              : change.nestedChildHeal === true && { nestedChildHeal: true as const }),
      ...(change.nestedStackTagsChanged === true && { nestedStackTagsChanged: true as const }),
      ...(change.providerReplacement !== undefined && {
        providerReplacement: change.providerReplacement,
      }),
      ...(change.updateUnsupported !== undefined && {
        updateUnsupported: change.updateUnsupported,
      }),
      ...(change.prefixRename !== undefined && { prefixRename: change.prefixRename }),
      ...(ccApi && ccApi.length > 0 ? { ccApi } : {}),
      ...(movedTo !== undefined && { movedTo }),
    });
  }
  return {
    stack: node.stackName,
    region: node.region,
    changes,
    outputChanges: node.outputChanges.map((change) => ({
      ...outputNameJson(change),
      changeType: change.changeType,
      ...(change.changeType !== 'ADD' && !change.oldValueRedacted
        ? { oldValue: change.oldValue }
        : {}),
      ...(change.oldValueRedacted ? { oldValueRedacted: true } : {}),
      ...(change.newValueKnownAfterDeploy
        ? { newValueKnownAfterDeploy: true as const }
        : change.changeType !== 'REMOVE'
          ? { newValue: change.newValue }
          : {}),
      export: change.isExport,
    })),
    adoptedOrphans: node.adoptedOrphans,
    blocking: node.blocking,
    unreadable: node.unreadable,
    unreadableContainers: node.unreadableContainers,
    unreadableOrphans: node.unreadableOrphans,
    destructiveChanges: node.destructiveChanges.map(
      ({ logicalId, resourceType, constructPath, impact, movedTo, earlyDelete, oldCopy }) => ({
        logicalId,
        resourceType,
        ...(constructPath !== undefined && { constructPath }),
        impact,
        ...(movedTo !== undefined && { movedTo }),
        ...(earlyDelete !== undefined && { earlyDelete }),
        ...(oldCopy === true && { oldCopy }),
      })
    ),
    ...(node.keptOldCopies !== undefined &&
      node.keptOldCopies.length > 0 && {
        keptOldCopies: node.keptOldCopies.map(({ stackName: _stack, ...copy }) => copy),
      }),
    ...(node.ownNameHolders !== undefined &&
      node.ownNameHolders.length > 0 && {
        ownNameHolders: node.ownNameHolders,
      }),
    ...(node.undecidedOutputs !== undefined &&
      node.undecidedOutputs.length > 0 && { undecidedOutputs: [...node.undecidedOutputs] }),
    children: node.children.map(diffTreeToJson),
  };
}
