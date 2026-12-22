/**
 * A schema `required` alone is often ignored by CloudFormation, so measured enforcement is needed
 * too.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import {
  NESTED_REMOVALS,
  REQUIRED_MEMBERS_ONLY,
  UNMEASURED_NESTED,
} from './sdk-wire-nested-removals.js';
import { enforcedNestedRequired } from '../../../src/provisioning/nested-required.js';

interface NestedSchema {
  properties?: string[];
  nestedPropertyPaths?: Record<string, string[]>;
  nestedRequired?: Record<string, string[]>;
  propertyTypes?: Record<string, string>;
}

const schemas = new Map<string, NestedSchema | undefined>();

function schemaOf(resourceType: string): NestedSchema | undefined {
  if (!schemas.has(resourceType)) {
    const file = new URL(
      `../../fixtures/cfn-schemas/${resourceType.replaceAll('::', '-')}.json`,
      import.meta.url
    );
    schemas.set(
      resourceType,
      existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as NestedSchema) : undefined
    );
  }
  return schemas.get(resourceType);
}

/**
 * Maps of structs are excluded: members are filed under the map's path, but removing a map key is
 * measurable.
 */
function isRequiredOnlyStruct(resourceType: string, key: string): boolean {
  const schema = schemaOf(resourceType);
  if (!schema) return false;
  // Without typed paths (legacy fixture) a map cannot be told from a struct, so fail closed.
  if (Object.keys(schema.propertyTypes ?? {}).length === 0) return false;
  const typed = key.replaceAll('.*', '[]');
  if (!key.endsWith('*') && schema.propertyTypes?.[`${typed}[]`] !== undefined) return false;
  const segs = key.split('.').filter((s) => s !== '*');
  const enforced = enforcedNestedRequired(resourceType)?.get(segs.join('.'));
  if (enforced === undefined) return false;
  const [top, ...rest] = segs;
  if (!top || !(schema.properties ?? []).includes(top)) return false;
  const all = schema.nestedPropertyPaths?.[top] ?? [];
  const rel = rest.join('.');
  const prefix = rel ? `${rel}.` : '';
  const members = all
    .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('.'))
    .map((p) => p.slice(prefix.length));
  if (members.length === 0) return false;
  const required = new Set(enforced);
  return members.every((m) => required.has(m));
}

const rows = Object.entries(NESTED_REMOVALS).flatMap(([type, structs]) =>
  Object.entries(structs).map(([key, evidence]) => ({ type, key, evidence }))
);

describe('nested-removal ledger: REQUIRED_MEMBERS_ONLY is derived from the schema fixtures', () => {
  it('parses the whole ledger, and the derivation separates both kinds of struct', () => {
    // A literal, not read from the ledger, so a parse that drops rows fails.
    expect(rows.length).toBeGreaterThanOrEqual(1000);
    const derived = rows.map((r) => isRequiredOnlyStruct(r.type, r.key));
    expect(derived.filter(Boolean).length).toBeGreaterThan(0);
    expect(derived.filter((d) => !d).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.evidence === REQUIRED_MEMBERS_ONLY).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.evidence === UNMEASURED_NESTED).length).toBeGreaterThan(0);
  });

  it('marks REQUIRED_MEMBERS_ONLY only on an enforced type whose struct has only required members', () => {
    const wrong = rows
      .filter((r) => r.evidence === REQUIRED_MEMBERS_ONLY && !isRequiredOnlyStruct(r.type, r.key))
      .map((r) => `${r.type} ${r.key}`);
    expect(
      wrong,
      'these structs have an optional member (or no declared members, or are a map) in their ' +
        'schema fixture, or CloudFormation is not measured to enforce their path (CFN_ENFORCED_TYPES / CFN_ENFORCED_PATHS): ' +
        "measure a member's removal and cite `'#<issue>'` (the ledger header's A/B), never " +
        REQUIRED_MEMBERS_ONLY
    ).toEqual([]);
  });

  it('leaves no required-only struct under UNMEASURED_NESTED', () => {
    const missed = rows
      .filter((r) => r.evidence === UNMEASURED_NESTED && isRequiredOnlyStruct(r.type, r.key))
      .map((r) => `${r.type} ${r.key}`);
    expect(
      missed,
      'the schema fixture declares every member of these structs required and CloudFormation ' +
        'enforces their type, so no one-member removal is measurable: mark them ' +
        `${REQUIRED_MEMBERS_ONLY} and move both exact counts`
    ).toEqual([]);
  });
});
