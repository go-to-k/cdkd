import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalizeRegion } from '../utils/aws-partition.js';

export interface ProducerRegionEvidence {
  readonly regions: readonly string[];
  /** false: refuse every region-less secret reference instead of resolving it locally. */
  readonly complete: boolean;
}

/** A getter, because the deploy engine's reads grow while it provisions. */
const producerRegionsStore = new AsyncLocalStorage<() => ProducerRegionEvidence>();

export function withProducerRegions<T>(evidence: () => ProducerRegionEvidence, fn: () => T): T {
  return producerRegionsStore.run(evidence, fn);
}

/** Treat undefined as incomplete evidence, never as "no producer regions". */
export function getCurrentProducerRegions(): (() => ProducerRegionEvidence) | undefined {
  return producerRegionsStore.getStore();
}

export function inheritProducerRegions(
  own: readonly string[],
  inherited: ProducerRegionEvidence | undefined
): ProducerRegionEvidence {
  const seen = new Set<string>();
  const regions: string[] = [];
  for (const region of [...own, ...(inherited?.regions ?? [])]) {
    const canonical = canonicalizeRegion(region);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    regions.push(region);
  }
  return { regions, complete: inherited?.complete === true };
}
