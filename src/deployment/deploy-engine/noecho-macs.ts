import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate, UpdateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  noEchoParametersReadBy,
  type NoEchoPositionSources,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import { resolvedThroughParameter } from '../secret-redaction/reference-provenance.js';
import type { BindingFingerprinter } from '../masked-property-fingerprints.js';
import {
  DROPPED_PASSED_SECRET_MACS,
  noEchoMacParametersOf,
  noEchoValueMacsFor,
  PASSED_SECRET_MACS,
  rawPassedSecretMember,
  type PassedSecretMacsMember,
} from '../noecho-value-macs.js';
import { createOnlyByValueKeys } from '../../provisioning/write-only-refused-on-update.js';
import { noEchoPositionSources } from './noecho.js';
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
  stampable: Readonly<Record<string, string>> | undefined,
  createKey = true
): Promise<void> {
  const run = engine.noEchoRun;
  run.passedSecretMacEntries.delete(logicalId);
  if (fingerprinter === undefined || stampable === undefined) return;
  if (run.passedSecretParameters.size === 0 || run.noEchoMacs === undefined) return;
  const entries = new Map<string, PassedSecretMacsMember>();
  for (const [key, stamped] of Object.entries(stampable)) {
    const bound = await fingerprinter.passedSecretBinding(key).catch(() => undefined);
    if (bound?.fingerprint === undefined || bound.fingerprint !== stamped) continue;
    const macs = noEchoValueMacsFor(bound.parameters, await run.noEchoMacs.macs({ createKey }));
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
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  noEchoOnly: ReadonlySet<string>,
  sent: ReadonlySet<string>,
  changedAsWritten: ReadonlySet<string> | undefined
): Pick<UpdateContext, 'noEchoOnlyChangedProperties' | 'keptNoEchoOnlyProperty'> {
  return {
    noEchoOnlyChangedProperties: noEchoOnly,
    // A provider may leave any key unsent that it cannot tell was changed.
    keptNoEchoOnlyProperty: keptNoEchoMacSink(
      engine,
      logicalId,
      changedAsWritten === undefined
        ? noEchoOnly
        : new Set([...sent].filter((key) => !changedAsWritten.has(key))),
      sent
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

export function dropFailedUpdateMacs(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  resources: Record<string, ResourceState>,
  only?: string
): void {
  for (const [logicalId, sent] of engine.noEchoRun.noEchoMacSent) {
    if (only !== undefined && logicalId !== only) continue;
    const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    const macs = record?.noEchoValueMacs;
    if (record === undefined || macs === undefined) continue;
    // AWS still holds the value of a key it takes only at create.
    const createOnly = createOnlyByValueKeys(record.resourceType, record.properties ?? {});
    // A dropped passed-secret member stays as one: the key must never read as a record that never
    // had one.
    const left = Object.fromEntries(
      Object.entries(macs).flatMap(([key, entry]) =>
        !sent.has(key) || createOnly.includes(key)
          ? [[key, entry]]
          : rawPassedSecretMember(record, key) !== undefined
            ? [[key, { [PASSED_SECRET_MACS]: { ...DROPPED_PASSED_SECRET_MACS } }]]
            : []
      )
    );
    const { noEchoValueMacs: _dropped, ...rest } = record;
    resources[logicalId] = (
      Object.keys(left).length > 0 ? { ...rest, noEchoValueMacs: left } : rest
    ) as ResourceState;
  }
}
