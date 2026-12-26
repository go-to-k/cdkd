/**
 * go-to-k/cdkd#9351: an SDK provider may narrow its drift readback keys by the captured bag
 * (`getDriftReadbackKeys(type, observed)`), e.g. a key AWS always holds but fills in only after
 * the create returns. The capture stamps unset keys from the narrowed list; drift must read with
 * the same bag, so a list stamped before a provider narrowed (an older record) heals instead of
 * reporting the late-filled key.
 *
 * Generated over every registered SDK provider type and, per type, the empty bag, the bag holding
 * every readback key and schema property (as a scalar, and as an object with a `Type` member),
 * and each bag minus each key:
 *
 * - the narrowed list is a subset of the unnarrowed one;
 * - a fresh capture's stamp lists nothing the narrowed list drops;
 * - a record stamped with every unnarrowed key the bag lacks (the pre-narrowing capture), read
 *   against AWS holding every key, reports exactly what the fresh capture's record reports.
 */
import { describe, expect, it } from 'vite-plus/test';
import { loadProviderRegistries } from '../_provider-registries.js';
import {
  readbackKeysOf,
  stampCcUnsetKeysAtCapture,
  unsetKeysForRead,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SENTINEL = 'cdkd-9351-value';

const { realAws, emulator } = loadProviderRegistries();

const CASES: Array<[string, ResourceProvider, readonly string[]]> = [];
for (const registry of [realAws, emulator]) {
  for (const type of registry.getRegisteredTypes()) {
    if (registry.getProviderType(type) !== 'sdk') continue;
    const provider = registry.getProvider(type);
    const full = readbackKeysOf(provider, type);
    if (full === undefined || full.length === 0) continue;
    if (CASES.some(([t, p]) => t === type && p === provider)) continue;
    CASES.push([type, provider, full]);
  }
}

const VALUES: readonly unknown[] = [SENTINEL, { Type: SENTINEL }];

function bagOf(keys: readonly string[], value: unknown = SENTINEL): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, value]));
}

function observedShapes(type: string, full: readonly string[]): Array<Record<string, unknown>> {
  const keys = [...new Set([...full, ...(TOP_LEVEL_PROPERTIES.get(type) ?? [])])];
  return [
    {},
    ...VALUES.flatMap((value) => [
      bagOf(keys, value),
      ...keys.map((drop) => bagOf(keys.filter((key) => key !== drop), value)),
    ]),
  ];
}

function readUnset(type: string, provider: ResourceProvider, state: ResourceState, aws: object) {
  return unsetKeysForRead(type, state, aws as Record<string, unknown>, { ccRead: false, provider });
}

function freshCapture(type: string, provider: ResourceProvider, observed: Record<string, unknown>) {
  const fresh = record(type, observed);
  stampCcUnsetKeysAtCapture(fresh, provider, 'sdk');
  return fresh;
}

function record(
  type: string,
  observed: Record<string, unknown>,
  unset?: string[]
): ResourceState {
  return {
    resourceType: type,
    provisionedBy: 'sdk',
    physicalId: 'id-9351',
    properties: {},
    observedProperties: observed,
    ...(unset === undefined ? {} : { ccUnsetKeysAtCapture: unset }),
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
}

describe('readback keys narrowed by the capture agree at capture and at read (#9351)', () => {
  it('sees every registered SDK provider type, narrowing ones included', () => {
    expect(CASES.length).toBeGreaterThan(40);
    const narrowing = CASES.filter(([type, provider, full]) =>
      observedShapes(type, full).some(
        (observed) => (readbackKeysOf(provider, type, observed) ?? []).length < full.length
      )
    ).map(([type]) => type);
    expect(narrowing).toEqual(
      expect.arrayContaining([
        'AWS::CertificateManager::Certificate',
        'AWS::ECS::Service',
        'AWS::Lambda::MicrovmImage',
      ])
    );
    const reporting = CASES.filter(
      ([type, provider, full]) =>
        readUnset(type, provider, freshCapture(type, provider, {}), bagOf(full)).length > 0
    );
    expect(reporting.length).toBeGreaterThan(CASES.length / 2);
  });

  it.each(CASES.map(([type, provider, full]) => ({ type, provider, full })))(
    '$type',
    ({ type, provider, full }) => {
      const aws = bagOf(full);
      for (const observed of observedShapes(type, full)) {
        const narrowed = readbackKeysOf(provider, type, observed) ?? [];
        const shape = JSON.stringify(Object.keys(observed));
        expect(full, shape).toEqual(expect.arrayContaining([...narrowed]));

        const fresh = freshCapture(type, provider, observed);
        expect(
          (fresh.ccUnsetKeysAtCapture ?? []).filter((key) => !narrowed.includes(key)),
          shape
        ).toEqual([]);

        const stale = full.filter((key) => !Object.hasOwn(observed, key));
        expect(readUnset(type, provider, record(type, observed, stale), aws), shape).toEqual(
          readUnset(type, provider, fresh, aws)
        );
      }
    }
  );
});
