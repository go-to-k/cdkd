import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { HandledOrphans } from '../create-over-leftover.js';
import type { NoEchoDeps } from '../noecho.js';

export interface RollbackDeps {
  owner: object;
  logger: DeployEngine['logger'];
  options: DeployEngine['options'];
  stackRegion: DeployEngine['stackRegion'];
  stateBackend: DeployEngine['stateBackend'];
  lockManager: DeployEngine['lockManager'];
  providerRegistry: DeployEngine['providerRegistry'];
  secretsRun: () => DeployEngine['secretsRun'];
  noEchoRun: () => DeployEngine['noEchoRun'];
  outputsRun: () => DeployEngine['outputsRun'];
  recordedImports: () => DeployEngine['recordedImports'];
  recordedOutputReads: () => DeployEngine['recordedOutputReads'];
  ccCreateSegments?: () => DeployEngine['replacementRun']['ccCreateSegments'];
  /** Journaled leftovers this deploy already deleted; the next segment write drops them. */
  clearedLeftovers?: () => HandledOrphans;
  /** The deploy's records as state saves them. */
  savedRecords?: (stackName: string) => Record<string, ResourceState>;
  /** What this deploy journaled before its credentials expire; its final segment replaces it. */
  journalCheckpoint?: () => DeployEngine['journalCheckpoint'];
  resumedCreates: () => DeployEngine['resumedCreates'];
  /** Assigns a new map; never clear it in place. */
  resetResumedCreates: () => void;
  absentJournalVersionPurge: () => DeployEngine['absentJournalVersionPurge'];
  interrupted: () => DeployEngine['interrupted'];
  userInterrupted: () => DeployEngine['userInterrupted'];
  noEchoDeps: () => NoEchoDeps;
  recordEvent: DeployEngine['recordEvent'];
  crossStackReadKeyNormalizer: DeployEngine['crossStackReadKeyNormalizer'];
}
