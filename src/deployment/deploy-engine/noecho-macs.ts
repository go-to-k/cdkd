import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate, UpdateContext } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { onlyRechecks } from '../../analyzer/diff-calculator/in-place-promotion.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import {
  noEchoParametersReadBy,
  type NoEchoPositionSources,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { resolvedThroughParameter } from '../secret-redaction/reference-provenance.js';
import type { BindingFingerprinter } from '../masked-property-fingerprints.js';
import {
  noEchoMacInputBindingsOf,
  noEchoMacParametersOf,
  noEchoMacVerdict,
  noEchoValueMacsFor,
  noEchoValueMacsOf,
  PASSED_SECRET_MACS,
  rawPassedSecretMember,
  type PassedSecretMacsMember,
} from '../noecho-value-macs.js';
import { noEchoPositionSources } from './noecho.js';
import { DROPPED_PASSED_SECRET_MACS } from '../passed-secret-marks.js';
import { withSecretResends } from '../secret-resends.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import type { SecretResend } from '../../types/state/resource-state.js';
import { readsOnlyNoEchoParameters } from './update/noecho-macs.js';

export { noEchoPositionSources };

export async function awaitNoEchoMacsFor(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined,
  conditions: Record<string, boolean> | undefined
): Promise<void> {
  const macs = engine.noEchoRun.noEchoMacs;
  if (macs === undefined || template === undefined) return;
  const declared = template.Resources;
  if (declared === null || typeof declared !== 'object' || !Object.hasOwn(declared, logicalId)) {
    return;
  }
  const sources = noEchoPositionSources(engine.noEchoRun, resources, template, conditions);
  if (sources === undefined || sources.parameters.size === 0) return;
  if (noEchoParametersReadBy(declared[logicalId]?.Properties ?? {}, sources).length === 0) return;
  await macs.macs({ createKey: true });
}

/**
 * Whether a row is planned only because a `NoEcho` value may have moved, and the MACs of the nested
 * stacks it comes from prove that it did not. A resource that takes the parameter itself is not
 * proven: the engine compares it with AWS and needs every value it reads for that.
 */
export function unmovedNoEchoRows(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  changes: ReadonlyMap<string, ResourceChange>,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined
): (change: ResourceChange) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  const sources = noEchoPositionSources(engine.noEchoRun, resources, template, conditions);
  const taken = (logicalId: string, key: string): unknown =>
    takenFnIfArms(template.Resources[logicalId]?.Properties?.[key], conditions ?? {});
  const held = async (change: ResourceChange, key: string): Promise<boolean> => {
    const record = resources[change.logicalId];
    if (change.resourceType !== NESTED_STACK_RESOURCE_TYPE || record === undefined) return false;
    const recorded = noEchoValueMacsOf(record).get(key);
    if (recorded === undefined || sources === undefined) return false;
    const value = taken(change.logicalId, key);
    const current = await engine.noEchoRun.noEchoMacs?.macs();
    return (
      noEchoMacVerdict(recorded, noEchoMacParametersOf(value, sources), current) === 'confirmed' &&
      (readsOnlyNoEchoParameters(value, sources.parameters) ||
        noEchoMacInputBindingsOf(record).has(key))
    );
  };
  const decide = async (change: ResourceChange): Promise<boolean> => {
    if (
      change.nestedChildHeal === true ||
      change.nestedStackTagsChanged === true ||
      change.providerReplacement !== undefined ||
      (resources[change.logicalId]?.unsettledProperties?.length ?? 0) > 0 ||
      !onlyRechecks(change)
    ) {
      return false;
    }
    for (const row of change.propertyChanges ?? []) {
      const upstreams = new Set<string>();
      eachAttributeRead(taken(change.logicalId, row.path), (id) => void upstreams.add(id));
      for (const id of upstreams) {
        const upstream = changes.get(id);
        if (upstream === undefined || upstream.changeType === 'NO_CHANGE') continue;
        if (id === change.logicalId || !(await unmoved(upstream))) return false;
      }
      if (row.noEchoPromoted === true && !(await held(change, row.path))) return false;
    }
    return true;
  };
  const unmoved = (change: ResourceChange): Promise<boolean> => {
    let answer = answers.get(change.logicalId);
    if (answer === undefined) {
      answer = change.changeType === 'UPDATE' ? decide(change) : Promise.resolve(false);
      answers.set(change.logicalId, answer);
    }
    return answer;
  };
  return unmoved;
}

