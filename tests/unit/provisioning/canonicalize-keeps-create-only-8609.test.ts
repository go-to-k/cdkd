/**
 * go-to-k/cdkd#8609: the diff compares through a provider's
 * `canonicalizeDesiredProperties`, so the deploy engine's resolved create-only
 * check must too, or a spelling the diff reads as equal (an EC2 rule's
 * `IpProtocol` `42` / `"42"`) reads as a move there: a replacement nobody
 * asked for. Generated over every registered type whose provider has the hook
 * × every create-only path (the committed snapshot plus the measured spec
 * paths) × sample values: a record holding a value and a resolved bag holding
 * its canonical spelling never replace.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { withSpecReplacementPaths } from '../../../src/provisioning/create-only-properties.js';
import { keyOrderFreeJson } from '../../../src/deployment/deploy-value-equality.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { raiseResolvedCreateOnlyReplacements } from '../../../src/deployment/deploy-engine/update/create-only-moves.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  const { CREATE_ONLY_PATHS_SNAPSHOT: snapshot } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    ...actual,
    getCreateOnlyPropertyPaths: vi.fn(async (type: string) =>
      actual.withSpecReplacementPaths(type, snapshot.get(type) ?? [])
    ),
  };
});

const SAMPLES: readonly unknown[] = [
  'value-a',
  'Value-A',
  'arn:aws:kinesis:us-east-1:123456789012:stream/s-a',
  42,
  '42',
  'tcp',
  true,
  'true',
  ['b', 'a'],
  { Member: 'm', Other: 1 },
];

/** An object holding `leaf` at `segments`. */
function place(segments: readonly string[], leaf: unknown): Record<string, unknown> {
  let node: unknown = leaf;
  for (let i = segments.length - 1; i >= 0; i--) node = { [segments[i]!]: node };
  return node as Record<string, unknown>;
}

describe('the resolved create-only check compares canonical spellings (go-to-k/cdkd#8609)', () => {
  it('a value and its canonical spelling never replace, for every canonicalizing provider', async () => {
    const { realAws } = loadProviderRegistries();
    const engine = {
      diffCalculator: new DiffCalculator(),
      providerRegistry: realAws,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      replacementRun: {
        replacedFromInPlaceRow: new Set<string>(),
        numberSpellings: { respellings: new Map(), readers: new Set() },
      },
    } as never;
    const providers = new Set<string>();
    let respelled = 0;
    for (const type of realAws.getRegisteredTypes()) {
      const provider = realAws.getProvider(type);
      if (provider.canonicalizeDesiredProperties === undefined) continue;
      providers.add(provider.constructor.name);
      for (const path of withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [])) {
        if (path.includes('*')) continue;
        for (const sample of SAMPLES) {
          const current = place(path, structuredClone(sample));
          const desired = provider.canonicalizeDesiredProperties(type, structuredClone(current));
          if (keyOrderFreeJson(desired) === keyOrderFreeJson(current)) continue;
          respelled++;
          const change: ResourceChange = {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: type,
            propertyChanges: [],
          };
          await raiseResolvedCreateOnlyReplacements({
            stackName: 'S',
            engine,
            logicalId: 'R',
            resourceType: type,
            template: undefined,
            current,
            desired,
            change,
            templateProperties: place(path, { Ref: 'Up' }),
            judged: () => false,
            approve: async () => true,
            declinedError: () => new Error('declined'),
          });
          expect([type, path.join('.'), sample, change.propertyChanges]).toEqual([
            type,
            path.join('.'),
            sample,
            [],
          ]);
        }
      }
    }
    // Floors: the hook's current population, and at least one create-only
    // value a canonicalizer respells (EC2 `IpProtocol`), so the case is live.
    expect(providers.size).toBeGreaterThanOrEqual(4);
    expect(respelled).toBeGreaterThan(0);
  });
});
