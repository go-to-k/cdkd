import type { DeployEngine } from '../deploy-engine.js';
import { unsentCredentialKeysOf } from '../create-only-credential-reads.js';
import { supersededResourcesOf } from '../superseded-resources.js';
import type { ResourceUpdateResult } from '../../types/resource/results.js';

/** One completed in-place write of this deploy: the paths its provider declared written whole. */
export interface CompletedSend {
  physicalId: string;
  paths: ReadonlyArray<readonly string[]>;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Records the paths a completed in-place update's provider declared it wrote whole, less any under
 * a key left unsent or unsettled. Only while the stack holds a credential-held copy: a value this
 * deploy wrote is never that superseded copy's credential, so it proves its holder moved off.
 */
export function recordCompletedSend(
  engine: Pick<DeployEngine, 'replacementRun' | 'noEchoRun'>,
  stackName: string,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  result: Pick<ResourceUpdateResult, 'wroteWholeValuesAt' | 'leftUnsettled' | 'withheld'>
): void {
  const declared = result.wroteWholeValuesAt;
  if (declared === undefined || declared.length === 0 || resourceType === NESTED_STACK_TYPE) return;
  const run = engine.replacementRun;
  if (!supersededResourcesOf(run.supersededHost).some((e) => e.heldForCredentialReaders)) return;
  const kept = engine.noEchoRun.noEchoMacKept.get(logicalId);
  const unsent = unsentCredentialKeysOf(engine, stackName, logicalId);
  const notTaken = new Set(
    [...(result.leftUnsettled ?? []), ...(result.withheld ?? []).map((entry) => entry.path)].map(
      (path) => path.split('.')[0]
    )
  );
  const paths = declared.filter((path) => {
    const key = path[0];
    return (
      typeof key === 'string' &&
      path.every((segment) => typeof segment === 'string') &&
      kept?.has(key) !== true &&
      unsent?.has(key) !== true &&
      !notTaken.has(key)
    );
  });
  if (paths.length === 0) return;
  run.completedSends ??= new Map();
  run.completedSends.set(logicalId, { physicalId, paths });
}

const covers = (written: readonly string[], position: readonly string[]): boolean =>
  written.length <= position.length && written.every((segment, i) => segment === position[i]);

/**
 * Whether this deploy completed a write of `physicalId` that wrote the holder's value whole: at its
 * recorded position, or each of its top-level properties when no position is known.
 */
export function sentOver(
  engine: Pick<DeployEngine, 'replacementRun'>,
  holder: {
    logicalId: string;
    physicalId: string | undefined;
    path?: readonly string[] | undefined;
    properties?: readonly string[] | undefined;
  }
): boolean {
  if (holder.physicalId === undefined) return false;
  const send = engine.replacementRun.completedSends?.get(holder.logicalId);
  if (send === undefined || send.physicalId !== holder.physicalId) return false;
  if (holder.path !== undefined && holder.path.length > 0) {
    const position = holder.path;
    return send.paths.some((written) => covers(written, position));
  }
  const properties = holder.properties;
  if (properties === undefined || properties.length === 0) return false;
  return properties.every((key) => send.paths.some((written) => covers(written, [key])));
}
