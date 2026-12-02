import type { UpdateContext } from '../../../types/resource.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { asRecord } from './shared.js';

/**
 * go-to-k/cdkd#7538: what an `AWS::Pipes::Pipe` update sends for a
 * `KmsKeyIdentifier` or `LogConfiguration` the desired bag does not declare.
 *
 * A TEMPLATE that removes one sends nothing: `UpdatePipe` merges (an omitted
 * field keeps the live value), and CloudFormation keeps both on removal (real
 * CloudFormation A/B, us-east-1: the customer managed key stayed, and logging
 * stayed at ERROR to its log group). So a record without one says nothing
 * about what AWS holds, and the callers that must still converge it read a
 * recorded AWS reading instead (`readCurrentState` always emits both, `''` /
 * `{}` while unset):
 *
 * - a rollback revert (`replayingState`) of a failed record that declared it
 *   or left it unsettled: the RESTORED record's `restoredObservedProperties`;
 * - a template-path update finding the key UNSETTLED (go-to-k/cdkd#5487: a
 *   change of cdkd's own a failed deploy gave up on): the CURRENT record's
 *   `currentRecordObservedProperties`, which a failed update does not refresh;
 * - no usable reading (no snapshot, a redacted or malformed value): send
 *   nothing and say so — `replayingState` alone never licenses changing the
 *   live setting;
 * - a `cdkd drift --revert` (`desiredFromAwsReadback`) is left alone: its
 *   desired bag is a readback, which declares both.
 *
 * One deliberate departure, as #7586 took for API Gateway: a kept
 * `KmsKeyIdentifier` naming an `AWS::KMS::Key` this same deploy deletes from
 * the stack (`UpdateContext.removedInThisDeploy`) is DETACHED — `''`, the
 * AWS owned key. CloudFormation keeps the reference and schedules the key's
 * deletion, and the pipe then silently stops delivering (real CloudFormation
 * A/B, us-east-1: stack UPDATE_COMPLETE, pipe RUNNING, a message stayed in
 * flight until the key was re-enabled). A kept `LogConfiguration` whose log
 * group goes in the same deploy is kept, as CloudFormation does: the pipe
 * still delivered, and a later `UpdatePipe` was accepted.
 */

export const PIPE_KEPT_ON_REMOVAL = ['KmsKeyIdentifier', 'LogConfiguration'] as const;

type KeptKey = (typeof PIPE_KEPT_ON_REMOVAL)[number];

/** `UpdatePipe`'s log levels; `{}` is the read-back placeholder for none. */
const LOG_LEVELS: ReadonlySet<string> = new Set(['OFF', 'ERROR', 'INFO', 'TRACE']);

/** A snapshot reading usable as the value to send, or `undefined`. */
const RESTORABLE: Record<KeptKey, (observed: unknown) => unknown> = {
  // `''` is the AWS owned key, what the read-back emits for none.
  KmsKeyIdentifier: (observed) => (typeof observed === 'string' ? observed : undefined),
  LogConfiguration: (observed) => {
    const config = asRecord(observed);
    if (config === undefined) return undefined;
    if (Object.keys(config).length === 0) return config;
    const level = config['Level'];
    return typeof level === 'string' && LOG_LEVELS.has(level) ? config : undefined;
  },
};

/** The key id a `KmsKeyIdentifier` names directly: a key id or a key ARN (not an alias). */
export function keyIdOf(identifier: unknown): string | undefined {
  if (typeof identifier !== 'string' || identifier === '') return undefined;
  const arn = /^arn:[^:]+:kms:[^:]*:\d{12}:key\/(.+)$/.exec(identifier);
  if (arn) return arn[1];
  return identifier.startsWith('alias/') || identifier.startsWith('arn:') ? undefined : identifier;
}

/** The desired bag `update()` diffs and sends, and the kept keys it must not diff. */
export interface PipeKeptRemovals {
  /** `properties` with each kept key the update converges set to its value. */
  readonly desired: Record<string, unknown>;
  /**
   * Kept keys the desired bag omits whose live value stays: `update()` leaves
   * them out of the diff (a removal alone sends no `UpdatePipe`) and the call.
   */
  readonly unsent: ReadonlySet<string>;
  /** Kept keys set from a recorded reading (not the template), for {@link isUnusableKeyRefusal}. */
  readonly restored: ReadonlySet<string>;
}

