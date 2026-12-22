import { namingSecretsFor, printingSecretsFor } from '../masking.js';
import type { ResourceState } from '../../../types/state.js';
import { secretNameNeedlesOf, secretNamesReadBy } from '../../secret-name-needles.js';
import {
  type RecordedSecretValues,
  recordLogOnlyValue,
  unionOfSecretBags,
} from '../../secret-redaction.js';
import type { RollbackDeps } from './deps.js';

export function replayPrintingBag(
  deps: RollbackDeps,
  entries: readonly {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    properties?: Record<string, unknown> | undefined;
  }[],
  stateResources: Record<string, ResourceState>
): RecordedSecretValues {
  const read: RecordedSecretValues = new Map();
  for (const entry of entries) {
    const names = secretNamesReadBy(
      entry.logicalId,
      { properties: entry.properties },
      stateResources,
      (otherId) => ({
        secrets: namingSecretsFor(deps.secretsRun(), otherId),
        embedded: deps.secretsRun().perResourceSecrets.get(otherId),
      })
    );
    for (const needle of names) recordLogOnlyValue(read, needle);
  }
  const own: RecordedSecretValues = new Map();
  for (const entry of entries) {
    const needles = secretNameNeedlesOf(
      entry.logicalId,
      {
        resourceType: entry.resourceType,
        physicalId: entry.physicalId,
        properties: entry.properties,
      },
      namingSecretsFor(deps.secretsRun(), entry.logicalId),
      { embedded: deps.secretsRun().perResourceSecrets.get(entry.logicalId) }
    );
    for (const needle of needles ?? []) recordLogOnlyValue(own, needle);
  }
  return unionOfSecretBags([
    ...entries.map((entry) => printingSecretsFor(deps.secretsRun(), entry.logicalId)),
    own,
    read,
  ]);
}
