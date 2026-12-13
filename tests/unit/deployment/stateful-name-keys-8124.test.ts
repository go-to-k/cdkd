/**
 * go-to-k/cdkd#8124: a named stateful resource whose single, create-only
 * primary identifier is its name used to have NO name key, so the holder proof
 * (`replacementOldHoldsSentName` / `reverseReplacementNewHoldsName`) refused
 * every collision on it and even `--replace` could not replace it. Each such
 * type is now either a MEASURED row (`MEASURED_STATEFUL_NAME_KEYS`) or listed
 * below as left out, with the reason. A row licenses a delete, so it must cite
 * a measurement and match the schema's identifier.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  replacementOldHoldsSentName,
  reverseReplacementCaseInsensitiveTypes,
  reverseReplacementNameKeyKind,
  reverseReplacementNewHoldsName,
} from '../../../src/deployment/replacement-name-holder.js';
import {
  MEASURED_STATEFUL_NAME_KEYS,
  REVERSE_REPLACEMENT_NAME_KEYS,
} from '../../../src/deployment/replacement-name-holder/name-keys.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';

const providerClasses = await loadProviderClasses();

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), 'tests', 'fixtures', name), 'utf8')) as Record<
    string,
    unknown
  >;
const PRIMARY = fixture('cfn-primary-identifiers.json').primaryIdentifiers as Record<
  string,
  string[]
>;
const CREATE_ONLY = fixture('cfn-registry-create-only-paths.json').types as Record<
  string,
  string[][]
>;

/** The type's sole primary identifier when it is also a top-level create-only property. */
function soleCreateOnlyIdentifier(type: string): string | undefined {
  const ids = PRIMARY[type];
  if (ids?.length !== 1) return undefined;
  const id = ids[0]!;
  return (CREATE_ONLY[type] ?? []).some((p) => p.length === 1 && p[0] === id) ? id : undefined;
}

/**
 * Stateful types of the population that stay WITHOUT a name key, each with
 * the reason a row could not be measured. Moving a type out of here needs a
 * `MEASURED_STATEFUL_NAME_KEYS` row and its measurement.
 */
const LEFT_OUT: Readonly<Record<string, string>> = {
  'AWS::ECR::PublicPremiumRepository':
    'unmeasurable 2026-12-12: InvalidRequest "Registry ... is not enabled for premium operations"',
  'AWS::IoTAnalytics::Channel':
    'unmeasurable 2026-12-12: InternalFailure (the service endpoint no longer resolves)',
  'AWS::IoTAnalytics::Dataset': 'unmeasurable 2026-12-12: as AWS::IoTAnalytics::Channel',
  'AWS::IoTAnalytics::Datastore': 'unmeasurable 2026-12-12: as AWS::IoTAnalytics::Channel',
  'AWS::Omics::AnnotationStore':
    'unmeasurable 2026-12-14: AccessDenied "Unable to determine service/operation name to be authorized" (the store APIs refuse the account)',
  'AWS::Omics::VariantStore': 'unmeasurable 2026-12-14: as AWS::Omics::AnnotationStore',
  'AWS::Timestream::Database':
    'unmeasurable 2026-12-12: "Only existing Timestream for LiveAnalytics customers can access the service."',
};

describe('every stateful type named by its sole create-only identifier is decided (#8124)', () => {
  const population = [...STATEFUL_TYPES]
    .filter((type) => soleCreateOnlyIdentifier(type) !== undefined)
    .sort();

  it('the population is enumerated from the schema fixtures, not a hand list', () => {
    // A LITERAL floor, counted 2026-12-12: an enumeration that silently
    // matched nothing would otherwise pass.
    expect(population.length).toBeGreaterThanOrEqual(40);
  });

  it('each is keyed, or left out with its reason', () => {
    const undecided = population.filter(
      (type) => reverseReplacementNameKeyKind(type) === 'unknown' && !Object.hasOwn(LEFT_OUT, type)
    );
    expect(undecided).toEqual([]);
    for (const type of Object.keys(LEFT_OUT)) {
      expect(population, type).toContain(type);
      expect(reverseReplacementNameKeyKind(type), type).toBe('unknown');
    }
  });
});

