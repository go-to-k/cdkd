/**
 * go-to-k/cdkd#9351: an SDK provider may narrow its drift readback keys by the captured bag
 * (`getDriftReadbackKeys(type, observed)`), e.g. a key AWS always holds but fills in only after
 * the create returns. The capture stamps unset keys from the narrowed list; drift must read with
 * the same bag, so a list stamped before a provider narrowed (an older record) heals instead of
 * reporting the late-filled key.
 *
 * Generated over every registered SDK provider type and, per type, the empty bag, the bag holding
 * every key (as a scalar, and as an object with a `Type` member), and each bag minus each key:
 *
 * - the narrowed list is a subset of the unnarrowed one;
 * - a record stamped with every unnarrowed key the bag lacks (the pre-narrowing capture), read
 *   against AWS holding every key, reports only keys the narrowed list keeps;
 * - a fresh capture's stamp lists nothing the narrowed list drops.
 */
import { describe, expect, it } from 'vite-plus/test';
import { loadProviderRegistries } from '../_provider-registries.js';
import {
  readbackKeysOf,
  stampCcUnsetKeysAtCapture,
  unsetKeysForRead,
} from '../../../src/provisioning/cc-unset-at-capture.js';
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

function observedShapes(full: readonly string[]): Array<Record<string, unknown>> {
  return [
    {},
    ...VALUES.flatMap((value) => [
      bagOf(full, value),
      ...full.map((drop) => bagOf(full.filter((key) => key !== drop), value)),
    ]),
  ];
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
      observedShapes(full).some(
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
  });

  it.each(CASES.map(([type, provider, full]) => ({ type, provider, full })))(
    '$type',
    ({ type, provider, full }) => {
      const aws = bagOf(full);
      for (const observed of observedShapes(full)) {
        const narrowed = readbackKeysOf(provider, type, observed) ?? [];
        const shape = JSON.stringify(Object.keys(observed));
        expect(full, shape).toEqual(expect.arrayContaining([...narrowed]));

        const stale = full.filter((key) => !Object.hasOwn(observed, key));
        const reported = unsetKeysForRead(type, record(type, observed, stale), aws, {
          ccRead: false,
          provider,
        });
        expect(
          reported.filter((key) => !narrowed.includes(key)),
          shape
        ).toEqual([]);

        const fresh = record(type, observed);
        stampCcUnsetKeysAtCapture(fresh, provider, 'sdk');
        expect(
          (fresh.ccUnsetKeysAtCapture ?? []).filter((key) => !narrowed.includes(key)),
          shape
        ).toEqual([]);
      }
    }
  );
});
