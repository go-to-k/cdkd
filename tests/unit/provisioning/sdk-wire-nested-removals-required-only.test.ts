/**
 * go-to-k/cdkd#7683: `REQUIRED_MEMBERS_ONLY` in the nested-removal ledger is
 * DERIVED, never hand-trusted. A row takes it only when BOTH hold:
 *
 * - the committed schema fixture declares members under the struct
 *   (`nestedPropertyPaths`), and every one of them is required by the list
 *   the gate checks: the fixture's `nestedRequired`, or for a measured path
 *   its capture cannot see, `UNCAPTURED_NESTED_REQUIRED` (pinned to the
 *   schema definition's `required` list);
 * - CloudFormation was MEASURED to enforce the type's nested `required`
 *   list at that struct's path (`CFN_ENFORCED_TYPES` / `CFN_ENFORCED_PATHS`,
 *   src/provisioning/nested-required.ts). A
 *   schema's `required` alone is a declaration CloudFormation often ignores.
 *
 * Then no member removal leaves a template CloudFormation accepts, so the
 * one-member A/B of the ledger header has nothing to measure.
 *
 * Both directions hold: every `REQUIRED_MEMBERS_ONLY` row passes the rule,
 * and no `UNMEASURED_NESTED` row does (so such a struct lands on the right
 * marker). A `'#<issue>'` row is not checked: it stands on its measurement.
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
  /** Top level -> every dotted member path beneath it, list indices dropped. */
  nestedPropertyPaths?: Record<string, string[]>;
  /** Dotted struct path, list indices dropped -> its required members. */
  nestedRequired?: Record<string, string[]>;
  /** Path, a collection's entries spelled `[]` -> the `type` names it admits. */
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
 * Whether CloudFormation enforces the type's nested `required` lists and the
 * fixture declares the ledger key's struct with at least one member, every
 * member required. A struct the fixture does not declare
 * (no fixture, an unknown top level, a map key, a free-form object) is not.
 * Nor is a MAP of structs (`Record<string, ParameterConstraints>`): the
 * extractor files its entries' members under the map's own path, but the
 * ledger key names the map (no trailing `*`), whose key removal is measurable.
 */
function isRequiredOnlyStruct(resourceType: string, key: string): boolean {
  const schema = schemaOf(resourceType);
  if (!schema) return false;
  // No typed paths (a legacy fixture): a map cannot be told from a struct, so fail closed.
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
  // The list the gate checks: the fixture's `nestedRequired`, plus the
  // measured paths its capture cannot see (UNCAPTURED_NESTED_REQUIRED).
  const required = new Set(enforced);
  return members.every((m) => required.has(m));
}

const rows = Object.entries(NESTED_REMOVALS).flatMap(([type, structs]) =>
  Object.entries(structs).map(([key, evidence]) => ({ type, key, evidence }))
);

describe('nested-removal ledger: REQUIRED_MEMBERS_ONLY is derived from the schema fixtures', () => {
  it('parses the whole ledger, and the derivation separates both kinds of struct', () => {
    // A literal, not read from the ledger: a parse that drops rows fails here.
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
