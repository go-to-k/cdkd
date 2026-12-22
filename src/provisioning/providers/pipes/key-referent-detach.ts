import {
  ListPipesCommand,
  NotFoundException,
  UpdatePipeCommand,
  type DescribePipeCommandOutput,
} from '@aws-sdk/client-pipes';
import { PipesPipeProvider } from '../pipes-provider.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isUnusableKeyRefusal, keyIdOf } from './removal-restore.js';
import { shouldRetainResource } from '../../../types/state.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#7603 (a follow-up of #7538): a pipe keeps a customer managed key
 * its template removed, as CloudFormation keeps it (`removal-restore.ts`).
 * When a LATER deploy deletes that `AWS::KMS::Key` itself, nothing in the
 * pipe's template changed, so no pipe update detaches it, and KMS never
 * refuses `ScheduleKeyDeletion`: the pipe then silently stops delivering
 * (real CloudFormation A/B, us-east-1). Once the key is disabled or pending
 * deletion, `UpdatePipe` refuses even `KmsKeyIdentifier: ''` (measured), so
 * the detach must run BEFORE the key's deletion.
 *
 * So the key's delete first switches to the AWS owned key every pipe of THIS
 * stack that outlives the operation, whose template declares no
 * `KmsKeyIdentifier`, and whose live key is this one — by key id, key ARN, or
 * an alias a record of this stack points at the key (a pipe stores the alias
 * name as given, and keeps the resolved key after the alias goes: measured).
 * A pipe of this stack whose template still names the key, one this
 * operation leaves under `DeletionPolicy: Retain`, and any pipe outside the
 * stack, is never touched: it is named in a warning. Pipes outside the stack
 * are looked up only when the stack has a pipe record (zero calls for a stack
 * without pipes). A key already disabled or pending deletion refuses the
 * switch, which then cannot help the pipe: the key is still deleted, with a
 * warning (CloudFormation deletes it too).
 */

/** Every alias name this stack's records hold, all of them, and those naming `keyId`. */
function stackAliasesOf(keyId: string): { all: Set<string>; ofKey: Set<string> } {
  const view = getStackRecords();
  const all = new Set<string>();
  const names = new Set<string>();
  if (view === undefined) return { all, ofKey: names };
  const records = [...view.live(), ...(view.removing?.() ?? [])];
  for (const [, record] of records) {
    if (record.resourceType !== 'AWS::KMS::Alias' || typeof record.physicalId !== 'string') {
      continue;
    }
    all.add(record.physicalId);
    const target = record.properties?.['TargetKeyId'];
    if (keyIdOf(target) === keyId) {
      names.add(record.physicalId);
    }
  }
  return { all, ofKey: names };
}

/** Whether a pipe's `KmsKeyIdentifier` names `keyId` (id, key ARN, alias name or alias ARN). */
export function namesKey(
  identifier: unknown,
  keyId: string,
  aliases: ReadonlySet<string>
): boolean {
  if (typeof identifier !== 'string' || identifier === '' || isRedactedRecordedValue(identifier)) {
    return false;
  }
  if (keyIdOf(identifier) === keyId) return true;
  const alias = /^arn:[^:]+:kms:[^:]*:\d{12}:(alias\/.+)$/.exec(identifier)?.[1] ?? identifier;
  return aliases.has(alias);
}

/** An `alias/...` identifier (or alias ARN) none of this stack's alias records names. */
function isUnresolvedAlias(identifier: unknown, aliases: ReadonlySet<string>): boolean {
  if (typeof identifier !== 'string') return false;
  const alias = /^arn:[^:]+:kms:[^:]*:\d{12}:(alias\/.+)$/.exec(identifier)?.[1] ?? identifier;
  return alias.startsWith('alias/') && !aliases.has(alias);
}

/**
 * Detach every pipe of this stack that holds `keyId` as a kept removal, and
 * warn about any other pipe still using it. Throws (the key is then not
 * deleted) when a detach fails for any reason but the pipe being gone.
 *
 * @param region the KMS client's region; the pipes are read there.
 */
