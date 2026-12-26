import { isPublicParameter } from '../../deployment/recreate-target-readers.js';
import { getAttRefsForPromotion } from './in-place-promotion.js';
import { secretEchoOracle, usedParts, visibleMove } from './secret-echo.js';
import { namesRecreatedParent } from '../../deployment/child-of-recreated-parent.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { StackState, ResourceChange, PropertyChange } from '../../types/state.js';
import type { ReplacementSiblings } from '../replacement-rules.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  createOnlyCeilingOf,
  syntheticCreateOnlyOf,
} from '../../deployment/recreate-target-readers.js';
import { isKnownTokenFreeState } from '../../state/token-free-state.js';
import {
  readProvenancePromotions,
  type ReadProvenanceSources,
} from '../read-provenance-promotion.js';
import type { DiffCalculator } from '../diff-calculator.js';
import {
  type SyntheticCreateOnly,
  type SyntheticReads,
  containsIntrinsic,
  markNewValueKnownAfterDeploy,
  raiseSyntheticRow,
  siblingsOf,
} from './shared.js';

export async function promoteReadProvenanceDependents(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  currentState: StackState,
  desiredTemplate: CloudFormationTemplate,
  sources: ReadProvenanceSources | undefined,
  conditions?: Readonly<Record<string, boolean>>
): Promise<Array<{ change: ResourceChange; pc: PropertyChange; upstreams: string[] }>> {
  if (isKnownTokenFreeState(currentState)) return [];
  const promotions = await readProvenancePromotions({
    rows: changes.values(),
    currentState,
    desiredTemplate,
    sources,
    parser: this.parser,
    conditions,
  });
  const out: Array<{ change: ResourceChange; pc: PropertyChange; upstreams: string[] }> = [];
  for (const promotion of promotions) {
    const change = changes.get(promotion.logicalId);
    if (change === undefined) continue;
    const existing = new Map((change.propertyChanges ?? []).map((pc) => [pc.path, pc]));
    const synthetic: PropertyChange[] = [];
    for (const { key, upstreams } of promotion.keys) {
      const planned = existing.get(key);
      if (planned !== undefined) {
        delete planned.unreadPiece;
        continue;
      }
      const pc: PropertyChange = {
        path: key,
        oldValue: change.currentProperties?.[key],
        newValue: change.desiredProperties?.[key],
        requiresReplacement: false,
        inPlacePropagated: true,
        readProvenancePromoted: true,
      };
      synthetic.push(pc);
      out.push({ change, pc, upstreams });
    }
    if (synthetic.length === 0) continue;
    if (change.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = synthetic;
    } else {
      change.propertyChanges = [...(change.propertyChanges ?? []), ...synthetic];
    }
    this.logger.debug(
      safeMsg`UPDATE (promoted): ${promotion.logicalId} holds a secret reference read at a version its upstream no longer records (${synthetic.map((pc) => pc.path).join(', ')})`
    );
  }
  return out;
}

