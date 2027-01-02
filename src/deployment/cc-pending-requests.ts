import type { FailedOperation } from './rollback-executor.js';
import type { PendingCloudControlRequest } from './rollback-executor/types.js';
import { type CcCreateHistory, CcCreateKeys } from './cc-create-keys.js';
import { sameRecordedId } from './replacement-name-holder/name-keys.js';
import type { RollbackJournal, RollbackJournalSegment } from '../types/rollback-journal.js';
import type { AbandonedRequestOutcome } from '../provisioning/cloud-control-provider.js';
import { logicalIdShown, resourceTypeShown } from '../provisioning/composite-id.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, displaySafe, displayStackName, safeMsg } from '../utils/display-safe.js';
import { CdkdError } from '../utils/error-handler.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { dropFailedCommands } from './rollback-executor/journaled-orphans.js';
import { displacedPhysicalIdShown } from './nested-child-journal.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import { getPrimaryIdentifierFields } from '../provisioning/cc-import-identifier.js';
import { creationTimeProperties } from '../provisioning/cloud-control/created-by-request.js';
import { getTopLevelReadOnlyProperties } from '../provisioning/read-only-properties.js';
import { storedName, type RecordedId } from '../provisioning/stored-name.js';
import { isNameGeneration, looksLikeCdkdGeneratedName } from '../provisioning/resource-name.js';
import type { Logger } from '../types/config.js';

export interface AbandonedRequestReader {
  resumeAbandonedRequest(
    requestToken: string,
    logicalId: string,
    resourceType: string
  ): Promise<AbandonedRequestOutcome>;
  buildResumeCommand(requestToken: string): Promise<string>;
  createdByRequest?(
    resourceType: string,
    identifier: string,
    acceptedAt: number,
    completedAt: number
  ): Promise<boolean | 'unanswered'>;
}

/** The proof for an identifier that is a name: check it again before relying on it later. */
export interface RequestRun {
  readonly acceptedAt: number;
  readonly completedAt: number;
}

export interface PendingRequestJournal {
  loadRollbackJournal(stackName: string, region: string): Promise<RollbackJournal | null>;
  rewriteRollbackJournalFailedOperations(
    stackName: string,
    region: string,
    rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
  ): Promise<number>;
}

type Settlement =
  | { kind: 'orphan'; physicalId: string; unique: boolean }
  | { kind: 'drop' }
  | { kind: 'keep' }
  | { kind: 'resume' };

type PendingOp = FailedOperation & { pendingCloudControlRequest: PendingCloudControlRequest };

export function hasPendingCloudControlRequest(op: FailedOperation): op is PendingOp {
  return op.pendingCloudControlRequest !== undefined;
}

export function pendingRequestCount(journal: RollbackJournal | null | undefined): number {
  return pendingRequests(journal ?? null).size;
}

