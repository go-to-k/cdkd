import type { S3StateBackend } from '../s3-state-backend.js';
import { randomUUID } from 'node:crypto';
import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { parseCreateTokenLedger, type CreateTokenLedgerDoc } from '../create-token-ledger.js';
import {
  STACK_INSTANCE_SIBLING_FILE,
  parseStackInstanceSiblingIdentity,
  type StackInstanceIdentity,
  stackInstanceSiblingBody,
} from '../stack-instance-id.js';
import { isNotImplemented } from '../cross-prefix-stack-scan.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { StateError, normalizeAwsError } from '../../utils/error-handler.js';
import {
  withoutFinalPeriod,
  STACK_INSTANCE_OBJECT_DESCRIPTION,
  isConditionalConflict,
  isConditionFailure,
  isNoSuchKey,
} from './shared.js';

export async function loadCreateTokenLedger(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<CreateTokenLedgerDoc | null> {
  const body = await this.getRawObject(this.getCreateTokenLedgerKey(stackName, region));
  if (body === null) return null;
  const ledger = parseCreateTokenLedger(body);
  if (ledger === null) {
    // A ledger this binary cannot read must not be overwritten with a fresh nonce.
    throw new Error(
      `the create-token ledger of stack ${this.stackRef(stackName, region)} (create-tokens.json beside its state.json) is in a format this cdkd version cannot read; upgrade cdkd, or delete that object if it is damaged`
    );
  }
  return ledger;
}

export async function saveCreateTokenLedger(
  this: S3StateBackend,
  stackName: string,
  region: string,
  ledger: CreateTokenLedgerDoc
): Promise<void> {
  await this.putRawObject(
    this.getCreateTokenLedgerKey(stackName, region),
    JSON.stringify(ledger, null, 2)
  );
}

export async function rotateCreateTokenNonce(
  this: S3StateBackend,
  stackName: string,
  region: string,
  logicalIds: readonly string[]
): Promise<void> {
  try {
    const ledger = await this.loadCreateTokenLedger(stackName, region);
    if (ledger === null) return;
    ledger.nonce = randomUUID();
    for (const logicalId of logicalIds) delete ledger.sent[logicalId];
    await this.saveCreateTokenLedger(stackName, region, ledger);
  } catch (error) {
    // The SDK error text carries the raw stack name; name it via `stackRef`.
    const normalized = normalizeAwsError(error, { bucket: this.config.bucket });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to renew the create-token ledger of stack ${this.stackRef(stackName, region)}: ${withoutFinalPeriod(text)}. ` +
            'The state record was left in place; re-run once the ledger can be written.',
          normalized
        )
    );
  }
}

export async function deleteCreateTokenLedger(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<void> {
  await this.ensureClientForBucket();
  try {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: this.getCreateTokenLedgerKey(stackName, region),
      })
    );
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') return;
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'DeleteObject',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to delete the create-token ledger for stack ${this.stackRef(stackName, region)}: ${withoutFinalPeriod(text)}. ` +
            'The state record was left in place; re-run once the ledger can be deleted.',
          normalized
        )
    );
  }
}

/**
 * Call only with no `state.json`, under the stack lock. Never mint ids in a binary that does not
 * derive names from them.
 */
export async function stackInstanceIdForFirstWrite(
  this: S3StateBackend,
  stackName: string,
  region: string,
  options: {
    writeAhead: boolean;
    candidate?: StackInstanceIdentity;
  }
): Promise<string> {
  const key = this.getStackInstanceKey(stackName, region);
  const read = async (): Promise<string | null> =>
    (await this.readSiblingIdentity(key, stackName, region))?.stackInstanceId ?? null;
  const prefetched = this.siblingPrefetches.get(key);
  this.siblingPrefetches.delete(key);
  try {
    const existing = await (prefetched?.then((identity) => identity?.stackInstanceId ?? null) ??
      read());
    if (existing !== null) {
      this.pendingStackInstanceSiblings.set(key, existing);
      this.logger.debug(
        safeMsg`Reusing the write-ahead stack instance id of ${displayStackName(stackName)}`
      );
      return existing;
    }
    const minted = options.candidate?.stackInstanceId ?? randomUUID();
    if (!options.writeAhead) return minted;
    await this.ensureClientForBucket();
    const body = stackInstanceSiblingBody(minted, options.candidate?.stackIdFromInstance === true);
    const put = async (): Promise<{ VersionId?: string | undefined }> =>
      this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Key: key,
          Body: body,
          ContentLength: Buffer.byteLength(body),
          ContentType: 'application/json',
          IfNoneMatch: '*',
        })
      );
    let written: { VersionId?: string | undefined } | undefined;
    try {
      try {
        written = await put();
      } catch (error) {
        // 409 ConditionalRequestConflict is a write in flight, not "exists": retry once.
        if (!isConditionalConflict(error)) throw error;
        written = await put();
      }
    } catch (error) {
      if (isNotImplemented(error)) {
        await this.putRawObject(key, body);
        this.pendingStackInstanceSiblings.set(key, minted);
        return minted;
      }
      if (!isConditionFailure(error)) throw error;
      const winner = await read();
      if (winner === null) throw error;
      this.pendingStackInstanceSiblings.set(key, winner);
      return winner;
    }
    this.pendingStackInstanceSiblings.set(key, minted);
    const versionId = written?.VersionId;
    if (typeof versionId === 'string' && versionId !== '' && versionId !== 'null') {
      this.siblingVersionsWritten.set(key, versionId);
    }
    return minted;
  } catch (error) {
    if (error instanceof StateError) throw error;
    throw this.stackInstanceSiblingError(stackName, region, error, 'write');
  }
}

