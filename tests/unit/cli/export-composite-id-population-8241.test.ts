/**
 * go-to-k/cdkd#8241: `cdkd export`'s two hand-written identifier tables in
 * `composite-id-splitters.ts`, held to the registry rather than to the types
 * someone happened to export.
 *
 * - `COMPOSITE_ID_SPLITTERS`: the population is every type whose
 *   `primaryIdentifier` has more than one member, in the registry capture
 *   `tests/fixtures/cfn-primary-identifiers.json` (the daily coverage refresh
 *   re-captures it) or in `@aws-cdk/aws-service-spec`. Each has a splitter, a
 *   mechanical verdict (cdkd never deploys it, or export never imports it), or
 *   a line of {@link BASELINE_FILE}, which only shrinks. Without a splitter,
 *   export refuses the type with the "composite primary identifier" error; a
 *   splitter whose type turned single-member would be skipped, and the single-key
 *   path would send the whole joined physical id as the identifier.
 * - `PRIMARY_IDENTIFIER_FALLBACK` (used when `DescribeType` fails): each row is
 *   the registry's one identifier member, and the committed snapshot's where it
 *   has the type, so the fallback builds the identifier the success path builds.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  COMPOSITE_ID_SPLITTERS,
  PRIMARY_IDENTIFIER_FALLBACK,
} from '../../../src/cli/commands/export/composite-id-splitters.js';
import { cfnRefusesImportDespiteRegistry } from '../../../src/cli/commands/export/type-schema.js';
import { IMPORT_UNSUPPORTED_RECREATABLE_TYPES } from '../../../src/cli/commands/export/plan-types.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/composite-id-splitter-unreviewed-baseline.txt';
const BASELINE_CEILING = 318;

const REGISTRY = (
  JSON.parse(
    readFileSync(resolve(REPO, 'tests/fixtures/cfn-primary-identifiers.json'), 'utf8')
  ) as { primaryIdentifiers: Record<string, readonly string[]> }
).primaryIdentifiers;

const SPEC = (
  createRequire(import.meta.url)('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => {
      all(kind: 'resource'): ReadonlyArray<{
        readonly cloudFormationType: string;
        readonly primaryIdentifier?: readonly string[];
      }>;
    };
  }
).loadAwsServiceSpecSync();

const CANDIDATES: ReadonlySet<string> = new Set([
  ...Object.entries(REGISTRY)
    .filter(([, ids]) => ids.length > 1)
    .map(([type]) => type),
  ...SPEC.all('resource')
    .filter(
      (r) => !r.cloudFormationType.startsWith('AWS::Serverless::') && (r.primaryIdentifier ?? []).length > 1
    )
    .map((r) => r.cloudFormationType),
]);

const hasSplitter = (type: string): boolean => Object.hasOwn(COMPOSITE_ID_SPLITTERS, type);

/** A verdict read from the code: export never builds this type's import identifier. */
function mechanicalVerdict(type: string): string | undefined {
  if (isNonProvisionable(type)) return 'not provisionable';
  if (cfnRefusesImportDespiteRegistry(type) !== undefined) return 'CloudFormation refuses its IMPORT';
  if (IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(type)) return 'export re-creates it, never imports';
  return undefined;
}

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

describe('export composite-id splitters: one verdict per registry composite (#8241)', () => {
  it('reads a non-trivial population', () => {
    // Literal floors, not read from the pool they guard.
    expect(Object.keys(REGISTRY).length).toBeGreaterThanOrEqual(1800);
    expect(CANDIDATES.size).toBeGreaterThanOrEqual(300);
  });

  it('every splitter is for a type the registry identifies by several members', () => {
    const single = Object.keys(COMPOSITE_ID_SPLITTERS).filter(
      (type) => (REGISTRY[type]?.length ?? 0) < 2
    );
    expect(
      single,
      'export takes the single-key path for these, so the splitter never runs and the joined ' +
        'physical id would go out as the identifier: re-read the type and fix or drop the splitter'
    ).toEqual([]);
  });

  it('every composite type has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter((t) => !hasSplitter(t) && mechanicalVerdict(t) === undefined && !baseline.has(t))
      .sort();
    expect(
      unclassified,
      'a type identified by several members has no export verdict: add a COMPOSITE_ID_SPLITTERS ' +
        "entry from its provider's physical id format. Never add it to " +
        BASELINE_FILE
    ).toEqual([]);
  });

  it('the baseline only shrinks: no decided type, no stale line, no duplicate, an exact ceiling', () => {
    const baseline = readBaseline();
    expect(
      baseline.filter((t) => hasSplitter(t) || mechanicalVerdict(t) !== undefined),
      'a decided type: drop its line'
    ).toEqual([]);
    expect(
      baseline.filter((t) => !CANDIDATES.has(t)),
      'no longer a composite type: drop its line'
    ).toEqual([]);
    expect(baseline.length).toBe(new Set(baseline).size);
    // The ratchet's ceiling: a literal, lowered when a line leaves.
    expect(baseline.length).toBe(BASELINE_CEILING);
  });
});

describe('export PRIMARY_IDENTIFIER_FALLBACK agrees with the registry (#8241)', () => {
  it('every row is the registry identifier', () => {
    const wrong = Object.entries(PRIMARY_IDENTIFIER_FALLBACK)
      .filter(([type, field]) => {
        const ids = REGISTRY[type];
        return ids === undefined || ids.length !== 1 || ids[0] !== field;
      })
      .map(([type, field]) => `${type}: ${field} vs ${JSON.stringify(REGISTRY[type])}`);
    expect(wrong).toEqual([]);
  });

  it("every row is the committed snapshot's identifier where it holds the type", () => {
    const wrong = Object.entries(PRIMARY_IDENTIFIER_FALLBACK)
      .filter(([type, field]) => {
        const snapshot = PROPERTY_COVERAGE_BY_TYPE.get(type)?.primaryIdentifier;
        return snapshot !== undefined && (snapshot.size !== 1 || !snapshot.has(field));
      })
      .map(([type, field]) => `${type}: ${field}`);
    expect(wrong).toEqual([]);
  });
});