/** Returns whether the caller must re-read the journal. */
export async function resolvePendingCloudControlRequests(params: {
  journal: PendingRequestJournal;
  loaded: RollbackJournal | null;
  reader: () => AbandonedRequestReader;
  stackName: string;
  region: string;
  command: string;
  logger: Logger;
  otherCopies?: CcCreateHistory['state'];
  stateResources?:
    | Readonly<
        Record<
          string,
          {
            resourceType?: unknown;
            physicalId?: unknown;
            nameGeneration?: unknown;
            nameGenerationHigh?: unknown;
          }
        >
      >
    | undefined;
  stackInstanceId: StackInstanceIdSource;
  /**
   * `resume` returning true keeps the request journaled for the deploy's CREATE to take over;
   * false makes it a proven orphan.
   */
  resume?: (op: FailedOperation, identifier: string, createdWithin?: RequestRun) => boolean;
  onRewritten?: (segments: RollbackJournalSegment[]) => void;
  ownRun?: boolean;
  onlyTokens?: ReadonlySet<string>;
  onSettled?: (requestToken: string, settle: (op: FailedOperation) => FailedOperation) => void;
  identifierUnique?: IdentifierUniqueness;
  beforeSettle?: () => Promise<void>;
  /**
   * For a caller not holding the stack lock: wraps the settle, which re-reads the journal under
   * the lock.
   */
  underLock?: (settle: () => Promise<boolean>) => Promise<boolean>;
}): Promise<boolean> {
  const { journal, stackName, region } = params;
  const ours = (all: Map<string, PendingOp>): Map<string, PendingOp> =>
    params.onlyTokens === undefined
      ? all
      : new Map([...all].filter(([token]) => params.onlyTokens!.has(token)));
  if (ours(pendingRequests(params.loaded)).size === 0) return false;
  const settle = async (): Promise<boolean> => {
    await params.beforeSettle?.();
    let current = params.loaded;
    if (params.underLock) {
      try {
        current = await journal.loadRollbackJournal(stackName, region);
      } catch (error) {
        // Fail closed: a caller that went on would sweep the journal holding the request's only
        // record.
        throw new CdkdError(
          safeMsg`cdkd ${params.command} of ${displayStackName(stackName)} refused: its rollback ` +
            'journal recorded an unsettled Cloud Control CREATE when this run started and cannot ' +
            safeMsg`be read now (${displaySafe(describeAwsFailure(error).summary)}). Nothing was ` +
            'changed; re-run once it can be read.',
          'CC_PENDING_REQUEST_UNREADABLE'
        );
      }
    }
    const pending = ours(pendingRequests(current));
    if (pending.size > 0)
      await settlePending(params, pending, {
        state: params.otherCopies,
        segments: current?.segments,
      });
    return params.underLock !== undefined || pending.size > 0;
  };
  return params.underLock ? params.underLock(settle) : settle();
}

function pendingRequests(loaded: RollbackJournal | null): Map<string, PendingOp> {
  const pending = new Map<string, PendingOp>();
  for (const segment of loaded?.segments ?? []) {
    for (const op of segment.failedOperations ?? []) {
      if (hasPendingCloudControlRequest(op)) {
        pending.set(op.pendingCloudControlRequest.requestToken, op);
      }
    }
  }
  return pending;
}

