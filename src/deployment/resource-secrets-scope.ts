import { AsyncLocalStorage } from 'node:async_hooks';
import { installLogLineMaskerSource } from '../utils/log-line-masker.js';
import {
  containsRecordedSecret,
  createUnionSecretMasker,
  hasMaskableValues,
  maskFreestandingShortSecrets,
} from './secret-redaction.js';
import { installBoundSecretContainment } from '../provisioning/masked-retry-logger.js';
import type { RecordedSecretValues } from './secret-redaction.js';

/**
 * Kept off CreateContext because keys are secret plaintext. A leaf module: deploy-engine already
 * imports rollback-executor.
 */
const currentResourceSecretsStore = new AsyncLocalStorage<RecordedSecretValues>();

/** All bound bags, since a parent stack's secret can reach a nested child's log line. */
const boundSecretBagsStore = new AsyncLocalStorage<readonly RecordedSecretValues[]>();

installLogLineMaskerSource(() => {
  const bags = boundSecretBagsStore.getStore();
  if (bags === undefined || !bags.some((bag) => hasMaskableValues(bag))) return undefined;
  return createUnionSecretMasker(bags);
});

installBoundSecretContainment((raw) => {
  const bags = boundSecretBagsStore.getStore();
  return bags !== undefined && containsRecordedSecret(bags, raw);
});

export function withCurrentResourceSecrets<T>(secrets: RecordedSecretValues, fn: () => T): T {
  const outer = boundSecretBagsStore.getStore() ?? [];
  return boundSecretBagsStore.run([...outer, secrets], () =>
    currentResourceSecretsStore.run(secrets, fn)
  );
}

/**
 * Masks logs only: these needles must never reach getCurrentResourceSecrets readers, which seed or
 * compare with them.
 */
export function withPrintingSecrets<T>(secrets: RecordedSecretValues, fn: () => T): T {
  const outer = boundSecretBagsStore.getStore() ?? [];
  return boundSecretBagsStore.run([...outer, secrets], fn);
}

/** Never enumerate or log the keys: they are secret plaintext. */
export function boundPrintingBags(): readonly RecordedSecretValues[] {
  return boundSecretBagsStore.getStore() ?? NO_BOUND_BAGS;
}

/** One shared instance: callers compare it by identity (memo key). */
const NO_BOUND_BAGS: readonly RecordedSecretValues[] = Object.freeze([]);

/** For text a custom resource handler wrote: it may name a short secret in a sentence. */
export function maskHandlerText(
  text: string,
  mask: ((text: string) => string) | undefined
): string {
  return maskFreestandingShortSecrets(mask === undefined ? text : mask(text), boundPrintingBags());
}

/** Never enumerate or log the keys: they are secret plaintext. */
export function getCurrentResourceSecrets(): RecordedSecretValues | undefined {
  return currentResourceSecretsStore.getStore();
}
