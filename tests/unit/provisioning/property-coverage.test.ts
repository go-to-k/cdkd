import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import {
  classifyCoverage,
  fixtureFilename,
  formatClassification,
  listFixtureFilenames,
  loadBackfillMap,
  loadBogusToleranceMap,
  loadSchemaFixture,
} from './_property-coverage-utils.js';

const providerClasses = await loadProviderClasses();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const BACKFILL_PATH = join(__dirname, '..', '..', 'fixtures', 'cfn-schemas', '_todo-backfill.json');

const registry = new ProviderRegistry();
registerAllProviders(registry, providerClasses);
const registeredTypes = registry.getRegisteredTypes().sort();

if (process.env.CDKD_GENERATE_BACKFILL === 'true') {
  const backfillTypes: Record<string, string[]> = {};
  let totalGap = 0;
  for (const resourceType of registeredTypes) {
    const fixture = loadSchemaFixture(resourceType);
    if (!fixture) continue;
    const provider = registry.getProvider(resourceType);
    const handled = provider.handledProperties?.get(resourceType);
    const byDesign = provider.unhandledByDesign?.get(resourceType);
    const readOnly = new Set(fixture.readOnlyProperties);
    const gap: string[] = [];
    for (const prop of fixture.properties) {
      if (handled?.has(prop)) continue;
      if (byDesign?.has(prop)) continue;
      if (readOnly.has(prop)) continue;
      gap.push(prop);
    }
    if (gap.length > 0) {
      backfillTypes[resourceType] = gap.sort();
      totalGap += gap.length;
    }
  }
  let existingBogusTolerated: Record<string, Record<string, string>> = {};
  if (existsSync(BACKFILL_PATH)) {
    try {
      const existing = JSON.parse(readFileSync(BACKFILL_PATH, 'utf8')) as {
        bogusTolerated?: Record<string, Record<string, string>>;
      };
      existingBogusTolerated = existing.bogusTolerated ?? {};
    } catch {
      // Malformed file: regenerate.
    }
  }
  const file = {
    _comment: [
      'Per-type backfill TODO for the SDK Provider property-coverage test',
      '(`tests/unit/provisioning/property-coverage.test.ts`, issue #391).',
      '',
      '`types` lists CFn schema properties NOT yet covered by the provider\'s',
      'handledProperties or unhandledByDesign for that type. Auto-generated:',
      '  CDKD_GENERATE_BACKFILL=true vp test run property-coverage',
      '',
      'How to retire a `types` entry:',
      "  1. If the provider's create()/update() ALREADY wires the property",
      '     to the SDK call, add it to handledProperties.get(type).',
      '  2. If the provider intentionally does NOT wire it (create-only,',
      '     deprecated, covered by a separate resource, etc.), add it to',
      '     unhandledByDesign.get(type) with a one-line rationale.',
      '  3. Remove the entry from this file.',
      '',
      '`bogusTolerated` lists properties the provider DECLARES in',
      'handledProperties (or unhandledByDesign) but that the CFn schema does',
      'NOT have. Typically SDK-only request fields (e.g. ClientToken) or',
      "stale aliases the provider author predated the schema rename. Each",
      'entry MUST carry a one-line rationale; the section is preserved across',
      'regenerations of the `types` block.',
    ],
    types: backfillTypes,
    bogusTolerated: existingBogusTolerated,
  };
  writeFileSync(BACKFILL_PATH, JSON.stringify(file, null, 2) + '\n', 'utf8');
  console.log(
    `[property-coverage] wrote ${BACKFILL_PATH}: ${Object.keys(backfillTypes).length} type(s), ${totalGap} property/ies`
  );
}

const backfill = loadBackfillMap();
const bogusTolerance = loadBogusToleranceMap();