async function settlePending(
  params: {
    journal: PendingRequestJournal;
    reader: () => AbandonedRequestReader;
    stackName: string;
    region: string;
    command: string;
    logger: Logger;
    stateResources?:
      | Readonly<
          Record<
            string,
            {
              resourceType?: unknown;
              physicalId?: unknown;
              nameGeneration?: unknown;
              nameGenerationHigh?: unknown;
            }
          >
        >
      | undefined;
    stackInstanceId: StackInstanceIdSource;
    resume?: (op: FailedOperation, identifier: string, createdWithin?: RequestRun) => boolean;
    identifierUnique?: IdentifierUniqueness;
    onRewritten?: (segments: RollbackJournalSegment[]) => void;
    ownRun?: boolean;
    onSettled?: (requestToken: string, settle: (op: FailedOperation) => FailedOperation) => void;
  },
  pending: Map<string, PendingOp>,
  history: CcCreateHistory
): Promise<void> {
  const { journal, stackName, region, command, logger } = params;
  const reader = params.reader();
  const isUnique = params.identifierUnique ?? ccIdentifierIsUnique;
  const stackShown = displayStackName(stackName);
  const source = params.stackInstanceId;
  let resolvedId: Promise<string | undefined> | undefined;
  const stackInstanceId = (): Promise<string | undefined> =>
    (resolvedId ??= typeof source === 'function' ? source() : Promise.resolve(source));
  const settlements = new Map<string, Settlement>();
  const keys = new CcCreateKeys(params.stateResources ?? {}, undefined, history);
  const unresolved: string[] = [];
  for (const [token, op] of pending) {
    const named = `${logicalIdShown(op.logicalId)} (${resourceTypeShown(op.resourceType)})`;
    logger.info(
      params.ownRun
        ? safeMsg`This deploy stopped waiting for the Cloud Control CREATE of ${named}; the rollback ` +
            'checks how it ended first...'
        : safeMsg`A previous run of ${stackShown} stopped waiting for the Cloud Control CREATE of ${named}; ` +
            'checking how it ended...'
    );
    const outcome = await reader.resumeAbandonedRequest(token, op.logicalId, op.resourceType);
    switch (outcome.status) {
      case 'succeeded':
      case 'failed':
      case 'cancelled': {
        const reported = outcome.status === 'succeeded' ? outcome.identifier : outcome.remnant;
        if (reported === undefined) {
          logger.info(
            safeMsg`The CREATE of ${named} ${outcome.status === 'cancelled' ? 'was cancelled' : 'failed'} ` +
              'in AWS and made nothing.'
          );
          settlements.set(token, { kind: 'drop' });
          break;
        }
        const made = storedName(op.resourceType, reported);
        // Mask by the op's properties: an identifier can carry a `{{resolve:...}}` value.
        const madeShown =
          displacedPhysicalIdShown({ ...op, physicalId: reported }, logger, reported) ??
          'a resource';
        const madeCopy = { resourceType: op.resourceType, physicalId: made };
        const held = params.stateResources?.[op.logicalId];
        if (held !== undefined && sameRecordedId(held as RecordedId, madeCopy)) {
          logger.info(
            safeMsg`The CREATE of ${named} made ${madeShown}, which state already records.`
          );
          settlements.set(token, { kind: 'drop' });
          break;
        }
        const replacing = op.pendingReplacementOf;
        if (replacing !== undefined && sameRecordedId(replacing, madeCopy)) {
          // A new copy with the replaced copy's id cannot be told apart, and the journal parser
          // refuses an orphan that names itself as replaced.
          logger.warn(
            safeMsg`The CREATE of ${named} made ${madeShown}, the id of the resource it was ` +
              'replacing, so cdkd cannot tell the two apart and leaves it in place. Check it in AWS.'
          );
          settlements.set(token, { kind: 'drop' });
          break;
        }
        const holder = keys.holder(op.resourceType, made, op.logicalId);
        if (holder !== undefined) {
          // A returned id, even an AWS-minted one, proves no ownership if another record already
          // holds it.
          logger.warn(
            safeMsg`The Cloud Control CREATE of ${named} returned an identifier held by ${logicalIdShown(holder)}. ` +
              'cdkd cannot prove this request created it. It was left in place. Check the existing resource in AWS.'
          );
          settlements.set(token, { kind: 'drop' });
          break;
        }
        const unique = await isUnique({
          resourceType: op.resourceType,
          identifier: made,
          attemptedProperties: op.attemptedProperties,
          logicalId: op.logicalId,
          stackName,
          stackInstanceId: await stackInstanceId(),
          // Over-counting generations is safe: a name only reads as generated, so the resource is
          // kept.
          nameGenerationsThrough: generationsThrough(op, held),
        });
        const ended =
          outcome.status === 'succeeded'
            ? 'completed'
            : outcome.status === 'cancelled'
              ? 'was cancelled'
              : 'failed';
        const resumable =
          outcome.status === 'succeeded' && held === undefined && params.resume !== undefined;
        const ran =
          resumable && !unique ? requestRunOf(reader, op, outcome.completedAt) : undefined;
        const proof =
          ran &&
          (await reader.createdByRequest!(op.resourceType, made, ran.acceptedAt, ran.completedAt));
        if (proof === 'unanswered') {
          settlements.set(token, { kind: 'keep' });
          unresolved.push(
            safeMsg`  - ${named} (its create made ${madeShown}, which AWS did not let cdkd read just now)`
          );
          break;
        }
        if (resumable && (unique || proof === true) && params.resume!(op, made, ran)) {
          logger.info(
            safeMsg`The CREATE of ${named} completed in AWS after cdkd stopped waiting, and made ` +
              safeMsg`${madeShown}; this deploy's CREATE of it takes that resource over when it sends ` +
              'the same properties.'
          );
          settlements.set(token, { kind: 'resume' });
          break;
        }
        if (op.pendingReplacementOf !== undefined && !unique) {
          logger.warn(
            safeMsg`The CREATE of ${named} ${ended} in AWS after cdkd stopped waiting, and made ` +
              safeMsg`${madeShown}, the new copy of a replacement. cdkd cannot prove its id is unique (it ` +
              'may be a name, which can since belong to another resource), so it is not deleted: ' +
              safeMsg`delete it by hand. Do not import it as ${logicalIdShown(op.logicalId)}, whose state ` +
              'record still holds the resource it was replacing. It is kept in the rollback journal ' +
              "as the replacement's new copy."
          );
        } else if (params.resume !== undefined && !unique) {
          logger.warn(
            safeMsg`The CREATE of ${named} ${ended} in AWS after cdkd stopped waiting, and made ` +
              safeMsg`${madeShown}. cdkd cannot prove its id is unique (it may be a name, which can ` +
              safeMsg`since belong to another resource), so this deploy does not take it over, and creating ${logicalIdShown(op.logicalId)} ` +
              safeMsg`again will ask for the name it holds. Adopt it with ${cdkdRemedy('cdkd import')} (--resource ` +
              safeMsg`${logicalIdShown(op.logicalId)}=<its id>), or delete it, then re-run. It is kept in the ` +
              'rollback journal as a resource the failed deploy created.'
          );
        } else if (params.ownRun && unique) {
          logger.info(
            safeMsg`The CREATE of ${named} ${ended} in AWS after cdkd stopped waiting, and made ` +
              safeMsg`${madeShown}; the rollback deletes it unless its DeletionPolicy keeps it.`
          );
        } else {
          logger.warn(
            safeMsg`The CREATE of ${named} ${ended} in AWS after cdkd stopped waiting, and made ` +
              safeMsg`${madeShown}. It is now recorded in the rollback journal as a resource the failed ` +
              safeMsg`deploy created: ${cdkdRemedy('cdkd destroy')}, ${cdkdRemedy('cdkd rollback', '--revert-failed')} and the next successful deploy ` +
              'delete it as its DeletionPolicy directs when cdkd can prove it is still the resource that ' +
              'create made, and otherwise name it in a warning for you to delete by hand.'
          );
        }
        settlements.set(token, { kind: 'orphan', physicalId: made, unique });
        break;
      }
      case 'not-found':
        logger.warn(
          safeMsg`Cloud Control no longer has the CREATE request of ${named}: requests expire after ` +
            'seven days, and a request is not visible from another account or region. cdkd cannot ' +
            'tell whether it created the resource and stops tracking the request. If it exists, ' +
            (op.pendingReplacementOf !== undefined
              ? safeMsg`delete it by hand: it was the new copy of a replacement, and ${logicalIdShown(op.logicalId)}'s ` +
                'state record still holds the resource it was replacing.'
              : safeMsg`adopt it with ${cdkdRemedy('cdkd import')} or delete it by hand.`)
        );
        settlements.set(token, { kind: 'drop' });
        break;
      case 'unresolved': {
        settlements.set(token, { kind: 'keep' });
        // The failure text can name the resource, which a secret may have produced.
        const reason = holdsSecretReference(op.attemptedProperties)
          ? 'details withheld: its properties carry a secret'
          : displaySafe(describeAwsFailure(outcome.error).summary);
        unresolved.push(
          safeMsg`  - ${named}${reason === '' ? '' : ` (${reason})`}\n` +
            `    Check it with: ${await reader.buildResumeCommand(token)}`
        );
        break;
      }
    }
  }

  if ([...settlements.values()].some((s) => s.kind === 'orphan' || s.kind === 'drop')) {
    const rewritten = new Map<string, FailedOperation>();
    await journal.rewriteRollbackJournalFailedOperations(stackName, region, (op) => {
      if (!hasPendingCloudControlRequest(op)) return op;
      const settlement = settlements.get(op.pendingCloudControlRequest.requestToken);
      if (settlement?.kind === 'drop') return withoutPendingRequest(op);
      if (settlement?.kind !== 'orphan') return op;
      const orphan: FailedOperation = {
        ...settledOrphanBase(op),
        provisionedBy: 'cc-api',
        physicalId: settlement.physicalId,
        physicalIdRecoveredFromError: true,
        ...(settlement.unique && { createdIdentifierUnique: true }),
      };
      rewritten.set(op.pendingCloudControlRequest.requestToken, orphan);
      return orphan;
    });
    for (const [token, settlement] of settlements) {
      if (settlement.kind === 'drop') params.onSettled?.(token, withoutPendingRequest);
      const orphan = rewritten.get(token);
      if (settlement.kind === 'orphan' && orphan !== undefined) {
        params.onSettled?.(token, (op) => ({
          ...settledOrphanBase(op),
          provisionedBy: orphan.provisionedBy,
          physicalId: orphan.physicalId,
          physicalIdRecoveredFromError: orphan.physicalIdRecoveredFromError,
          ...(orphan.createdIdentifierUnique !== undefined && {
            createdIdentifierUnique: orphan.createdIdentifierUnique,
          }),
        }));
      }
    }
    params.onRewritten?.(
      (history.segments ?? []).map((segment) => ({
        ...segment,
        ...(segment.failedOperations && {
          failedOperations: segment.failedOperations.map((op) =>
            hasPendingCloudControlRequest(op)
              ? (rewritten.get(op.pendingCloudControlRequest.requestToken) ?? op)
              : op
          ),
        }),
      }))
    );
  }

  if (unresolved.length > 0 && params.ownRun) {
    logger.warn(
      'cdkd still cannot tell whether a Cloud Control CREATE this deploy stopped waiting for made ' +
        'its resource. The rollback journal keeps the request, and the next cdkd deploy, destroy or ' +
        safeMsg`rollback checks it again.\n${asIsMessage(unresolved.join('\n'))}`
    );
    return;
  }
  if (unresolved.length > 0) {
    const kept = [...pending.values()].filter(
      (op) => settlements.get(op.pendingCloudControlRequest.requestToken)?.kind === 'keep'
    );
    const drop = dropFailedCommands(
      stackName,
      region,
      kept.map((op) => op.logicalId)
    );
    const withheld = drop?.commands.some((c) => c.includes('<')) === true;
    throw new CdkdError(
      safeMsg`cdkd ${command} of ${stackShown} refused: a previous run stopped waiting for a Cloud ` +
        'Control CREATE, and cdkd still cannot tell whether it made its resource. Proceeding could ' +
        'leave that resource untracked. Nothing was changed.\n' +
        `${unresolved.join('\n')}\n` +
        'Re-run once the request has finished and can be read. If you have reconciled it by hand ' +
        '(cdkd import, or deleted the resource), drop its journal entry with:' +
        (drop === undefined ? '' : drop.commands.map((c) => `\n  ${c}`).join('')) +
        (withheld
          ? "\nA value that is not a plain identifier is shown as a <hole>; read it from the stack's " +
            'state record and rollback-journal.json.'
          : ''),
      'CC_PENDING_REQUEST_UNRESOLVED'
    );
  }
}

