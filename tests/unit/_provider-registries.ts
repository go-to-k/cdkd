import { ProviderRegistry } from '../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../src/provisioning/register-providers.js';
import {
  runWithRealAws,
  setAwsEndpointOverrideSource,
} from '../../src/utils/aws-client-defaults.js';

const classes = await loadProviderClasses();

/** Register each SDK route in the mode where it is available. */
export function loadProviderRegistries(
  realAws = new ProviderRegistry(),
  emulator = new ProviderRegistry()
): { realAws: ProviderRegistry; emulator: ProviderRegistry } {
  runWithRealAws(() => registerAllProviders(realAws, classes));
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  try {
    registerAllProviders(emulator, classes);
  } finally {
    setAwsEndpointOverrideSource(undefined);
  }
  return { realAws, emulator };
}
