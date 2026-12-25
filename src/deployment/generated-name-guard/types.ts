import type { ResourceChange, ResourceState, StackOrphanRecord } from '../../types/state.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../types/resource.js';
import type { RollbackJournal } from '../../types/rollback-journal.js';
import type { RetainedResource } from '../../state/s3-state-backend.js';
import { backoffSleep } from '../guard-read-retry.js';

export type GeneratedNameVerdict =
  | { kind: 'free' }
  | { kind: 'licensed'; holder: string; via: LicenseSource }
  | { kind: 'held'; holder: string; ownIntent?: 'abandoned' | 'failed' }
  | { kind: 'unchecked'; error: unknown }
  | { kind: 'failed'; error: unknown };

export type LicenseSource = 'record' | 'orphan' | 'journal' | 'ledger' | 'retained' | 'history';

export interface Candidate {
  logicalId: string;
  resourceType: string;
  name: string;
  property: string | undefined;
  provider: ResourceProvider;
  properties: Record<string, unknown>;
  /**
   * Deferred: the lookup needs a property known only at create time; never look up against a
   * guessed default.
   */
  deferred: boolean;
  generation?: number;
  /** Its create refuses a taken name: only its intent is recorded, nothing is looked up. */
  refusesTakenName?: true;
}

export interface KeptInHistory {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  keptAt?: number;
}

export interface GeneratedNameGuardInput {
  stackName: string;
  region: string;
  changes: Iterable<ResourceChange>;
  providerFor(input: { resourceType: string; properties: Record<string, unknown> }): {
    provider: ResourceProvider;
    provisionedBy: ProvisionedBy;
  };
  records: Readonly<Record<string, ResourceState>>;
  orphans: readonly StackOrphanRecord[] | undefined;
  loadJournal(): Promise<RollbackJournal | null>;
  loadRetained(): Promise<readonly RetainedResource[] | null>;
  loadKeptInHistory?(): Promise<readonly KeptInHistory[]>;
  accountInfo(): Promise<{ partition: string; region: string; accountId: string }>;
  /** Epoch ms: last lease renewal plus renewal interval of an expired lock's abandoned run. */
  abandonedRunAt?: number;
  timing?: Partial<GuardTiming>;
  warn?(message: string): void;
  /** With `stackInstanceId`, orphans, `retained.json` and history license nothing. */
  newScheme?: boolean;
  replacementGeneration?(change: ResourceChange): number | undefined;
}

export interface GuardTiming {
  now(): number;
  /** Ends early on `signal`, so an interrupted cooldown does not hold the process open. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  cooldownMs: number;
  cooldownStepMs: number;
}

export const GROUP_WINDOW_MS = 15;

export const DEFAULT_TIMING: GuardTiming = {
  now: () => Date.now(),
  sleep: backoffSleep,
  // SQS keeps a deleted queue's name for 60s; S3 answers for a just-deleted bucket about as long.
  cooldownMs: 65_000,
  cooldownStepMs: 10_000,
};

export const STILL_LISTED_WHILE_DELETING: ReadonlySet<string> = new Set([
  'AWS::SQS::Queue',
  'AWS::S3::Bucket',
]);

export const KEPT_AT_SKEW_MS = 60_000;