describe('SDK Provider property coverage', () => {
  it('every registered type has a schema fixture', () => {
    const missing = registeredTypes.filter((t) => loadSchemaFixture(t) === undefined);
    expect(
      missing,
      missing.length > 0
        ? `Missing schema fixtures for ${missing.length} type(s): ${missing.join(', ')}.\n` +
            `Run: node scripts/refresh-cfn-schemas.mjs --only-missing`
        : ''
    ).toEqual([]);
  });

  for (const resourceType of registeredTypes) {
    it(`${resourceType}: every CFn schema property is accounted for`, () => {
      const fixture = loadSchemaFixture(resourceType);
      if (!fixture) {
        return;
      }
      const provider = registry.getProvider(resourceType);
      const handled = provider.handledProperties?.get(resourceType);
      const byDesign = provider.unhandledByDesign?.get(resourceType);
      const backfillProps = backfill[resourceType];

      const c = classifyCoverage({
        resourceType,
        schemaProperties: fixture.properties,
        readOnlyProperties: fixture.readOnlyProperties,
        handledProperties: handled,
        unhandledByDesign: byDesign,
        backfillProperties: backfillProps,
        bogusTolerated: bogusTolerance[resourceType],
      });

      const failed = c.unaccounted.length > 0 || c.bogus.length > 0;
      expect(failed, formatClassification(c)).toBe(false);
    });
  }

  it('no stale fixture files for unregistered types', () => {
    const registeredFilenames = new Set(registeredTypes.map(fixtureFilename));
    const onDisk = listFixtureFilenames();
    const stale = onDisk.filter((f) => !registeredFilenames.has(f));
    expect(
      stale,
      stale.length > 0
        ? `Stale schema fixtures (provider unregistered): ${stale.join(', ')}.\n` +
            `Delete from tests/fixtures/cfn-schemas/ if the provider is intentionally gone.`
        : ''
    ).toEqual([]);
  });

  it('every backfill entry corresponds to a registered type', () => {
    const registeredSet = new Set(registeredTypes);
    const unknown = Object.keys(backfill).filter((t) => !registeredSet.has(t));
    expect(
      unknown,
      unknown.length > 0
        ? `Backfill TODO references ${unknown.length} unregistered type(s): ${unknown.join(', ')}.\n` +
            `Remove these entries from tests/fixtures/cfn-schemas/_todo-backfill.json.`
        : ''
    ).toEqual([]);
  });

  it('backfill TODO file is a valid {types: {type: [props]}} shape', () => {
    for (const [type, props] of Object.entries(backfill)) {
      expect(Array.isArray(props), `backfill[${type}] must be a string array`).toBe(true);
      for (const prop of props) {
        expect(typeof prop, `backfill[${type}] entries must be strings`).toBe('string');
      }
    }
  });

  const declaredFor = (
    provider: ReturnType<typeof registry.getProvider>,
    type: string,
    backfillProps: readonly string[] | undefined
  ): Set<string> =>
    new Set<string>([
      ...(provider.handledProperties?.get(type) ?? []),
      ...(provider.unhandledByDesign?.get(type)?.keys() ?? []),
      ...(backfillProps ?? []),
    ]);

  it('every bogus-tolerated entry is well-formed', () => {
    const registeredSet = new Set(registeredTypes);
    const problems: string[] = [];
    for (const [type, entries] of Object.entries(bogusTolerance)) {
      if (!registeredSet.has(type)) {
        problems.push(`bogusTolerated.${type}: not a registered type`);
        continue;
      }
      if (entries === null || typeof entries !== 'object') {
        problems.push(`bogusTolerated.${type}: must be an object`);
        continue;
      }
      const declared = declaredFor(registry.getProvider(type), type, backfill[type]);
      for (const [propName, rationale] of Object.entries(entries)) {
        if (typeof rationale !== 'string' || rationale.trim().length === 0) {
          problems.push(`bogusTolerated.${type}.${propName}: rationale must be a non-empty string`);
        }
        if (!declared.has(propName)) {
          problems.push(
            `bogusTolerated.${type}.${propName}: no declaration names this property ` +
              '(not in handledProperties, unhandledByDesign, or the backfill list), so no ' +
              'reader ever consults the entry. Delete it, or restore the declaration it was ' +
              'written for.'
          );
        }
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('the declaration union reaches each of the three sets classifyCoverage walks', () => {
    // Each synthetic provider declares P through one arm only; live entries do not exercise every
    // arm.
    const T = 'AWS::Synthetic::Thing';
    type Provider = ReturnType<typeof registry.getProvider>;
    const asProvider = (p: Pick<Provider, 'handledProperties' | 'unhandledByDesign'>): Provider =>
      p as Provider;
    const handledOnly = asProvider({ handledProperties: new Map([[T, new Set(['P'])]]) });
    const byDesignOnly = asProvider({
      unhandledByDesign: new Map([[T, new Map([['P', 'a rationale']])]]),
    });
    const bare = asProvider({});

    expect(declaredFor(handledOnly, T, undefined).has('P'), 'handledProperties arm').toBe(true);
    expect(declaredFor(byDesignOnly, T, undefined).has('P'), 'unhandledByDesign arm').toBe(true);
    expect(declaredFor(bare, T, ['P']).has('P'), 'backfill arm').toBe(true);
    expect(declaredFor(bare, T, undefined).has('P'), 'no arm').toBe(false);
    expect(
      declaredFor(asProvider({ handledProperties: new Map([['AWS::Other::Type', new Set(['P'])]]) }), T, undefined).has('P'),
      'a sibling type\'s declaration'
    ).toBe(false);
  });

  it('no bogus-tolerated entry has become stale (schema now contains the property)', () => {
    const stale: string[] = [];
    for (const [type, entries] of Object.entries(bogusTolerance)) {
      const fixture = loadSchemaFixture(type);
      if (!fixture) continue;
      const schemaSet = new Set(fixture.properties);
      for (const prop of Object.keys(entries)) {
        if (schemaSet.has(prop)) {
          stale.push(
            `bogusTolerated.${type}.${prop} — property is NOW in the CFn schema; remove the tolerance entry`
          );
        }
      }
    }
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
