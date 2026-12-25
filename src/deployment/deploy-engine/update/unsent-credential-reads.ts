import type { DeployEngine } from '../../deploy-engine.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { isOwedOnly } from '../../create-only-credential-reads.js';
import { publicPartsUnchanged } from '../../owed-public-parts.js';
import { recreateDirectionFor } from '../routing.js';
import type { resolveUpdateInputs } from './resolve-inputs.js';
import { eachAttributeRead } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import { secretResendOf, withSecretResends } from '../../secret-resends.js';
import type { SecretResend } from '../../../types/state/resource-state.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import type { SecretMove } from '../sent-verdicts.js';

/**
 * Whether an update that only a possible move asks for reads nothing but credentials AWS returned
 * once and this run did not create. Nothing can send those, so it is left, and named unless every
 * one is proven the one AWS holds. A refusal would stop each deploy of the stack until the
 * credential is rotated.
 */
export async function leavesCredentialReads(
  engine: DeployEngine,
  update: {
    stackName: string;
    logicalId: string;
    change: ResourceChange;
    resolved: Awaited<ReturnType<typeof resolveUpdateInputs>>;
    unsettledNames: ReadonlySet<string>;
    conditions: Record<string, boolean> | undefined;
    readMoveOf: (key: string) => SecretMove;
    stateResources: Record<string, ResourceState>;
  }
): Promise<boolean> {
  const { logicalId, change, resolved, readMoveOf } = update;
  const { currentResource: record, desiredProps: desired, context } = resolved;
  const reads = context.redactedAttributeReads ?? [];
  if (
    reads.length === 0 ||
    resolved.typeChanged ||
    resolved.lostChild !== undefined ||
    update.unsettledNames.size > 0 ||
    recreateDirectionFor(engine.options, update.stackName, logicalId) !== undefined
  ) {
    return false;
  }
  const rows = change.propertyChanges ?? [];
  const asRecorded = async (pc: PropertyChange): Promise<boolean> =>
    publicPartsUnchanged(record, pc.path, {
      recorded: record.properties?.[pc.path],
      value: resolved.resolvedProps[pc.path],
      template: takenFnIfArms(desired[pc.path], update.conditions ?? {}),
      inputFingerprint: await resolved.inputFingerprintOf?.(pc.path),
      recordedAttributesOf: (id) => update.stateResources[id]?.attributes,
    });
  for (const pc of rows) {
    const owedOnly =
      pc.inPlacePropagated === true ? await asRecorded(pc) : isOwedOnly(pc, record, desired);
    if (!owedOnly) return false;
  }
  const isCredential = async (target: string | undefined, name: string | undefined) => {
    if (target === undefined || name === undefined) return false;
    return (await engine.secretsRun.nestedOutputSupply?.isCredential?.(target, name)) === true;
  };
  for (const read of reads) {
    if (read.kind !== 'attribute' || !(await isCredential(read.logicalId, read.key))) return false;
  }
  const redacted = new Set(reads.map((read) => JSON.stringify([read.logicalId, read.key])));
  const left: Array<[string, SecretResend]> = [];
  const read = new Set<string>();
  for (const [key, value] of Object.entries(desired)) {
    let here = false;
    eachAttributeRead(takenFnIfArms(value, update.conditions ?? {}), (target, name) => {
      if (!redacted.has(JSON.stringify([target, name]))) return;
      here = true;
    });
    if (!here) continue;
    if (!holdsMaskLeaf(record.properties?.[key])) return false;
    const now = readMoveOf(key);
    const owed = secretResendOf(record, key);
    if (now === 'same' && owed === undefined) continue;
    left.push([key, owed ?? { move: now === 'moved' ? 'moved' : 'unknown' }]);
    eachAttributeRead(value, (target, name) => {
      if (redacted.has(JSON.stringify([target, name]))) read.add(`${displayIdent(target)}.${name}`);
    });
  }
  if (left.length === 0) return true;
  update.stateResources[logicalId] = withSecretResends(
    update.stateResources[logicalId] ?? record,
    left.filter(([key]) => secretResendOf(record, key) === undefined)
  );
  warnOfUnsentCredential(
    engine,
    logicalId,
    left.map(([key]) => key),
    [...read]
  );
  return true;
}

/** `reads`: each credential as `Producer.Attribute`. */
export function warnOfUnsentCredential(
  engine: Pick<DeployEngine, 'logger'>,
  logicalId: string,
  keys: readonly string[],
  reads: readonly string[]
): void {
  engine.logger.warn(
    safeMsg`${displayIdent(logicalId)}: ${keys.map((key) => displayIdent(key)).join(', ')} was not sent: AWS may hold an earlier value of ${reads.join(', ')} there, a credential AWS returns only when it is created. ` +
      `To send a value, create a new credential in the same deploy: for an AWS::IAM::AccessKey, ` +
      `change its Serial property. The old key is then deleted, so everything that uses it must ` +
      `switch to the new one.`
  );
}