export async function loadSyntheticCreateOnlyPaths(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  rawGetAttRefs: Map<string, Map<string, Map<string, Set<string>>>>,
  freshParameters: ReadonlySet<string> | undefined,
  forcedReplacements: ReadonlySet<string>,
  siblingOwnersOf: (moverIds: ReadonlySet<string>) => readonly string[] = () => []
): Promise<Map<string, SyntheticCreateOnly>> {
  const loaded = new Map<string, SyntheticCreateOnly>();
  const queue: string[] = [...(freshParameters ?? [])];
  const changedIds = new Set<string>();
  for (const [logicalId, change] of changes) {
    if (change.changeType === 'UPDATE' || forcedReplacements.has(logicalId)) {
      queue.push(logicalId);
    }
    if (change.changeType !== 'NO_CHANGE') changedIds.add(logicalId);
  }
  queue.push(...siblingOwnersOf(changedIds));
  if (queue.length === 0) return loaded;

  const readersOf = new Map<string, Set<string>>();
  const addEdge = (referencedId: string, readerId: string): void => {
    if (referencedId === readerId) return;
    let readers = readersOf.get(referencedId);
    if (!readers) {
      readers = new Set();
      readersOf.set(referencedId, readers);
    }
    readers.add(readerId);
  };
  for (const [logicalId, resource] of Object.entries(desiredTemplate.Resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    for (const value of Object.values(resource.Properties ?? {})) {
      for (const referencedId of this.parser.extractReferences(value)) {
        addEdge(referencedId, logicalId);
      }
    }
    for (const perUpstream of rawGetAttRefs.get(logicalId)?.values() ?? []) {
      for (const referencedId of perUpstream.keys()) addEdge(referencedId, logicalId);
    }
  }

  const reached = new Set<string>(queue);
  while (queue.length > 0) {
    while (queue.length > 0) {
      for (const readerId of readersOf.get(queue.shift()!) ?? []) {
        if (reached.has(readerId)) continue;
        reached.add(readerId);
        queue.push(readerId);
      }
    }
    for (const ownerId of siblingOwnersOf(reached)) {
      if (reached.has(ownerId)) continue;
      reached.add(ownerId);
      queue.push(ownerId);
    }
  }

  const candidateKeys = new Map<string, Set<string>>();
  for (const logicalId of reached) {
    const change = changes.get(logicalId);
    if (!change) continue;
    if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;
    for (const [key, value] of Object.entries(change.desiredProperties ?? {})) {
      if (this.replacementRules.isClassified(change.resourceType, key)) continue;
      if (!containsIntrinsic(value)) continue;
      let keys = candidateKeys.get(change.resourceType);
      if (!keys) {
        keys = new Set();
        candidateKeys.set(change.resourceType, keys);
      }
      keys.add(key);
    }
  }
  await Promise.all(
    [...candidateKeys].map(async ([type, keys]) => {
      const paths = await getCreateOnlyPropertyPaths(type);
      const holdsPath = [...keys].some((key) => paths.some((path) => path[0] === key));
      if (holdsPath) {
        const shape = await syntheticCreateOnlyOf(type);
        if (shape.unconfirmable === 'all') {
          this.logger.debug(
            safeMsg`Write-only properties of ${type} unknown: no create-only replacement ceiling for its promoted readers but public references to a replaced resource`
          );
        }
        loaded.set(type, shape);
        return;
      }
      loaded.set(type, {
        whole: new Set(paths.filter((path) => path.length === 1).map((path) => path[0]!)),
        unconfirmable: new Set(),
      });
    })
  );
  return loaded;
}

export function syntheticCeiling(
  this: DiffCalculator,
  resourceType: string,
  propKey: string,
  syntheticCreateOnlyPaths: ReadonlyMap<string, SyntheticCreateOnly>,
  reads: SyntheticReads,
  siblings?: ReplacementSiblings
): Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'> {
  return createOnlyCeilingOf(
    this.replacementRules,
    (value) => this.parser.extractReferences(value),
    resourceType,
    propKey,
    syntheticCreateOnlyPaths.get(resourceType),
    reads,
    siblings
  );
}

