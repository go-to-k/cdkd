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

function isUnresolvedAlias(identifier: unknown, aliases: ReadonlySet<string>): boolean {
  if (typeof identifier !== 'string') return false;
  const alias = /^arn:[^:]+:kms:[^:]*:\d{12}:(alias\/.+)$/.exec(identifier)?.[1] ?? identifier;
  return alias.startsWith('alias/') && !aliases.has(alias);
}

// KMS deletion silently stops pipes using the key, and UpdatePipe refuses once it is disabled:
// detach BEFORE deleting the key.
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
    const hasFilter = (live.SourceParameters?.FilterCriteria?.Filters?.length ?? 0) > 0;
    log.warn(
      safeMsg`${logicalId} (AWS::Pipes::Pipe): switched to the AWS owned key so KMS key ${keyId} ` +
        `removed from the stack can be deleted (its template had already removed KmsKeyIdentifier, ` +
        `and the pipe would stop delivering on a deleted key).` +
        (hasFilter
          ? ` AWS keeps its event filter encrypted with the deleted key, so a later change of the ` +
            `pipe can fail with "Unable to decrypt your filter criteria"; recreate the pipe then.`
          : '')
    );
  }

  if (stackPipeNames.size > 0)
    await warnOutsidePipes(keyId, aliases, stackPipeNames, provider, log);
}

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