/** Fills `readersToSend`, for the nested stacks whose `NoEcho` value is not proven unmoved. */
export async function noteReadersToSend(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  unmoved: (change: ResourceChange) => Promise<boolean>
): Promise<void> {
  const readersOf = new Map<string, Set<string>>();
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const value = takenFnIfArms(template.Resources[logicalId]?.Properties, conditions ?? {});
    eachAttributeRead(value, (target) => {
      if (target === logicalId || changes.get(target)?.changeType !== 'UPDATE') return;
      readersOf.set(target, (readersOf.get(target) ?? new Set()).add(logicalId));
    });
  }
  for (const id of readersOf.keys()) {
    const change = changes.get(id)!;
    const takesNoEcho = change.propertyChanges?.some((row) => row.noEchoPromoted === true) === true;
    if (
      change.resourceType !== NESTED_STACK_RESOURCE_TYPE ||
      !takesNoEcho ||
      (await unmoved(change))
    ) {
      continue;
    }
    const all = new Set<string>();
    const pending = [id];
    while (pending.length > 0) {
      for (const reader of readersOf.get(pending.pop()!) ?? []) {
        if (all.has(reader) || reader === id) continue;
        all.add(reader);
        pending.push(reader);
      }
    }
    engine.noEchoRun.readersToSend.set(id, all);
  }
}

export function noEchoMacCover(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  desiredProps: Record<string, unknown>,
  sources: () => NoEchoPositionSources | undefined
): ReadonlyMap<string, ReadonlySet<string>> {
  const cover = new Map<string, ReadonlySet<string>>();
  if (engine.noEchoRun.noEchoMacs === undefined) return cover;
  const positions = sources();
  if (positions === undefined || positions.parameters.size === 0) return cover;
  for (const key of Object.keys(desiredProps)) {
    const value = desiredProps[key];
    const parameters = noEchoMacParametersOf(value, positions);
    if (parameters.length === 0 || readsOnlyNoEchoParameters(value, positions.parameters)) continue;
    cover.set(key, new Set(parameters));
  }
  return cover;
}

/**
 * A nested stack is entered where its parameters read a reference through a parameter or a
 * mapping: only a resource in it tells whether a rotated value is sent.
 */
