import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  CFN_REJECTED_GETATT_ATTRIBUTES,
  PHYSICAL_ID_ATTRIBUTES,
} from '../../../src/deployment/intrinsic-resolver/getatt-refusals.js';

/**
 * go-to-k/cdkd#8241: the identifier members `guardedPhysicalIdFallback` serves
 * as the physical id (the #6280 identifier rule), held to the whole SDK-backed
 * population rather than to the types someone measured.
 *
 * `scripts/gen-sdk-attr-coverage.ts` derives the list from every SDK-backed
 * type's committed schema (`primaryIdentifier` ∩ top-level `readOnlyProperties`)
 * minus what a provider records, a resolver arm builds, the measured
 * `PHYSICAL_ID_ATTRIBUTES` / `CFN_REJECTED_GETATT_ATTRIBUTES`, and the types of
 * `IDENTIFIER_NOT_PHYSICAL_ID_TYPES`. CI regenerates it (`gen:all-matrices`),
 * so a schema refresh or a provider change that adds an entry lands here, and
 * `audit:sdk-attr-coverage:check` (which the schema refresh runs) fails on the
 * same entries (`findServedIdentifierGaps`).
 *
 * A MULTI-member identifier never passes: cdkd's physical id cannot be one
 * member alone (`AWS::EC2::Route` served `<routeTableId>|<destination>` as its
 * `CidrBlock`). A single-member one is a line of {@link BASELINE_FILE} until
 * measured; that file only shrinks.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/getatt-served-identifier-unmeasured-baseline.txt';
const BASELINE_CEILING = 2;

interface Served {
  readonly resourceType: string;
  readonly attribute: string;
  readonly primaryIdentifier: readonly string[];
}

const REPORT = JSON.parse(
  readFileSync(resolve(REPO, 'docs/_generated/sdk-attr-coverage.json'), 'utf8')
) as {
  readonly servedIdentifierAttributes: readonly Served[];
  readonly summary: { readonly classifiedCount: number };
};
const served = REPORT.servedIdentifierAttributes;

const key = (s: Served): string => `${s.resourceType}.${s.attribute}`;

const baseline = readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'));

describe('GetAtt identifier attributes served as the physical id (#8241)', () => {
  it('the generated list is present over a non-trivial input population', () => {
    // A floor on the INPUT, so a generator change that classifies nothing
    // cannot pass as "no entry lacks a verdict", while the last measured
    // entry can still leave the list.
    expect(Array.isArray(served)).toBe(true);
    expect(REPORT.summary.classifiedCount).toBeGreaterThanOrEqual(100);
  });

  it('never serves the physical id for one member of a multi-member identifier', () => {
    const composite = served.filter((s) => s.primaryIdentifier.length > 1).map(key);
    expect(
      composite,
      "the physical id of a type with a multi-member primaryIdentifier is not one member's value: " +
        'record the attribute in the provider, add a resolver arm, list a measured match in ' +
        'PHYSICAL_ID_ATTRIBUTES, or add the type to IDENTIFIER_NOT_PHYSICAL_ID_TYPES ' +
        '(src/deployment/intrinsic-resolver/getatt-refusals.ts)'
    ).toEqual([]);
  });

  it('no served entry is also a measured verdict', () => {
    for (const s of served) {
      expect(PHYSICAL_ID_ATTRIBUTES.has(key(s)), key(s)).toBe(false);
      expect(CFN_REJECTED_GETATT_ATTRIBUTES.has(key(s)), key(s)).toBe(false);
    }
  });

  it('every served entry is a baseline line', () => {
    const lines = new Set(baseline);
    expect(
      served.map(key).filter((k) => !lines.has(k)),
      `a newly served identifier attribute: measure it against CloudFormation and record the verdict in ` +
        `getatt-refusals.ts (never add it to ${BASELINE_FILE})`
    ).toEqual([]);
  });

  it(`${BASELINE_FILE} only shrinks`, () => {
    const current = new Set(served.map(key));
    expect(
      baseline.filter((line) => !current.has(line)),
      `remove the classified lines from ${BASELINE_FILE}`
    ).toEqual([]);
    expect(new Set(baseline).size, `${BASELINE_FILE} lists an entry twice`).toBe(baseline.length);
    expect(baseline.length, 'lower BASELINE_CEILING with the baseline').toBe(BASELINE_CEILING);
  });
});
