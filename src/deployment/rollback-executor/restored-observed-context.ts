import type { UpdateContext } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { secretPropertiesOf } from '../secret-redaction/recorded-secrecy.js';

/**
 * What the restored record's snapshot tells the update that reverts to it. Only a Cloud Control
 * record's snapshot proves what the Cloud Control read returns, so only it lets that update leave
 * out an unchanged key holding no write-only member, as the deploy does (go-to-k/cdkd#9288).
 */
export function restoredObservedContext(
  restored: Pick<
    ResourceState,
    'provisionedBy' | 'properties' | 'observedProperties' | 'ccReadModelOmittedKeys'
  >
): Pick<
  UpdateContext,
  | 'restoredObservedProperties'
  | 'recordSecretProperties'
  | 'observedBeforeUpdate'
  | 'readModelOmittedKeys'
> {
  const { observedProperties } = restored;
  return {
    restoredObservedProperties: observedProperties,
    recordSecretProperties: secretPropertiesOf(restored.properties),
    ...(restored.provisionedBy === 'cc-api' &&
      observedProperties !== undefined && {
        observedBeforeUpdate: observedProperties,
        ...(restored.ccReadModelOmittedKeys !== undefined && {
          readModelOmittedKeys: restored.ccReadModelOmittedKeys,
        }),
      }),
  };
}