/**
 * @param label `<logicalId>`, for the warning.
 */
export function withPipeKeptRemovals(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  context: UpdateContext | undefined,
  warn: (message: string) => void,
  label: string
): PipeKeptRemovals {
  const desired: Record<string, unknown> = { ...properties };
  const unsent = new Set<string>();
  const restored = new Set<string>();
  if (context?.desiredFromAwsReadback === true) return { desired, unsent, restored };
  for (const key of PIPE_KEPT_ON_REMOVAL) {
    if (desired[key] !== undefined) continue;
    const unsettled = context?.unsettledProperties?.has(key) === true;
    const previous = previousProperties[key];
    if (context?.replayingState === true) {
      // A failed record that neither declared nor touched it changed nothing.
      if (previous === undefined && !unsettled) continue;
      converge(key, context.restoredObservedProperties, 'restored');
      continue;
    }
    if (key === 'KmsKeyIdentifier' && keyLeavesWithThisDeploy(previous, unsettled, context)) {
      desired[key] = '';
      continue;
    }
    if (unsettled) {
      converge(key, context?.currentRecordObservedProperties, 'unsettled');
      continue;
    }
    if (previous !== undefined) unsent.add(key);
  }
  return { desired, unsent, restored };

  function converge(
    key: KeptKey,
    snapshot: Readonly<Record<string, unknown>> | undefined,
    arm: 'restored' | 'unsettled'
  ): void {
    const observed = snapshot?.[key];
    const value =
      observed === undefined || isRedactedRecordedValue(observed)
        ? undefined
        : RESTORABLE[key](observed);
    if (value !== undefined) {
      desired[key] = value;
      restored.add(key);
      return;
    }
    unsent.add(key);
    warn(
      safeMsg`Pipe ${label}: the ${arm === 'restored' ? 'restored template' : 'template'} declares ` +
        `no ${key} and cdkd recorded no usable pre-deploy reading of it, so the live ${key} ` +
        `stays as it is. Declare ${key} to set it.`
    );
  }
}

/**
 * Whether a key the pipe may hold is an `AWS::KMS::Key` this deploy deletes
 * from the stack: the previous side's (the template's, or AWS's live value
 * when the key is unsettled), the record's observed reading (a key an EARLIER
 * deploy's removal kept), and, for an unsettled key, the current record's
 * reading the unsettled arm would converge to. Each is checked on its own: a
 * detach whose settle wait failed leaves `''` on the previous side while the
 * readings still name the leaving key.
 */
function keyLeavesWithThisDeploy(
  previous: unknown,
  unsettled: boolean,
  context: UpdateContext | undefined
): boolean {
  const removed = context?.removedInThisDeploy;
  if (removed === undefined) return false;
  const candidates = [
    previous,
    context?.recordObservedProperties?.['KmsKeyIdentifier'],
    unsettled ? context?.currentRecordObservedProperties?.['KmsKeyIdentifier'] : undefined,
  ];
  return candidates.some((kept) => {
    if (isRedactedRecordedValue(kept)) return false;
    const keyId = keyIdOf(kept);
    return keyId !== undefined && removed('AWS::KMS::Key', keyId) !== undefined;
  });
}

/**
 * Whether `error` is `UpdatePipe` refusing a customer managed key that is
 * disabled or pending deletion (measured, us-east-1:
 * `ValidationException: arn:aws:kms:...:key/<id> is disabled.`). A recorded
 * reading can name such a key — one a later deploy deleted — so the update
 * re-sends without the restored key and warns, keeping the live one.
 */
export function isUnusableKeyRefusal(error: unknown, sentKey?: string): boolean {
  if (!(error instanceof Error) || error.name !== 'ValidationException') return false;
  const refused = /:key\/([^\s]+) is (?:disabled|pending deletion)/i.exec(error.message)?.[1];
  if (refused === undefined) return false;
  if (sentKey === undefined) return true;
  // Only a refusal of the key sent: `''` (the AWS owned key) refused over the
  // CURRENT key, or another key's id, is not the restored key's refusal. An
  // alias names no key id, so its refusal is taken as its own.
  if (sentKey === '') return false;
  const sentId = keyIdOf(sentKey);
  return sentId === undefined || sentId === refused;
}