export async function detachPipesFromLeavingKey(
  keyId: string,
  keyLogicalId: string,
  region: string | undefined,
  log: { warn(message: string): void; debug(message: string): void },
  provider: PipesPipeProvider = new PipesPipeProvider()
): Promise<void> {
  const view = getStackRecords();
  if (view === undefined) return;
  const stackPipeNames = new Set<string>();
  for (const [, record] of [...view.live(), ...view.survivors(), ...(view.removing?.() ?? [])]) {
    if (record.resourceType === 'AWS::Pipes::Pipe') stackPipeNames.add(record.physicalId);
  }
  // Compared canonically (`--region US-EAST-1` is the same region). A pipes
  // client elsewhere reads nothing, and says so when the stack has pipes
  // (go-to-k/cdkd#8649): skipping silently would let a kept pipe stop
  // delivering unannounced.
  if (region !== undefined) {
    const pipesRegion = canonicalizeRegion((await provider.getClient().config.region())?.trim());
    if (pipesRegion !== canonicalizeRegion(region.trim())) {
      if (stackPipeNames.size > 0) {
        log.warn(
          safeMsg`KMS key ${keyLogicalId}: cdkd's Pipes client is in ${String(pipesRegion)}, not the ` +
            `key's ${region}, so it did not switch this stack's pipes off key ${keyId} before its ` +
            `deletion; a pipe still using it stops delivering once the key is disabled.`
        );
      }
      return;
    }
  }
  const { all: stackAliases, ofKey: aliases } = stackAliasesOf(keyId);

  for (const [logicalId, record] of view.survivors()) {
    throwIfDeadlineExpired();
    if (record.resourceType !== 'AWS::Pipes::Pipe') continue;
    const name = record.physicalId;
    let live: DescribePipeCommandOutput;
    try {
      live = await provider.describe(name);
    } catch (error) {
      if (error instanceof NotFoundException) continue;
      throw wrapDetachError(keyLogicalId, keyId, logicalId, error);
    }
    const unresolvedAlias =
      record.properties?.['KmsKeyIdentifier'] === undefined &&
      isUnresolvedAlias(live.KmsKeyIdentifier, stackAliases);
    if (unresolvedAlias) {
      log.warn(
        safeMsg`${logicalId} (AWS::Pipes::Pipe): uses KMS alias ${String(live.KmsKeyIdentifier)}, ` +
          `which no alias of this stack resolves, so cdkd cannot tell whether it names KMS key ` +
          `${keyId}, which this operation deletes; if it does, the pipe stops delivering once ` +
          `the key is disabled. Declare KmsKeyIdentifier on the pipe to set it.`
      );
      continue;
    }
    if (!namesKey(live.KmsKeyIdentifier, keyId, aliases)) continue;
    // A deploy says which records leave under Retain. A destroy view (no
    // removal set, no record writer) drops every record, so a retained one
    // leaves; a rollback replay's retained records stay, and are detached.
    const destroyView = view.removing === undefined && view.recordObservedDropped === undefined;
    const retainedLeaving =
      view.retainedLeaving?.(logicalId) ??
      (destroyView && shouldRetainResource(record.deletionPolicy));
    if (retainedLeaving) {
      log.warn(
        safeMsg`${logicalId} (AWS::Pipes::Pipe): leaves the stack under DeletionPolicy Retain and ` +
          `still uses KMS key ${keyId}, which this operation deletes; cdkd does not change it, and ` +
          `it stops delivering once the key is disabled.`
      );
      continue;
    }
    if (record.properties?.['KmsKeyIdentifier'] !== undefined) {
      log.warn(
        safeMsg`${logicalId} (AWS::Pipes::Pipe): its template still names KMS key ${keyId}, which ` +
          `this operation deletes; cdkd leaves it, and the pipe stops delivering once the key is ` +
          `disabled. Declare another KmsKeyIdentifier (or none) for it.`
      );
      continue;
    }
    try {
      throwIfDeadlineExpired();
      const accepted = await provider
        .getClient()
        .send(new UpdatePipeCommand({ Name: name, RoleArn: live.RoleArn, KmsKeyIdentifier: '' }));
      await provider.waitForSettled(
        name,
        logicalId,
        'AWS::Pipes::Pipe',
        'update',
        (text) => text,
        accepted.LastModifiedTime
      );
    } catch (error) {
      if (error instanceof NotFoundException) continue;
      if (isUnusableKeyRefusal(error, keyId)) {
        log.warn(
          safeMsg`${logicalId} (AWS::Pipes::Pipe): could not switch it off KMS key ${keyId}, which ` +
            `is already disabled or pending deletion (AWS refuses the switch then); the key is ` +
            `deleted as asked. Declare KmsKeyIdentifier on the pipe once the key is re-enabled, ` +
            `or recreate the pipe.`
        );
        continue;
      }
      throw wrapDetachError(keyLogicalId, keyId, logicalId, error);
    }
    view.recordObservedDropped?.(logicalId, 'KmsKeyIdentifier');
    log.warn(
      safeMsg`${logicalId} (AWS::Pipes::Pipe): switched to the AWS owned key so KMS key ${keyId} ` +
        `removed from the stack can be deleted (its template had already removed KmsKeyIdentifier, ` +
        `and the pipe would stop delivering on a deleted key).`
    );
  }

  // Zero calls for a stack without pipes: only a pipe user pays for the scan.
  if (stackPipeNames.size > 0)
    await warnOutsidePipes(keyId, aliases, stackPipeNames, provider, log);
}