/** A name proves nothing by itself; a creation time inside the request's run does. */
function requestRunOf(
  reader: AbandonedRequestReader,
  op: PendingOp,
  completedAt: number | undefined
): RequestRun | undefined {
  const { acceptedAt } = op.pendingCloudControlRequest;
  if (
    reader.createdByRequest === undefined ||
    typeof acceptedAt !== 'number' ||
    completedAt === undefined ||
    op.attemptedProperties === undefined ||
    holdsSecretReference(op.attemptedProperties)
  ) {
    return undefined;
  }
  return { acceptedAt, completedAt };
}

/** Whether the next deploy can take over what this running create makes, without an import. */
export async function nextDeployTakesOver(op: FailedOperation): Promise<boolean> {
  if (
    !hasPendingCloudControlRequest(op) ||
    op.pendingReplacementOf !== undefined ||
    op.attemptedProperties === undefined ||
    holdsSecretReference(op.attemptedProperties)
  ) {
    return false;
  }
  if (
    op.pendingCloudControlRequest.acceptedAt !== undefined &&
    (await creationTimeProperties(op.resourceType)).length > 0
  ) {
    return true;
  }
  const [fields, readOnly] = await Promise.all([
    getPrimaryIdentifierFields(op.resourceType),
    getTopLevelReadOnlyProperties(op.resourceType),
  ]);
  // An ARN can be built from a name, which proves nothing.
  return (fields ?? []).some((field) => readOnly?.has(field) === true && !/arn$/i.test(field));
}