export function stackInstanceSiblingError(
  this: S3StateBackend,
  stackName: string,
  region: string,
  error: unknown,
  access: 'read' | 'write'
): StateError {
  const normalized = normalizeAwsError(error, { bucket: this.config.bucket });
  return this.wrapS3Failure(
    normalized,
    (text) =>
      new StateError(
        `Failed to ${access === 'write' ? 'read or write' : 'read'} the write-ahead stack instance id of stack ${this.stackRef(stackName, region)} ` +
          `(${STACK_INSTANCE_SIBLING_FILE} beside its state.json): ${withoutFinalPeriod(text)}. ` +
          (access === 'write'
            ? 'Nothing was created; re-run once the state bucket can be written.'
            : 'Nothing was changed; re-run once the state bucket can be read.'),
        normalized
      )
  );
}

export function prefetchStackInstanceSibling(
  this: S3StateBackend,
  stackName: string,
  region: string
): void {
  const key = this.getStackInstanceKey(stackName, region);
  if (this.siblingPrefetches.has(key)) return;
  const read = this.readSiblingIdentity(key, stackName, region);
  read.catch(() => undefined);
  this.siblingPrefetches.set(key, read);
}

export async function peekStackInstanceSibling(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<StackInstanceIdentity | null> {
  this.prefetchStackInstanceSibling(stackName, region);
  const read = this.siblingPrefetches.get(this.getStackInstanceKey(stackName, region));
  try {
    return (await read) ?? null;
  } catch (error) {
    if (error instanceof StateError) throw error;
    throw this.stackInstanceSiblingError(stackName, region, error, 'read');
  }
}

export async function readSiblingId(
  this: S3StateBackend,
  key: string,
  stackName: string,
  region: string
): Promise<string | null> {
  return (await this.readSiblingIdentity(key, stackName, region))?.stackInstanceId ?? null;
}

export async function readSiblingIdentity(
  this: S3StateBackend,
  key: string,
  stackName: string,
  region: string
): Promise<StackInstanceIdentity | null> {
  const body = await this.getRawObject(key);
  if (body === null) return null;
  const id = parseStackInstanceSiblingIdentity(body);
  if (id === null) {
    throw new StateError(
      `The write-ahead stack instance id of stack ${this.stackRef(stackName, region)} ` +
        `(${STACK_INSTANCE_SIBLING_FILE} beside its state.json) is in a format this cdkd version ` +
        'cannot read; upgrade cdkd, or delete that object if it is damaged'
    );
  }
  return id;
}

export async function readStackInstanceSibling(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<string | undefined> {
  try {
    return (
      (await this.readSiblingId(this.getStackInstanceKey(stackName, region), stackName, region)) ??
      undefined
    );
  } catch (error) {
    if (error instanceof StateError) throw error;
    throw this.stackInstanceSiblingError(stackName, region, error, 'read');
  }
}

/** `deleteState` must run this first, so the record never goes while the id is still readable. */
export async function deleteStackInstanceSibling(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<void> {
  await this.ensureClientForBucket();
  const key = this.getStackInstanceKey(stackName, region);
  this.pendingStackInstanceSiblings.delete(key);
  try {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );
  } catch (error) {
    if (isNoSuchKey(error) || (error as { name?: string }).name === 'NotFound') return;
    const normalized = normalizeAwsError(error, {
      bucket: this.config.bucket,
      operation: 'DeleteObject',
    });
    throw this.wrapS3Failure(
      normalized,
      (text) =>
        new StateError(
          `Failed to delete the write-ahead stack instance id for stack ${this.stackRef(stackName, region)}: ${withoutFinalPeriod(text)}. ` +
            'The state record was left in place; re-run once that object can be deleted.',
          normalized
        )
    );
  }
}

export async function dropStackInstanceSiblingAfterSave(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<void> {
  // Delete by the written version: no delete marker, and nothing older can resurface.
  const key = this.getStackInstanceKey(stackName, region);
  const versionId = this.siblingVersionsWritten.get(key);
  this.siblingVersionsWritten.delete(key);
  let deleted = false;
  if (versionId !== undefined) {
    try {
      await this.ensureClientForBucket();
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.config.bucket,
          ...(await this.ownerParam()),
          Key: key,
          VersionId: versionId,
        })
      );
      deleted = true;
    } catch (error) {
      this.logger.debug(
        safeMsg`Could not delete the written version of the write-ahead stack instance id of ${displayStackName(stackName)}: ${describeAwsFailure(error).summary}`
      );
    }
  }
  if (!deleted) {
    try {
      await this.deleteStackInstanceSibling(stackName, region);
    } catch (error) {
      this.logger.debug(
        safeMsg`Could not delete the write-ahead stack instance id of ${displayStackName(stackName)}: ${describeAwsFailure(error).summary}`
      );
      return;
    }
  }
  await this.purgeNoncurrentVersions([this.getStackInstanceKey(stackName, region)], {
    objectDescription: STACK_INSTANCE_OBJECT_DESCRIPTION,
  });
}