/** Name every pipe outside this stack still using the key; a failed read only says so. */
async function warnOutsidePipes(
  keyId: string,
  aliases: ReadonlySet<string>,
  stackPipeNames: ReadonlySet<string>,
  provider: PipesPipeProvider,
  log: { warn(message: string): void; debug(message: string): void }
): Promise<void> {
  try {
    let nextToken: string | undefined;
    do {
      const page = await provider
        .getClient()
        .send(new ListPipesCommand({ ...(nextToken !== undefined && { NextToken: nextToken }) }));
      for (const pipe of page.Pipes ?? []) {
        const name = pipe.Name;
        if (name === undefined || stackPipeNames.has(name)) continue;
        let live: DescribePipeCommandOutput;
        try {
          live = await provider.describe(name);
        } catch (error) {
          if (!(error instanceof NotFoundException)) {
            log.debug(
              `Could not read pipe ${name} for KMS key ${keyId}: ${describeAwsFailure(error).summary}`
            );
          }
          continue;
        }
        if (!namesKey(live.KmsKeyIdentifier, keyId, aliases)) continue;
        log.warn(
          safeMsg`Pipe ${name} (outside this stack) uses KMS key ${keyId}, which this operation ` +
            `deletes; cdkd does not change it, and it stops delivering once the key is disabled.`
        );
      }
      nextToken = page.NextToken;
    } while (nextToken !== undefined);
  } catch (error) {
    log.debug(
      `Could not check pipes outside the stack for KMS key ${keyId}: ${describeAwsFailure(error).summary}`
    );
  }
}

function wrapDetachError(
  keyLogicalId: string,
  keyId: string,
  pipeLogicalId: string,
  error: unknown
): ProvisioningError {
  return new ProvisioningError(
    safeMsg`Not deleting KMS key ${keyLogicalId}: pipe ${pipeLogicalId} of this stack still uses ` +
      `it (its template removed KmsKeyIdentifier, so cdkd switches it to the AWS owned key first), ` +
      `and that switch failed: ${describeAwsFailure(error).summary}. Declare KmsKeyIdentifier on the ` +
      `pipe or fix the error, then re-run.`,
    'AWS::KMS::Key',
    keyLogicalId,
    keyId,
    error instanceof Error ? error : undefined
  );
}
