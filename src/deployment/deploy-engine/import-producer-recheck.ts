import { isCloudFormationImport } from '../intrinsic-resolver/cross-stack/import-value.js';
import { recordHoldsNothing } from '../../state/record-holds-nothing.js';
import { injectiveKey } from '../../state/record-keys.js';
import type { LockManager } from '../../state/lock-manager.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { importableOutputKeys, type StackState, type StateImportEntry } from '../../types/state.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { ImportedProducerRetiredError, type RetiringImport } from '../../utils/error-handler.js';
import { crossStackImportKey } from './state-persist.js';

export interface ImportRecheckDeps {
  stateBackend: Pick<S3StateBackend, 'getState'>;
  lockManager: Pick<LockManager, 'getLockInfo' | 'isLockExpired'>;
  stackRegion: string;
}

/**
 * A producer destroy scans consumer records under its lock and deletes the record before it
 * releases the lock, so a consumer that reads the lock and then the record after its own save
 * always sees one side of the destroy.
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

  /** Call only once the save that persisted `recorded` has succeeded. */
  afterSave(
    previous: StackState,
    recorded: readonly StateImportEntry[],
    normalizeName: (name: string) => string
  ): void {
    const keyOf = crossStackImportKey(normalizeName);
    // A record that held something already listed for the destroy's scan: that scan counts it.
    const scanned = new Set(
      recordHoldsNothing(previous) || !Array.isArray(previous.imports)
        ? []
        : previous.imports.filter((e) => e !== null && typeof e === 'object').map(keyOf)
    );
    const byProducer = new Map<string, StateImportEntry[]>();
    for (const entry of recorded) {
      if (isCloudFormationImport(entry)) continue;
      const key = keyOf(entry);
      if (this.started.has(key) || scanned.has(key)) continue;
      this.started.add(key);
      const producer = injectiveKey(entry.sourceStack, canonicalizeRegion(entry.sourceRegion));
      const group = byProducer.get(producer);
      if (group) group.push(entry);
      else byProducer.set(producer, [entry]);
    }
    for (const group of byProducer.values()) this.checks.push(this.checkProducer(group));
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

  private async checkProducer(entries: readonly StateImportEntry[]): Promise<void> {
    const { sourceStack, sourceRegion } = entries[0]!;
    const refuse = (reason: RetiringImport['reason'], only = entries, detail?: string): void => {
      for (const e of only) {
        this.retiring.push({
          exportName: e.exportName,
          producerStack: sourceStack,
          producerRegion: sourceRegion,
          reason,
          ...(detail !== undefined && { detail }),
        });
      }
    };
    try {
      // The record read must start only after the lock read returns: read together, a destroy's
      // record delete and lock release can both fall between them.
      const lockNames = [...new Set([sourceStack, sourceStack.split('~')[0]!])];
      const locks = await Promise.all(
        lockNames.map((name) => this.deps.lockManager.getLockInfo(name, sourceRegion))
      );
      if (
        locks.some(
          (lock) =>
            lock !== null &&
            lock.operation === 'destroy' &&
            !this.deps.lockManager.isLockExpired(lock)
        )
      ) {
        refuse('destroying');
        return;
      }
      const record = await this.deps.stateBackend.getState(sourceStack, sourceRegion, {
        readOnly: true,
      });
      if (record === null) {
        refuse('gone');
        return;
      }
      const exported = new Set(importableOutputKeys(record.state));
      refuse(
        'export-removed',
        entries.filter((e) => !exported.has(e.exportName))
      );
    } catch (error) {
      refuse('unreadable', entries, displaySafe(describeAwsFailure(error).summary));
    }
  }
}
