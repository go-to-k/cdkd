import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DagExecutor } from '../../dag-executor.js';
import type { ResourceChange } from '../../../types/state.js';
import type { FailedOperation } from '../../rollback-executor.js';
import { nextCreateClearsIt } from '../create-over-leftover.js';
import { writeRollbackJournalSegment } from '../rollback/journal-write.js';
import {
  inFlightOperationsAsFailed,
  journaledFailedOperations,
  resourceKeyOf,
} from './force-quit-flush.js';
import type { DeployRun } from './run.js';

/** Long enough for the journal's read and write before AWS refuses the session. */
const EXPIRY_LEAD_MS = 90_000;
/** STS issues no session under 15 minutes. */
const UNKNOWN_EXPIRY_AFTER_MS = 10 * 60_000;
const LOOK_AGAIN_MS = 15_000;
const LONGEST_SLEEP_MS = 30 * 60_000;

interface LiveDeploy {
  executors: () => readonly (DagExecutor<ResourceChange> | undefined)[];
  saveChain: () => Promise<void>;
}

interface Session {
  sessionToken?: unknown;
  expiration?: unknown;
}

/**
 * Once the session expires neither the state nor the journal can be written, so the creates in
 * progress are journaled while it still works. A deploy that ends before then writes nothing.
 */
export class ExpiryCheckpointer {
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<boolean> | undefined;
  private stopped = false;
  private readonly startedAt = Date.now();
  private journaledOps = 0;
  private journaledCreates: ReadonlySet<string> = new Set();

  private readonly run: DeployRun;
  private readonly live: LiveDeploy;
  private readonly initialDeploy: boolean;

  constructor(run: DeployRun, live: LiveDeploy, initialDeploy: boolean) {
    this.run = run;
    this.live = live;
    this.initialDeploy = initialDeploy;
  }

  start(): void {
    this.arm(0);
  }

  /**
   * No checkpoint is written once this resolves. It waits for a write already sent only: the reads
   * before one can outlast a force-quit's exit budget.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.sending?.catch(() => undefined);
  }

  private arm(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(
      () => {
        void this.look().catch((error: unknown) => {
          this.run.engine.logger.debug(
            safeMsg`Could not journal the operations in progress before the credentials expire: ${describeAwsFailure(error).summary}`
          );
          this.arm(LOOK_AGAIN_MS);
        });
      },
      Math.min(Math.max(ms, 0), LONGEST_SLEEP_MS)
    );
    this.timer.unref();
  }

  private async look(): Promise<void> {
    const session = await this.session();
    if (typeof session?.sessionToken !== 'string' || session.sessionToken === '') return;
    const { expiration } = session;
    const known = expiration instanceof Date && !Number.isNaN(expiration.getTime());
    const due = known
      ? expiration.getTime() - EXPIRY_LEAD_MS
      : this.startedAt + UNKNOWN_EXPIRY_AFTER_MS;
    if (Date.now() < due) return this.arm(due - Date.now());
    if (known && Date.now() >= expiration.getTime()) return;
    await this.write(known);
    this.arm(LOOK_AGAIN_MS);
  }

  /** The identity S3 requests are signed with; the SDK renews a renewable one on this read. */
  private async session(): Promise<Session | undefined> {
    const client = (this.run.engine.stateBackend as { s3Client?: unknown }).s3Client as
      | { config?: { credentials?: unknown } }
      | undefined;
    const credentials = client?.config?.credentials;
    return typeof credentials === 'function'
      ? ((await (credentials as () => Promise<Session>)()) ?? undefined)
      : undefined;
  }

  private async write(everyOperation: boolean): Promise<void> {
    const { run } = this;
    const { engine } = run;
    await this.live.saveChain().catch(() => undefined);
    const inFlight = inFlightOperationsAsFailed(run, this.live.executors());
    const failed = await journaledFailedOperations(run, inFlight, new Set(), undefined, true);
    const creates = new Set(failed.filter(isKnownCreate).flatMap(resourceKeyOf));
    const ops = run.completedOperations.length + failed.length;
    const gained =
      [...creates].some((key) => !this.journaledCreates.has(key)) ||
      (everyOperation && ops > 0 && run.completedOperations.length !== this.journaledOps);
    if (!gained || this.stopped) return;
    const timestamp = Date.now();
    const completed = [...run.completedOperations];
    const { logger } = engine;
    this.sending = writeRollbackJournalSegment(
      {
        ...engine.rollbackDeps(),
        // The deploy goes on, so a failed checkpoint is no news to the user.
        logger: Object.assign(Object.create(logger) as typeof logger, {
          warn: (message: string) => logger.debug(message),
        }),
      },
      run.stackName,
      completed,
      failed,
      'interrupted',
      this.initialDeploy,
      undefined,
      undefined,
      timestamp,
      [],
      () => engine.journalCheckpoint.timestamps.add(timestamp)
    );
    if (!(await this.sending)) return;
    this.journaledCreates = creates;
    engine.journalCheckpoint.recorded = new Set(
      failed
        .filter((op) => op.pendingCloudControlRequest !== undefined || nextCreateClearsIt(op))
        .flatMap(resourceKeyOf)
    );
    this.journaledOps = completed.length;
  }
}

function isKnownCreate(op: FailedOperation): boolean {
  return (
    op.changeType === 'CREATE' &&
    (op.physicalIdRecoveredFromError === true || op.pendingCloudControlRequest !== undefined)
  );
}
