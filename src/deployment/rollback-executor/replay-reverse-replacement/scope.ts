import type { ResourceProvider } from '../../../types/resource.js';
import type { ProviderRoutingDecision } from '../../../provisioning/provider-registry.js';
import type { deleteFirstBlocker } from '../plan.js';
import type { replayPrefixScope } from '../names.js';
import type { RollbackDeleteGuardScope } from '../messages.js';
import type { ReplayOpScope } from '../replay-scope.js';
import type { MarkedRecreateScope } from './failures.js';

export interface ReverseReplacementScope {
  current: NonNullable<ReplayOpScope['stateResources'][string]>;
  prev: NonNullable<ReplayOpScope['op']['previousState']>;
  oldType: string;
  typeChanged: boolean;
  resolvedPrevProps: Record<string, unknown>;
  deleteFirstBlocked: ReturnType<typeof deleteFirstBlocker>;
  reverseDeleteFirst: boolean;
  createProvider: ResourceProvider;
  createProvisionedBy: ProviderRoutingDecision['provisionedBy'];
  replayCreateProps: () => Record<string, unknown>;
  inOriginalPrefix: ReturnType<typeof replayPrefixScope>;
  resolveNewDeleteRoute: () => {
    provider: ResourceProvider;
    provisionedBy: 'sdk' | 'cc-api' | undefined;
  };
  newDeleteGuardScope: (provisionedBy: 'sdk' | 'cc-api' | undefined) => RollbackDeleteGuardScope;
  newCopyClaimed: ReturnType<ReplayOpScope['inlinePolicyWriters']['claimedFor']>;
  recreateCleanup: MarkedRecreateScope;
}
