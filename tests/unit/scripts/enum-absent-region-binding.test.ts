import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BucketLocationConstraint } from '@aws-sdk/client-s3';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { ENUM_ABSENT_REGION } from '../_enum-absent-region.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const UNIT_ROOT = join(HERE, '..');

const SIBLING_CAST_SITES = [
  {
    file: 'cli/bootstrap.test.ts',
    specifier: '../_enum-absent-region.js',
    useSite: "'--region', ENUM_ABSENT_REGION",
  },
  {
    file: 'cli/state-migrate.test.ts',
    specifier: '../_enum-absent-region.js',
    useSite: 'const region = ENUM_ABSENT_REGION;',
  },
  {
    file: 'assets/asset-storage.test.ts',
    specifier: '../_enum-absent-region.js',
    useSite: '{ region: ENUM_ABSENT_REGION }',
  },
] as const;

/** This row must pass the mis-cased region spelling, or the case fold goes untested. */
const MISCASED_CAST_SITE = {
  file: 'provisioning/s3-bucket-provider-location-constraint-case.test.ts',
  specifier: '../_enum-absent-region.js',
  useSite: 'clientRegion.value = ENUM_ABSENT_REGION_MISCASED;',
} as const;

const read = (relative: string): string => readFileSync(join(UNIT_ROOT, relative), 'utf8');

const allRegions = (): Set<string> => new Set(RegionInfo.regions.map((r) => r.name));

const enumMembers = (): Set<string> => new Set<string>(Object.values(BucketLocationConstraint));

const ALL_CAST_SITES = [...SIBLING_CAST_SITES, MISCASED_CAST_SITE] as const;

describe('the enum-absent region constant is BOUND to every row that depends on it', () => {
  it('guard-the-guard: the constant is a real region, not us-east-1, and the enum still omits it', () => {
    const members = enumMembers();
    expect(members.has('eu-west-1'), 'the enum must be populated').toBe(true);
    expect(allRegions().has(ENUM_ABSENT_REGION), 'must be a real region').toBe(true);
    expect(ENUM_ABSENT_REGION).not.toBe('us-east-1');
    expect(members.has(ENUM_ABSENT_REGION)).toBe(false);
  });

  it('covers all three non-provider cast sites -- the list cannot shrink silently', () => {
    expect(SIBLING_CAST_SITES.map((s) => s.file)).toEqual([
      'cli/bootstrap.test.ts',
      'cli/state-migrate.test.ts',
      'assets/asset-storage.test.ts',
    ]);
  });

  it.each(ALL_CAST_SITES)('$file imports the constant it fences with', ({ file, specifier }) => {
    const source = read(file);
    expect(
      source.includes(`from '${specifier}'`),
      `${file} no longer imports from ${specifier}`
    ).toBe(true);
    expect(
      source.includes('ENUM_ABSENT_REGION'),
      `${file} imports from ${specifier} but names no ENUM_ABSENT_REGION binding`
    ).toBe(true);
  });

  it.each(ALL_CAST_SITES)('$file still PASSES the constant at its fenced row', ({
    file,
    useSite,
  }) => {
    // An unused import passes tsc and lint, so pin the use site too.
    expect(
      read(file).includes(useSite),
      `${file} no longer contains \`${useSite}\` -- if the row was reformatted, update this pin; if it stopped passing the shared constant, that fence is INERT`
    ).toBe(true);
  });
});
