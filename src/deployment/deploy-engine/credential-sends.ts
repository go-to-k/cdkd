import type { DeployEngine } from '../deploy-engine.js';
import { unsentCredentialKeysOf } from '../create-only-credential-reads.js';
import type { ResourceUpdateResult } from '../../types/resource/results.js';

/** One completed in-place write of this deploy: the top-level properties it sent. */
export interface CompletedSend {
  physicalId: string;
  properties: ReadonlySet<string>;
}

/**
 * Records the properties a completed in-place update SENT: the changed keys handed to the
 * provider, less every key a provider or cdkd left unsent. A value sent this deploy is never a
 * superseded copy's credential, so it proves the holder moved off that copy.
 */
export function recordCompletedSend(
  engine: Pick<DeployEngine, 'replacementRun' | 'noEchoRun'>,
  stackName: string,
  logicalId: string,
  physicalId: string,
  handed: ReadonlySet<string>,
  unsentWriteOnly: ReadonlySet<string> | undefined,
  result: Pick<ResourceUpdateResult, 'sentTopLevelKeys' | 'leftUnsettled' | 'withheld'> = {}
): void {
  const kept = engine.noEchoRun.noEchoMacKept.get(logicalId);
  const unsent = unsentCredentialKeysOf(engine, stackName, logicalId);
  const written =
    result.sentTopLevelKeys === undefined ? undefined : new Set(result.sentTopLevelKeys);
  const notTaken = [
    ...(unsentWriteOnly ?? []),
    ...(result.leftUnsettled ?? []),
    ...(result.withheld ?? []).map((entry) => entry.path),
  ];
  const leftOut = (key: string): boolean =>
    kept?.has(key) === true ||
    unsent?.has(key) === true ||
    (written !== undefined && !written.has(key)) ||
    notTaken.some((path) => path === key || path.split('.')[0] === key);
  const properties = new Set([...handed].filter((key) => !leftOut(key)));
  engine.replacementRun.completedSends.set(logicalId, { physicalId, properties });
}

/** Whether this deploy completed a write of `physicalId` that sent every one of `properties`. */
export function sentAll(
  engine: Pick<DeployEngine, 'replacementRun'>,
  logicalId: string,
  physicalId: string | undefined,
  properties: readonly string[] | undefined
): boolean {
  if (properties === undefined || properties.length === 0 || physicalId === undefined) return false;
  const send = engine.replacementRun.completedSends.get(logicalId);
  return send?.physicalId === physicalId && properties.every((key) => send.properties.has(key));
}