export function promoteReplacementDependents(
  this: DiffCalculator,
  changes: Map<string, ResourceChange>,
  desiredTemplate: CloudFormationTemplate,
  syntheticCreateOnlyPaths: ReadonlyMap<string, SyntheticCreateOnly>,
  forcedReplacements: ReadonlySet<string>,
  conditions?: Readonly<Record<string, boolean>>
): void {
  const queue: string[] = [];
  for (const [logicalId, change] of changes) {
    if (
      forcedReplacements.has(logicalId) ||
      (change.changeType === 'UPDATE' &&
        // A `noEchoPromoted` ceiling is never a replacement by itself, so it seeds no propagation.
        change.propertyChanges?.some((pc) => pc.requiresReplacement && pc.noEchoPromoted !== true))
    ) {
      queue.push(logicalId);
    }
  }
  if (queue.length === 0) {
    return;
  }

  const dependentsOf = new Map<string, Map<string, Set<string>>>();
  for (const [logicalId, resource] of Object.entries(desiredTemplate.Resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    for (const [propKey, propValue] of Object.entries(resource.Properties ?? {})) {
      for (const referencedId of this.parser.extractReferences(propValue)) {
        if (referencedId === logicalId) continue;
        let dependents = dependentsOf.get(referencedId);
        if (!dependents) {
          dependents = new Map();
          dependentsOf.set(referencedId, dependents);
        }
        let propKeys = dependents.get(logicalId);
        if (!propKeys) {
          propKeys = new Set();
          dependents.set(logicalId, propKeys);
        }
        propKeys.add(propKey);
      }
    }
  }

  const echoesSecret = secretEchoOracle(desiredTemplate, getAttRefsForPromotion, conditions);
  const ceilingUnder = (
    change: ResourceChange,
    dependentId: string,
    propKey: string,
    replacedId: string,
    recorded: unknown
  ): Pick<PropertyChange, 'requiresReplacement' | 'nestedCreateOnlyCeiling'> => {
    const value = desiredTemplate.Resources[dependentId]?.Properties?.[propKey];
    const reads: SyntheticReads = {
      value,
      upstreams: [replacedId],
      typeOf: (logicalId) => desiredTemplate.Resources[logicalId]?.Type,
      isPublicParameter: (id) => isPublicParameter(desiredTemplate, id),
    };
    const siblings = siblingsOf(change);
    const type = change.resourceType;
    const ceiling = this.syntheticCeiling(type, propKey, syntheticCreateOnlyPaths, reads, siblings);
    if (ceiling.requiresReplacement) return ceiling;
    const compared = this.syntheticCeiling(
      type,
      propKey,
      syntheticCreateOnlyPaths,
      {
        ...reads,
        value: usedParts(value, conditions),
        movesVisibly: visibleMove(getAttRefsForPromotion, echoesSecret, (id) => id === replacedId),
        recorded,
      },
      siblings
    );
    // The value may hold a hidden part no readback confirms, so the deploy must compare it.
    return compared.requiresReplacement ? { ...compared, nestedCreateOnlyCeiling: true } : ceiling;
  };
  const enqueued = new Set(queue);
  while (queue.length > 0) {
    const replacedId = queue.shift()!;
    const dependents = dependentsOf.get(replacedId);
    if (!dependents) continue;

    for (const [dependentId, refPropKeys] of dependents) {
      const change = changes.get(dependentId);
      if (!change) continue;
      if (change.changeType !== 'NO_CHANGE' && change.changeType !== 'UPDATE') continue;

      const existingPaths = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
      const syntheticChanges: PropertyChange[] = [];
      let raised = false;
      for (const propKey of refPropKeys) {
        const oldValue = change.currentProperties?.[propKey];
        const newValue = change.desiredProperties?.[propKey];
        if (existingPaths.has(propKey)) {
          const ceiling = () => ceilingUnder(change, dependentId, propKey, replacedId, oldValue);
          if (raiseSyntheticRow(change, propKey, ceiling)) raised = true;
          else markNewValueKnownAfterDeploy(change, propKey, this.replacementRules);
          continue;
        }
        syntheticChanges.push({
          path: propKey,
          oldValue,
          newValue,
          replacementPropagated: true,
          // Pass no old/new values: a resolved string against an unresolved intrinsic makes
          // conditional rules see a phantom change.
          ...(namesRecreatedParent(
            change.resourceType,
            propKey,
            changes.get(replacedId)?.resourceType
          )
            ? { requiresReplacement: true }
            : ceilingUnder(change, dependentId, propKey, replacedId, oldValue)),
        });
      }
      if (syntheticChanges.length === 0 && !raised) continue;

      if (change.changeType === 'NO_CHANGE') {
        change.changeType = 'UPDATE';
        change.propertyChanges = syntheticChanges;
        this.logger.debug(
          `UPDATE (promoted): ${dependentId} references replaced resource ${replacedId} via ${[...refPropKeys].join(', ')}`
        );
      } else if (syntheticChanges.length > 0) {
        change.propertyChanges = [...(change.propertyChanges ?? []), ...syntheticChanges];
        this.logger.debug(
          `UPDATE (augmented): ${dependentId} references replaced resource ${replacedId} via ${[...refPropKeys].join(', ')}`
        );
      }

      if (
        !enqueued.has(dependentId) &&
        change.propertyChanges?.some((pc) => pc.requiresReplacement)
      ) {
        enqueued.add(dependentId);
        queue.push(dependentId);
      }
    }
  }
}