describe('every measured row matches its schema and cites its measurement', () => {
  const rows = Object.entries(MEASURED_STATEFUL_NAME_KEYS);
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);

  it.each(rows)('%s', (type, row) => {
    // The key is the schema's sole, create-only primary identifier: the Cloud
    // Control identifier the measurement read back as the name.
    expect(soleCreateOnlyIdentifier(type)).toBe(row.property);
    expect(STATEFUL_TYPES.has(type)).toBe(true);
    expect(REVERSE_REPLACEMENT_NAME_KEYS[type]).toEqual(
      row.scope === undefined
        ? { name: [[row.property]] }
        : { name: [[row.property]], scope: [[row.scope]] }
    );
    // A measurement made under one parent only keys the name under that parent:
    // the evidence names the scope, and the row carries exactly it.
    const within = /measured within one (\w+) only/.exec(row.evidence)?.[1];
    expect(row.scope).toBe(within);
    // A scope is a create-only property of the type, or it places nothing.
    if (row.scope !== undefined) {
      expect(CREATE_ONLY[type]).toContainEqual([row.scope]);
    }
    // Date, region, then the Cloud Control code the classifier credits.
    expect(row.evidence).toMatch(/^\d{4}-\d{2}-\d{2} [a-z]{2}-[a-z]+-\d: AlreadyExists "/);
    expect(row.evidence).toMatch(/case-sensitive|refuses upper case|uppercase letter|lowercase ASCII|case-insensitive/);
    // Measured on the Cloud Control route: an SDK provider would send its own
    // name and map its own collision, which no measurement here covered.
    expect(registry.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provisionedBy).not.toBe(
      'sdk'
    );
    // A case-sensitive measurement keeps the type off the folding list.
    // ...and only a measured case-insensitive one is on it.
    expect(reverseReplacementCaseInsensitiveTypes().includes(type)).toBe(
      /\(case-insensitive\)/.test(row.evidence)
    );
  });

  it('is never empty, and the snapshot measured in one namespace stays scoped by it', () => {
    expect(rows.length).toBeGreaterThanOrEqual(24);
    expect(MEASURED_STATEFUL_NAME_KEYS['AWS::RedshiftServerless::Snapshot']?.scope).toBe(
      'NamespaceName'
    );
  });
});

describe('the holder proof decides a measured type on both directions', () => {
  const CC = 'cc-api' as const;

  it.each(Object.entries(MEASURED_STATEFUL_NAME_KEYS))('%s', (type, { property, scope }) => {
    const name = 'l8124-name';
    const placed = scope === undefined ? {} : { [scope]: 'parent-a' };
    const deploy = (have: string, physicalId = have) =>
      replacementOldHoldsSentName({
        createType: type,
        holderType: type,
        requested: { [property]: name, ...placed },
        recorded: { [property]: have, ...placed },
        observed: { [property]: have, ...placed },
        physicalId,
        createdVia: CC,
        holderVia: CC,
      });
    const rollback = (have: string, physicalId = have) =>
      reverseReplacementNewHoldsName({
        oldResourceType: type,
        newResourceType: type,
        requested: { [property]: name, ...placed },
        recorded: { [property]: have, ...placed },
        observed: { [property]: have, ...placed },
        physicalId,
        createdVia: CC,
        holderVia: CC,
      });
    // The issue's case: the holder holds the declared name, so --replace may delete it.
    expect(deploy(name)).toEqual({ holds: true });
    expect(rollback(name)).toEqual({ holds: true });
    // Another name is KNOWN to be elsewhere: the collision is someone else's.
    for (const verdict of [deploy('l8124-other'), rollback('l8124-other')]) {
      expect(verdict.holds).toBe(false);
      if (!verdict.holds) expect(verdict.known).toBe(true);
    }
    // A case-only difference proves the holder only where AWS folds case.
    const folds = reverseReplacementCaseInsensitiveTypes().includes(type);
    expect(deploy('L8124-NAME').holds).toBe(folds);
    expect(rollback('L8124-NAME').holds).toBe(folds);
    // With no recorded or observed name, only the identifier proves it.
    const bare = replacementOldHoldsSentName({
      createType: type,
      holderType: type,
      requested: { [property]: name, ...placed },
      recorded: {},
      observed: undefined,
      physicalId: 'l8124-other',
      createdVia: CC,
      holderVia: CC,
    });
    expect(bare.holds).toBe(false);
    // An unscoped row was measured region-wide (#8246): renaming another
    // name-shaped create-only property (a snapshot's source, say) still leaves
    // the name with this holder, on both directions.
    if (scope === undefined) {
      const others = (CREATE_ONLY[type] ?? [])
        .filter((p) => p.length === 1 && p[0] !== property && /(Name|Identifier)$/.test(p[0]!))
        .map((p) => p[0]!);
      for (const other of others) {
        const args = {
          requested: { [property]: name, [other]: 'parent-b' },
          recorded: { [property]: name, [other]: 'parent-a' },
          observed: { [property]: name, [other]: 'parent-a' },
          physicalId: name,
          createdVia: CC,
          holderVia: CC,
        };
        expect(
          replacementOldHoldsSentName({ createType: type, holderType: type, ...args }),
          other
        ).toEqual({ holds: true });
        expect(
          reverseReplacementNewHoldsName({
            oldResourceType: type,
            newResourceType: type,
            ...args,
          }),
          other
        ).toEqual({ holds: true });
      }
    }
    // A scoped name under another parent is never this holder's.
    if (scope !== undefined) {
      const moved = replacementOldHoldsSentName({
        createType: type,
        holderType: type,
        requested: { [property]: name, [scope]: 'parent-b' },
        recorded: { [property]: name, [scope]: 'parent-a' },
        observed: undefined,
        physicalId: name,
        createdVia: CC,
        holderVia: CC,
      });
      expect(moved.holds).toBe(false);
    }
  });
});
