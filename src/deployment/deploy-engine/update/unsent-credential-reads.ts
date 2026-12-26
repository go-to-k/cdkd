import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import { asIsMessage, displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { isOwedOnly } from '../../create-only-credential-reads.js';
import { publicPartsUnchanged } from '../../owed-public-parts.js';
import { recreateDirectionFor } from '../routing.js';
import type { resolveUpdateInputs } from './resolve-inputs.js';
import { eachAttributeRead } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import { isRunAgainKey, secretResendOf, withSecretResends } from '../../secret-resends.js';
import type { SecretResend } from '../../../types/state/resource-state.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { isCreateOnlyCredentialAttribute } from '../../../provisioning/create-only-credential-attributes.js';
import type { RedactedAttributeRead } from '../../intrinsic-resolver/context/refusals.js';
import { supplyAgain } from '../owed-readers.js';
import { outputGenerationsOf } from '../output-generations.js';
import { NESTED_STACK_TYPE } from '../../masked-property-fingerprints/input-walk.js';
import type { SecretMove } from '../sent-verdicts.js';

/**
 * Leaves an update that reads a value nothing can read again, where main's deploy goes on: only a
 * mark asks to send it, or an older cdkd held the value in the clear. It stays marked and is named
 * at each deploy. False where every deploy refuses such a read.
 */
export async function leavesUnresolvedReads(
  engine: DeployEngine,
  update: {
    stackName: string;
    logicalId: string;
    change: ResourceChange;
    resolved: Awaited<ReturnType<typeof resolveUpdateInputs>>;
    unsettledNames: ReadonlySet<string>;
    conditions: Record<string, boolean> | undefined;
    readMoveOf: (key: string) => SecretMove;
    /** Whether each `NoEcho` parameter the property reads is proven to be the one AWS holds. */
    parametersHeld: (key: string) => boolean;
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
    recreateDirectionFor(engine.options, update.stackName, logicalId) !== undefined
  ) {
    return false;
  }
  const taken = (key: string): unknown => takenFnIfArms(desired[key], update.conditions ?? {});
  const owedOnly = async (pc: PropertyChange): Promise<boolean> =>
    update.parametersHeld(pc.path) &&
    (await resolved.sameReferences(pc.path)) &&
    (pc.inPlacePropagated === true
      ? publicPartsUnchanged(record, pc.path, {
          recorded: record.properties?.[pc.path],
          value: resolved.resolvedProps[pc.path],
          template: taken(pc.path),
          inputFingerprint: await resolved.inputFingerprintOf?.(pc.path),
        })
      : isOwedOnly(pc, record, desired));
  const runsAgain = (key: string): boolean => isRunAgainKey(record.resourceType, key);
  let edited =
    change.propertyChanges === undefined ||
    engine.replacementRun.resentUpdates.has(logicalId) ||
    [...update.unsettledNames].some((key) => !runsAgain(key));
  for (const pc of change.propertyChanges ?? []) {
    if (pc.unsettled !== true || !runsAgain(pc.path)) edited ||= !(await owedOnly(pc));
  }
  const marked = edited || update.unsettledNames.size > 0;
  if (edited && reads.some((read) => alwaysMasked(read, context.resources))) return false;

  const redacted = new Set(reads.map((read) => JSON.stringify([read.logicalId, read.key])));
  const left: Array<[string, SecretResend]> = [];
  const shown = new Set<string>();
  const producers = new Set<string>();
  for (const key of Object.keys(desired)) {
    const here: string[] = [];
    eachAttributeRead(taken(key), (target, name) => {
      if (!redacted.has(JSON.stringify([target, name]))) return;
      here.push(safeMsg`${displayIdent(target)}.${name ?? ''}`);
      producers.add(target);
    });
    if (here.length === 0) continue;
    const now = readMoveOf(key);
    const owed = secretResendOf(record, key);
    if (now === 'same' && owed === undefined && !marked) continue;
    left.push([key, owed ?? { move: now === 'moved' ? 'moved' : 'unknown' }]);
    for (const read of here) shown.add(read);
  }
  if (left.length === 0) return !marked;
  update.stateResources[logicalId] = withSecretResends(
    update.stateResources[logicalId] ?? record,
    left.filter(([key]) => {
      const recorded = record.properties?.[key];
      return (
        secretResendOf(record, key) === undefined &&
        (holdsMaskLeaf(recorded) || valueMentionsDynamicReference(recorded))
      );
    })
  );
  const keys = left.map(([key]) => key);
  const { nestedOutputSupply } = engine.secretsRun;
  let credentials = nestedOutputSupply?.isCredential !== undefined;
  for (const { kind, logicalId: target, key } of reads) {
    credentials &&=
      kind === 'attribute' &&
      target !== undefined &&
      key !== undefined &&
      (await nestedOutputSupply!.isCredential!(target, key));
  }
  if (credentials) {
    warnOfUnsentCredential(engine, logicalId, keys, [...shown]);
    return true;
  }
  engine.logger.warn(
    safeMsg`${displayIdent(logicalId)}: ${keys.map((key) => displayIdent(key)).join(', ')} was not sent: cdkd cannot read ${[...shown].join(', ')} again, and AWS may hold an earlier value there. ` +
      safeMsg`${asIsMessage(readersBehind(logicalId, context))}` +
      (edited ? safeMsg`No other change of ${displayIdent(logicalId)} was sent either. ` : '') +
      safeMsg`To send it, ${asIsMessage(supplyAgain(producers, context))}. Each deploy until then says this again.`
  );
  return true;
}

/** Names what reads a masked value of `logicalId`, directly or not: it stays behind as well. */
function readersBehind(
  logicalId: string,
  { template, resources }: { template: CloudFormationTemplate; resources: Resources }
): string {
  const behind = new Set([logicalId]);
  for (const id of behind) {
    for (const [reader, { Properties }] of Object.entries(template.Resources ?? {})) {
      if (!holdsMaskLeaf(resources[reader]?.properties)) continue;
      eachAttributeRead(Properties, (target, name) => {
        if (target === id && name !== undefined) behind.add(reader);
      });
    }
  }
  behind.delete(logicalId);
  if (behind.size === 0) return '';
  const names = [...behind].map((id) => displayIdent(id)).join(', ');
  return safeMsg`What reads ${displayIdent(logicalId)} may be behind too: ${names}. `;
}

type Resources = Readonly<Record<string, ResourceState>>;

/** Whether an older cdkd would have stored the value `read` serves as `***` too, and refuses it. */
function alwaysMasked(read: RedactedAttributeRead, resources: Resources): boolean {
  if (read.kind !== 'attribute' || read.declaredNoEcho === true) return true;
  const producer = resources[read.logicalId ?? ''];
  const name = read.key ?? '';
  if (producer === undefined || isCreateOnlyCredentialAttribute(producer.resourceType, name)) {
    return true;
  }
  if (read.unresolvedReferences !== undefined || read.cutReference === true) return false;
  if (producer.resourceType === NESTED_STACK_TYPE) {
    const known = outputGenerationsOf(producer.nestedOutputGenerations);
    return !Object.hasOwn(known, name.replace(/^Outputs\./, ''));
  }
  // Masked for what its producer was given, or else declared `NoEcho` in an older record.
  return !holdsMaskLeaf(producer.properties) && !valueMentionsDynamicReference(producer.properties);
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