function holdsSecretReference(properties: unknown): boolean {
  if (properties === undefined) return false;
  return holdsMaskLeaf(properties) || valueMentionsDynamicReference(properties);
}

export type StackInstanceIdSource = string | undefined | (() => Promise<string | undefined>);

export type IdentifierUniqueness = (args: {
  resourceType: string;
  identifier: string;
  attemptedProperties: Record<string, unknown> | undefined;
  logicalId: string;
  stackName: string;
  stackInstanceId: string | undefined;
  nameGenerationsThrough?: number | undefined;
}) => Promise<boolean>;

/**
 * Unique means AWS-minted; an ARN or URL derived from a name is not. Any doubt must answer false,
 * which keeps the resource.
 */
export const ccIdentifierIsUnique: IdentifierUniqueness = async ({
  resourceType,
  identifier,
  attemptedProperties,
  logicalId,
  stackName,
  stackInstanceId,
  nameGenerationsThrough,
}) => {
  if (attemptedProperties === undefined || holdsSecretReference(attemptedProperties)) return false;
  const [fields, readOnly] = await Promise.all([
    getPrimaryIdentifierFields(resourceType),
    getTopLevelReadOnlyProperties(resourceType),
  ]);
  if (fields === undefined || readOnly === undefined) return false;
  const parts = identifier.split('|');
  if (parts.length !== fields.length) return false;
  const sent = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') {
      // Also split: a sent name holding `/` or `:` spans several identifier segments.
      for (const piece of nameSegments(String(value))) sent.add(piece);
    } else if (Array.isArray(value)) value.forEach(collect);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(attemptedProperties);
  return parts.some((part, i) => {
    if (part === '' || !readOnly.has(fields[i]!)) return false;
    return !nameSegments(part).some(
      (segment) =>
        sent.has(segment) ||
        looksLikeCdkdGeneratedName(
          segment,
          logicalId,
          stackName,
          stackInstanceId,
          nameGenerationsThrough === undefined ? undefined : { through: nameGenerationsThrough }
        )
    );
  });
};

