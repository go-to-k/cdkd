import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROPERTY_COVERAGE_BY_TYPE,
  withoutAcceptedSdkUnwiredProperties,
  withoutSdkUnwiredProperties,
} from '../../../src/provisioning/property-coverage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const SCHEMA_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'cfn-schemas');

describe('SDK-unwired keys are disjoint from what other layers read (#2750)', () => {
  /**
   * Enumerated by hand on purpose: a grep-derived list would silently shrink when a read is
   * renamed.
   */
  const GUARD_KEYS: ReadonlyArray<readonly [string, string]> = [
    ['AWS::Logs::LogGroup', 'RetentionInDays'],
    ['AWS::S3::Bucket', 'Tags'],
    ['AWS::S3Express::DirectoryBucket', 'Tags'],
    ['AWS::ECR::Repository', 'Tags'],
    ['AWS::ECR::Repository', 'EmptyOnDelete'],
  ];

  it('PREMISE: every guard key names a type cdkd has coverage for', () => {
    for (const [type] of GUARD_KEYS) {
      expect(PROPERTY_COVERAGE_BY_TYPE.get(type), `${type} lost its coverage record`).toBeDefined();
    }
  });

  it('no data-loss guard reads a key the record narrowing removes', () => {
    const violations: string[] = [];
    for (const [type, property] of GUARD_KEYS) {
      const coverage = PROPERTY_COVERAGE_BY_TYPE.get(type);
      if (coverage?.sdkUnwired.has(property)) {
        violations.push(`${type}.${property}`);
      }
    }
    expect(
      violations,
      'A data-loss guard reads a property cdkd now strips from the SDK-routed ' +
        'state record (#2750), so the guard would see nothing and could fail ' +
        'OPEN — a destroy-and-recreate with no --force-stateful-recreation ' +
        'prompt. Either wire the property in its provider (moving it out of ' +
        'sdkUnwired) or make the guard read `observedProperties` instead.'
    ).toEqual([]);
  });

  it('the record narrowing never removes a create-only property', () => {
    const violations: string[] = [];
    let typesRead = 0;
    let dropsChecked = 0;
    let typesWithCreateOnlyDrops = 0;
    let createOnlyDropsSeen = 0;

    for (const file of readdirSync(SCHEMA_DIR)) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue;
      const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8')) as {
        resourceType?: string;
        createOnlyProperties?: string[];
      };
      const type = schema.resourceType;
      if (!type) continue;
      const coverage = PROPERTY_COVERAGE_BY_TYPE.get(type);
      if (!coverage) continue;
      typesRead++;

      // Schema fixtures list bare top-level names, not `/properties/` pointers; parsing them as
      // pointers makes this case compare nothing.
      const createOnly = new Set(schema.createOnlyProperties ?? []);
      const perTypeCreateOnlyDrops: string[] = [];

      // Not redundant: an over-emitted `createOnlyDrops` entry keeps a key that should be removed,
      // and the generator drift check cannot see it.
      for (const emitted of coverage.createOnlyDrops) {
        if (!createOnly.has(emitted)) {
          violations.push(`${type}.${emitted} (createOnlyDrops entry is not create-only in the schema)`);
        }
        if (!coverage.sdkUnwired.has(emitted)) {
          violations.push(`${type}.${emitted} (createOnlyDrops entry is not SDK-unwired)`);
        }
      }

      for (const property of coverage.sdkUnwired.keys()) {
        dropsChecked++;
        if (!createOnly.has(property)) continue;
        perTypeCreateOnlyDrops.push(property);
        createOnlyDropsSeen++;
        if (!coverage.createOnlyDrops.has(property)) {
          violations.push(`${type}.${property} (absent from createOnlyDrops)`);
          continue;
        }
        const narrowed = withoutSdkUnwiredProperties(type, { [property]: 'x' });
        if (!(property in narrowed)) {
          violations.push(`${type}.${property} (removed by withoutSdkUnwiredProperties)`);
        }
        const desiredNarrowed = withoutAcceptedSdkUnwiredProperties(
          type,
          { [property]: 'x' },
          new Set([`${type}:${property}`])
        );
        if (!(property in desiredNarrowed)) {
          violations.push(`${type}.${property} (removed by withoutAcceptedSdkUnwiredProperties)`);
        }
      }
      if (perTypeCreateOnlyDrops.length > 0) typesWithCreateOnlyDrops++;
    }

    // Keep literal floors, including on properties compared: a count derived from the same walk
    // cannot catch an inert check.
    expect(typesRead, 'read too few schema fixtures — is the walk still finding them?').toBeGreaterThan(100);
    expect(dropsChecked, 'checked too few SDK-unwired properties — is the coverage map still populated?').toBeGreaterThan(50);
    expect(
      typesWithCreateOnlyDrops,
      'no type has a create-only SDK-unwired property — the comparand collapsed, so this ' +
        'case is asserting nothing. Check how `createOnlyProperties` is spelled ' +
        'in tests/fixtures/cfn-schemas/*.json before believing it.'
    ).toBeGreaterThan(10);
    expect(createOnlyDropsSeen, 'too few create-only drops compared').toBeGreaterThan(20);

    expect(
      violations,
      'The #2750 create-only exclusion and the schema it is derived from ' +
        'disagree. Either an emitted `createOnlyDrops` member is not ' +
        'create-only (or not SDK-unwired) in the schema, which makes the ' +
        'narrowing KEEP a key it should remove and reverts #2750 for that ' +
        'pair; or the narrowing REMOVED a create-only one, which is the ' +
        'destructive direction — such a key then reads as an ADDITION on the ' +
        'next deploy, which the create-only fallback classifies as a ' +
        'REPLACEMENT, so an upgrade deploy over an unchanged template would ' +
        'destroy and re-create the resource and cascade to its dependents. ' +
        'The exclusion lives in `removableSdkUnwired`; the comparison side ' +
        'decides per deploy in `withoutUnwrittenSdkUnwiredProperties` ' +
        '(go-to-k/cdkd#2790).'
    ).toEqual([]);
  });
});
