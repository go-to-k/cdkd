import { isCloudFormationImport } from '../intrinsic-resolver/cross-stack/import-value.js';
import { injectiveKey } from '../../state/record-keys.js';
import type { LockManager } from '../../state/lock-manager.js';
import { lockRetiresExport } from '../../state/lock-manager/shared.js';
import {
  UNREPRODUCIBLE_LOCK_CLAUSE,
  buildForceUnlockCommand,
  formatLockExpiry,
  type LockRecoveryContext,
} from '../../state/lock-contention-message.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { importableOutputKeys, type LockInfo, type StateImportEntry } from '../../types/state.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { ImportedProducerRetiredError, type RetiringImport } from '../../utils/error-handler.js';
import { crossStackImportKey } from './state-persist.js';

export interface ImportRecheckDeps {
  stateBackend: Pick<S3StateBackend, 'getState'>;
  lockManager: Pick<LockManager, 'getLockInfo' | 'isLockExpired'>;
  stackRegion: string;
  options?: { refusalRecovery?: LockRecoveryContext | undefined };
}

/**
 * A producer destroy scans consumer records under its lock and deletes the record before it
 * releases the lock, so a consumer that reads the lock and then the record after its own save
 * always sees one side of the destroy. A producer deploy that removes or changes an export lists
 * it in its lock before its scan, for the same reason.
 */
export class ImportProducerRecheck {
  private readonly started = new Set<string>();
  private readonly checks: Promise<void>[] = [];
  private readonly retiring: RetiringImport[] = [];

  private readonly deps: ImportRecheckDeps;

  constructor(deps: ImportRecheckDeps) {
    this.deps = deps;
  }

  get refused(): boolean {
    return this.retiring.length > 0;
  }

  /**
   * Call only once the save that persisted `recorded` has succeeded. Never skip an import the
   * previous record lists: a refused deploy leaves it listed, before a destroy's scan saw it.
   */
  afterSave(recorded: readonly StateImportEntry[], normalizeName: (name: string) => string): void {
    const keyOf = crossStackImportKey(normalizeName);
    const byProducer = new Map<string, StateImportEntry[]>();
    for (const entry of recorded) {
      if (isCloudFormationImport(entry)) continue;
      const key = keyOf(entry);
      if (this.started.has(key)) continue;
      this.started.add(key);
      const producer = injectiveKey(entry.sourceStack, canonicalizeRegion(entry.sourceRegion));
      const group = byProducer.get(producer);
      if (group) group.push(entry);
      else byProducer.set(producer, [entry]);
    }
    for (const group of byProducer.values()) {
      this.checks.push(this.checkProducer(group, normalizeName));
    }
  }

  async settle(stackName: string, afterFinalSave: boolean): Promise<void> {
    await Promise.all(this.checks);
    if (this.retiring.length > 0) {
      throw new ImportedProducerRetiredError(
        stackName,
        this.deps.stackRegion,
        [...this.retiring],
        afterFinalSave
      );
    }
  }

  private async checkProducer(
    entries: readonly StateImportEntry[],
    normalizeName: (name: string) => string
  ): Promise<void> {
    const { sourceStack, sourceRegion } = entries[0]!;
    const refuse = (reason: RetiringImport['reason'], only = entries, detail?: string): void => {
      for (const e of only) {
        this.retiring.push({
          // Shown as the record stores it: the recorded name is plaintext.
          exportName: normalizeName(e.exportName),
          producerStack: sourceStack,
          producerRegion: sourceRegion,
          reason,
          ...(detail !== undefined && { detail }),
        });
      }
    };
    let unchecked = entries;
    try {
      // The record read must start only after the lock read returns: read together, a destroy's
      // record delete and lock release can both fall between them.
      const lockNames = [...new Set([sourceStack, sourceStack.split('~')[0]!])];
      const locks = await Promise.all(
        lockNames.map((name) => this.deps.lockManager.getLockInfo(name, sourceRegion))
      );
      const live = lockNames.flatMap((name, i) => {
        const lock = locks[i];
        return lock !== null && lock !== undefined && !this.deps.lockManager.isLockExpired(lock)
          ? [{ name, lock }]
          : [];
      });
      if (live.some(({ lock }) => lock.operation === 'destroy')) {
        refuse('destroying');
        return;
      }
      // A producer deploy lists these before its consumer scan and keeps them until it releases the
      // lock, after the save that drops them (go-to-k/cdkd#9308).
      const retiring: StateImportEntry[] = [];
      for (const e of entries) {
        const holder = live.find(({ lock }) => lockRetiresExport(lock, e.exportName));
        if (holder === undefined) continue;
        retiring.push(e);
        refuse(
          'export-retiring',
          [e],
          staleLockRemedy(
            holder.name,
            sourceRegion,
            holder.lock,
            this.deps.options?.refusalRecovery
          )
        );
      }
      unchecked = entries.filter((e) => !retiring.includes(e));
      if (unchecked.length === 0) return;
      const record = await this.deps.stateBackend.getState(sourceStack, sourceRegion, {
        readOnly: true,
      });
      if (record === null) {
        refuse('gone', unchecked);
        return;
      }
      const exported = new Set(importableOutputKeys(record.state));
      refuse(
        'export-removed',
        unchecked.filter((e) => !exported.has(e.exportName))
      );
    } catch (error) {
      refuse('unreadable', unchecked, displaySafe(describeAwsFailure(error).summary));
    }
  }
}

/** A lock left by a crashed run or a failed release lists its exports until it expires. */
function staleLockRemedy(
  lockStack: string,
  region: string,
  lock: LockInfo,
  recovery: LockRecoveryContext | undefined
): string {
  const command = buildForceUnlockCommand(lockStack, region, recovery);
  return (
    `its lock ${formatLockExpiry(lock.expiresAt)}; if no cdkd deploy of that stack is running, ` +
    (command
      ? `clear it with: ${command}`
      : `${UNREPRODUCIBLE_LOCK_CLAUSE.charAt(0).toLowerCase()}${UNREPRODUCIBLE_LOCK_CLAUSE.slice(1)}`)
  );
}
