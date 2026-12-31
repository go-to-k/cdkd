import type { StateSetup } from '../state.js';
import type { RollbackOptions } from './options.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { CrossPrefixGuard } from '../../../state/stack-registry.js';
import type { AwsClients } from '../../../utils/aws-clients.js';
import type { loadProviderClasses } from '../../../provisioning/register-providers.js';

export interface RollbackReplayContext {
  providerClasses: Awaited<ReturnType<typeof loadProviderClasses>>;
  setup: StateSetup;
  options: RollbackOptions;
  logger: ConsoleLogger;
  stackName: string;
  region: string;
  crossPrefixScan: ReturnType<CrossPrefixGuard['full']>;
  finalSnapshotClients: AwsClients;
  skipConfirmation: boolean;
}