function generationsThrough(
  op: { nameGeneration?: unknown },
  held: { nameGeneration?: unknown; nameGenerationHigh?: unknown } | undefined
): number {
  const own = isNameGeneration(op.nameGeneration) ? op.nameGeneration : 0;
  let recorded = 0;
  for (const value of [held?.nameGeneration, held?.nameGenerationHigh]) {
    if (isNameGeneration(value)) recorded = Math.max(recorded, value);
  }
  return Math.max(own, recorded) + 1;
}

/**
 * Skip the ARN header: it is shared account-wide, so a sent ARN would make every minted ARN read
 * as a name.
 */
function nameSegments(value: string): string[] {
  const text = value.toLowerCase();
  const arn = /^arn:[^:]*:[^:]*:[^:]*:[^:]*:(.*)$/.exec(text);
  const body = arn ? arn[1]! : text;
  return [text, body, ...body.split(/[:/]/)].filter((piece) => piece !== '');
}

export function withoutPendingRequest(op: FailedOperation): FailedOperation {
  const { pendingCloudControlRequest: _settled, pendingReplacementOf: _of, ...rest } = op;
  return rest;
}

function settledOrphanBase(op: FailedOperation): FailedOperation {
  const of = op.pendingReplacementOf;
  const base = withoutPendingRequest(op);
  if (of === undefined) return base;
  return {
    ...base,
    replacedPhysicalId: of.physicalId,
    replacedResourceType: of.resourceType,
    ...(of.deleted === true && { replacedResourceDeleted: true }),
  };
}
