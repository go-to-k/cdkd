/**
 * Generated invariant over every SDK-routed type the registry snapshot names
 * (go-to-k/cdkd#7274, the SDK-route residue of #7271): for each array its
 * schema marks `insertionOrder: false`, an AWS-side reorder of a two-element
 * list is no drift and a changed element is drift, through the comparator
 * every drift seam calls (`calculateResourceDrift` with the record's type and
 * the SDK provider's OWN declarations, as `cdkd drift`, the `drift --revert`
 * re-read and the deploy convergence check pass them). Before the fix only a
 * path the provider declared by hand compared as a set.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import {
  registryDriftUnorderedPaths,
  withoutOrderSignificant,
} from '../../../src/provisioning/registry-unordered-paths.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

/** Every SDK-provider type with a schema-unordered list, with its leaf paths. */
const population = registry
  .getRegisteredTypes()
  .filter((type) => UNORDERED_PATHS_SNAPSHOT.has(type))
  .sort()
  .map((type) => [type, registryDriftUnorderedPaths(type)] as const);

const SHAPES: ReadonlyArray<{ name: string; a: unknown; b: unknown; c: unknown }> = [
  { name: 'string', a: 'alpha', b: 'beta', c: 'gamma' },
  { name: 'number', a: 2, b: 1, c: 3 },
  { name: 'object', a: { V: 'alpha', N: 1 }, b: { V: 'beta', N: 2 }, c: { V: 'gamma', N: 3 } },
];

/** A bag holding `list` at the dotted leaf `at`; an intermediate the snapshot names is a one-element list. */
function bagAt(at: string, list: unknown[], arrays: ReadonlySet<string>): Record<string, unknown> {
  const segments = at.split('.');
  let value: unknown = list;
  for (let i = segments.length - 1; i >= 1; i--) {
    const node: Record<string, unknown> = { [segments[i]!]: value };
    value = arrays.has(segments.slice(0, i).join('.')) ? [node] : node;
  }
  return { [segments[0]!]: value };
}

describe('SDK-routed types compare schema-unordered lists as sets (go-to-k/cdkd#7274)', () => {
  it('covers the SDK population (literal floor, measured 86 types)', () => {
    expect(population.length).toBeGreaterThan(80);
  });

  it.each(population)('%s', (type, paths) => {
    const provider = registry.getProvider(type);
    const declared = provider.getDriftUnorderedPaths?.(type) ?? [];
    const arrays = new Set(paths.map((p) => p.slice(0, -2)));
    for (const path of paths) {
      const at = path.slice(0, -2);
      for (const { name, a, b, c } of SHAPES) {
        const label = `${type} ${at} (${name})`;
        const opts = { unorderedPaths: declared, resourceType: type };
        const baseline = bagAt(at, [a, b], arrays);
        expect(calculateResourceDrift(baseline, bagAt(at, [b, a], arrays), opts), `${label}: reorder`).toEqual(
          []
        );
        expect(
          calculateResourceDrift(baseline, bagAt(at, [a, c], arrays), opts).length,
          `${label}: change`
        ).toBeGreaterThan(0);
      }
    }
  });

  it("drift --revert's re-read through an SDK provider finds a reordered set applied", () => {
    const type = 'AWS::ECS::TaskDefinition';
    const provider = registry.getProvider(type);
    expect(registryDriftUnorderedPaths(type)).toContain('RequiresCompatibilities[]');
    const sent = { RequiresCompatibilities: ['EC2', 'FARGATE'] };
    const live = { RequiresCompatibilities: ['FARGATE', 'EC2'] };
    expect(sentDiffPaths(sent, live, ['RequiresCompatibilities'], provider, type, sent)).toEqual([]);
    expect(
      sentDiffPaths(sent, { RequiresCompatibilities: ['FARGATE'] }, ['RequiresCompatibilities'], provider, type, sent)
    ).toEqual(['RequiresCompatibilities']);
  });

  it('keeps a list the schema leaves ordered positional on an SDK type', () => {
    // ECS marks a container's Command `insertionOrder: true`; its list holds the element order.
    const type = 'AWS::ECS::TaskDefinition';
    const at = (command: string[]) => ({ ContainerDefinitions: [{ Name: 'c', Command: command }] });
    expect(calculateResourceDrift(at(['sh', '-c']), at(['-c', 'sh']), { resourceType: type })).not.toEqual([]);
  });

  it('adds nothing without a resource type', () => {
    expect(calculateResourceDrift({ L: ['a', 'b'] }, { L: ['b', 'a'] })).not.toEqual([]);
  });
});

describe('withoutOrderSignificant (go-to-k/cdkd#7274)', () => {
  it('drops a schema path an order-significant entry matches, keeping its container', () => {
    expect(
      withoutOrderSignificant(
        ['Layers[]', 'ContainerDefinitions[]', 'ContainerDefinitions.Command[]', 'Other[]'],
        ['Layers', 'ContainerDefinitions.Command']
      )
    ).toEqual(['ContainerDefinitions[]', 'Other[]']);
  });

  it('returns the list unchanged when nothing is order-significant', () => {
    const paths = ['A[]'];
    expect(withoutOrderSignificant(paths, [])).toBe(paths);
  });
});