export function boundCover(
  resourceType: string,
  secrets: RecordedSecretValues | undefined,
  cover: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlyMap<string, ReadonlySet<string>> {
  const enters =
    resourceType === NESTED_STACK_RESOURCE_TYPE &&
    secrets !== undefined &&
    resolvedThroughParameter(secrets);
  return enters ? new Map() : cover;
}

export async function noEchoMacInputBindingsFor(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  cover: ReadonlyMap<string, ReadonlySet<string>>,
  fingerprinter: BindingFingerprinter | undefined,
  stampable: Readonly<Record<string, string>> | undefined
): Promise<ReadonlyMap<string, string>> {
  const bindings = new Map<string, string>();
  engine.noEchoRun.noEchoMacInputBindings.delete(logicalId);
  if (fingerprinter === undefined || stampable === undefined) return bindings;
  for (const key of cover.keys()) {
    if (!Object.hasOwn(stampable, key)) continue;
    const binding = await fingerprinter.binding(key).catch(() => undefined);
    if (binding !== undefined) bindings.set(key, binding);
  }
  if (bindings.size > 0) engine.noEchoRun.noEchoMacInputBindings.set(logicalId, bindings);
  return bindings;
}

export async function passedSecretMacEntriesFor(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  fingerprinter: BindingFingerprinter | undefined,
  stampable: Readonly<Record<string, string>> | undefined
): Promise<void> {
  const run = engine.noEchoRun;
  run.passedSecretMacEntries.delete(logicalId);
  if (fingerprinter === undefined || stampable === undefined) return;
  if (run.passedSecretParameters.size === 0 || run.noEchoMacs === undefined) return;
  const entries = new Map<string, PassedSecretMacsMember>();
  for (const [key, stamped] of Object.entries(stampable)) {
    const bound = await fingerprinter.passedSecretBinding(key).catch(() => undefined);
    if (bound?.fingerprint === undefined || bound.fingerprint !== stamped) continue;
    const macs = noEchoValueMacsFor(
      bound.parameters,
      await run.noEchoMacs.macs({ createKey: true })
    );
    if (macs !== undefined) entries.set(key, { fingerprint: bound.fingerprint, macs });
  }
  if (entries.size > 0) run.passedSecretMacEntries.set(logicalId, entries);
}

export function keptNoEchoMacSink(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  noEchoOnly: ReadonlySet<string>,
  sent?: ReadonlySet<string>
): (propertyName: string) => void {
  if (sent !== undefined) engine.noEchoRun.noEchoMacSent.set(logicalId, new Set(sent));
  return (propertyName) => {
    if (!noEchoOnly.has(propertyName)) return;
    let kept = engine.noEchoRun.noEchoMacKept.get(logicalId);
    if (kept === undefined) {
      kept = new Set<string>();
      engine.noEchoRun.noEchoMacKept.set(logicalId, kept);
    }
    kept.add(propertyName);
  };
}

export function noEchoUpdateContext(
  engine: Pick<DeployEngine, 'noEchoRun' | 'secretsRun'>,
  logicalId: string,
  noEchoOnly: ReadonlySet<string>,
  sent: ReadonlySet<string>
): Pick<UpdateContext, 'noEchoOnlyChangedProperties' | 'keptNoEchoOnlyProperty'> {
  return {
    noEchoOnlyChangedProperties: noEchoOnly,
    keptNoEchoOnlyProperty: keptNoEchoMacSink(
      engine,
      logicalId,
      noEchoOnly,
      // A whole-resource write sends each secret, whatever the update changes.
      new Set([...sent, ...(engine.secretsRun.sentVerdicts.get(logicalId)?.keys.keys() ?? [])])
    ),
  };
}

export function carriedNoEchoMacs(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  current: ResourceState,
  wasReplaced: boolean | undefined
): Pick<ResourceState, 'noEchoValueMacs'> {
  engine.noEchoRun.noEchoMacSent.delete(logicalId);
  if (wasReplaced === true) engine.noEchoRun.noEchoMacKept.delete(logicalId);
  return wasReplaced === true || current.noEchoValueMacs === undefined
    ? {}
    : { noEchoValueMacs: current.noEchoValueMacs };
}

/**
 * AWS may hold what a failed update sent already, and then no later plan sees that the value moved:
 * the mark makes the next deploy send the key, and with it the readers.
 */
export function dropFailedUpdateMacs(
  engine: Pick<DeployEngine, 'noEchoRun' | 'secretsRun' | 'replacementRun'>,
  resources: Record<string, ResourceState>,
  only?: string
): void {
  const run = engine.noEchoRun;
  let sources: NoEchoPositionSources | undefined;
  for (const [logicalId, sent] of run.noEchoMacSent) {
    if (only !== undefined && logicalId !== only) continue;
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    if (record === undefined) continue;
    const { keys } = engine.secretsRun.sentVerdicts.get(logicalId) ?? {};
    const macs: Record<string, unknown> = { ...record.noEchoValueMacs };
    const marks: Array<[string, SecretResend]> = [];
    const desired = run.constructPathTemplate?.Resources[logicalId]?.Properties;
    sources ??= noEchoPositionSources(run, resources);
    for (const key of sent) {
      const move = keys?.get(key) ?? 'unknown';
      const recorded = record.properties?.[key];
      if (move !== 'same' && (holdsMaskLeaf(recorded) || valueMentionsDynamicReference(recorded))) {
        // After a refusal, a rollback that puts every producer back undoes the move; a parameter
        // has none.
        const refused = engine.secretsRun.refusedByAws.has(logicalId);
        const producers = new Set<string>();
        // The rollback of a nested stack tells whether it undid all of it.
        const undoable = refused || record.resourceType === 'AWS::CloudFormation::Stack';
        if (undoable && noEchoMacParametersOf(desired?.[key], sources).length === 0) {
          eachAttributeRead(desired?.[key], (id) => {
            const planned = engine.replacementRun.plan?.get(id)?.changeType;
            if (planned !== 'NO_CHANGE') producers.add(id);
          });
        }
        // A refused property written as its own reference reads as it is.
        if (!refused || producers.size > 0 || holdsMaskLeaf(recorded)) {
          marks.push([
            key,
            { move, ...(producers.size > 0 && { producers: [...producers].sort() }) },
          ]);
        }
      }
      if (!Object.hasOwn(macs, key) || (move === 'same' && keys?.has(key) === true)) continue;
      // The key must never read as a record that never had a passed-secret member.
      if (rawPassedSecretMember(record, key) !== undefined) {
        macs[key] = { [PASSED_SECRET_MACS]: { ...DROPPED_PASSED_SECRET_MACS } };
      } else {
        delete macs[key];
      }
    }
    // A second call would take the mark for one of an earlier run.
    run.noEchoMacSent.delete(logicalId);
    const { noEchoValueMacs: _dropped, ...rest } = record;
    resources[logicalId] = withSecretResends(
      (Object.keys(macs).length > 0 ? { ...rest, noEchoValueMacs: macs } : rest) as ResourceState,
      marks
    );
  }
}
