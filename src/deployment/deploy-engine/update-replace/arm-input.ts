import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import type { ProviderRoutingDecision } from '../../../provisioning/provider-registry.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';

export interface ReplacementArmInput {
  currentResource: ResourceState;
  equalIdIsSameResource: boolean;
  logicalId: string;
  noEchoDeleteValues: NoEchoDeleteValues | undefined;
  oldDeleteProvider: ResourceProvider;
  oldDeleteRoute: ProviderRoutingDecision;
  oldResourceType: string;
  replaceDecision: ProviderRoutingDecision;
  replaceProps: Record<string, unknown>;
  replaceProvider: ResourceProvider;
  resolvedProps: Record<string, unknown>;
  resourceType: string;
  stackName: string;
  updateReplacePolicy: 'Delete' | 'Retain' | 'Snapshot' | undefined;
  updateSecrets: RecordedSecretValues;
  typedPayloadLeaves?: (string | number)[][] | undefined;
  customResourceStackId?: string | undefined;
}
