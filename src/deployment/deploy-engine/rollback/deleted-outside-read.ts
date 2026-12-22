import type { DeletedOutsideReadDeps } from '../../deleted-outside-cdkd.js';
import { withPrintingSecrets } from '../../resource-secrets-scope.js';
import { secretNameBagFor } from '../masking.js';
import type { RollbackDeps } from './deps.js';

export function deletedOutsideReadDeps(deps: RollbackDeps): DeletedOutsideReadDeps {
  return {
    providerRegistry: deps.providerRegistry,
    withPrinting: (logicalId, read) =>
      withPrintingSecrets(secretNameBagFor(deps.secretsRun(), logicalId), read),
  };
}
