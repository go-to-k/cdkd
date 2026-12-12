/**
 * go-to-k/cdkd#7372: `scripts/gen-held-key-creates.ts --check` fails when a
 * registered SDK type is unclassified, a row names no type, a create landing
 * on a held object has no guard, or a guard no longer holds. Each verdict is
 * driven from a fixture, and the real tree is read with floors, so "parsed
 * nothing" cannot pass as clean.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  NAME_ADOPTING_FILE,
  OUT_JSON,
  PARENT_SLOT_FILE,
  PRIMARY_IDENTIFIERS_FILE,
  CREATE_VERBS_FILE,
  OUT_MD,
  REGISTER_FILE,
  analyze,
  buildReport,
  nameAdoptingTypes,
  isOwnNamespace,
  parentSlotPopulation,
  parentSlotTypes,
  registeredTypes,
  renderMarkdown,
  serializeReport,
  type SourceHost,
} from '../../../scripts/gen-held-key-creates.ts';
import {
  CLOUD_CONTROL_SLOTS,
  SERVICE_NAMESPACES,
  FOREIGN_HOLDER,
  HELD_KEY_CREATES,
  type ForeignHolderRow,
  type HeldKeyRow,
} from '../../../scripts/held-key-creates.ts';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const disk: SourceHost = (p) => readFileSync(resolve(repoRoot, p), 'utf8');

const REGISTER = `
  registry.register('AWS::A::Minted', a);
  registry.register(
    'AWS::B::Upsert',
    b
  );
  registry.register('AWS::C::Named', c);
`;
const ADOPTING = `const NAME_ADOPTING_SDK_CREATE_TYPES: ReadonlySet<string> = new Set([\n  'AWS::C::Named',\n]);`;
const HOLDER_FILE = 'src/provisioning/providers/b.ts';
const HOLDING = `import { membersHeldBySurvivors } from '../surviving-holders.js';\nconst held = membersHeldBySurvivors(t, l, f);`;

/** The real primary identifiers minus the real SDK types, which the fixture registry does not name. */
const REAL_CC_IDS = (() => {
  const sdk = new Set(registeredTypes(disk(REGISTER_FILE)));
  const ids = (JSON.parse(disk(PRIMARY_IDENTIFIERS_FILE)) as { primaryIdentifiers: Record<string, unknown> })
    .primaryIdentifiers;
  return JSON.stringify({ primaryIdentifiers: Object.fromEntries(Object.entries(ids).filter(([t]) => !sdk.has(t))) });
})();

function host(over: Record<string, string> = {}): SourceHost {
  const files: Record<string, string> = {
    [REGISTER_FILE]: REGISTER,
    [NAME_ADOPTING_FILE]: ADOPTING,
    [HOLDER_FILE]: HOLDING,
    // The real parent-slot population and table, which the fixture registry leaves whole.
    [PRIMARY_IDENTIFIERS_FILE]: REAL_CC_IDS,
    [CREATE_VERBS_FILE]: disk(CREATE_VERBS_FILE),
    [PARENT_SLOT_FILE]: disk(PARENT_SLOT_FILE),
    ...over,
  };
  return (p) => {
    const hit = files[p];
    if (hit === undefined) throw new Error(`no fixture for ${p}`);
    return hit;
  };
}

const ROWS: Record<string, HeldKeyRow> = {
  'AWS::A::Minted': { verdict: 'unique', create: 'minted' },
  'AWS::B::Upsert': { verdict: 'upserts-other-id', create: 'put', guard: { kind: 'holder-check', file: HOLDER_FILE } },
  'AWS::C::Named': { verdict: 'adopts-same-id', create: 'named', guard: { kind: 'name-refusal' } },
};

const GUARD_FILE = 'src/provisioning/providers/c.ts';
const FOREIGN: Record<string, ForeignHolderRow> = {
  'AWS::B::Upsert': { verdict: 'cfn-adopts', evidence: 'measured' },
  'AWS::C::Named': { verdict: 'cfn-refuses', evidence: 'measured' },
};
const CLEAN = { gaps: [], stale: [], unguarded: [], brokenGuards: [], outside: [], slots: [] };

describe('gen-held-key-creates (#7372)', () => {
  it('is clean on a fully classified, guarded fixture', () => {
    expect(analyze(host(), ROWS, FOREIGN)).toEqual(CLEAN);
  });

  it('fails on an adopting row with no FOREIGN_HOLDER entry, and on an entry for no adopting row (#7433)', () => {
    const { 'AWS::B::Upsert': _dropped, ...rest } = FOREIGN;
    expect(
      analyze(host(), ROWS, { ...rest, 'AWS::A::Minted': { verdict: 'cfn-adopts', evidence: 'x' } }).outside
    ).toEqual([
      'AWS::A::Minted: a FOREIGN_HOLDER entry for a unique row',
      'AWS::B::Upsert: no FOREIGN_HOLDER entry (what CloudFormation does on a holder outside the stack)',
    ]);
    expect(analyze(host(), ROWS, { ...FOREIGN, 'AWS::Z::Gone': { verdict: 'cfn-adopts', evidence: 'x' } }).outside).toEqual([
      'AWS::Z::Gone: a FOREIGN_HOLDER entry naming no row',
    ]);
  });

  it('fails on a cfn-refuses row with neither a name-refusal nor a create-side guard that holds (#7433)', () => {
    const refusing: Record<string, ForeignHolderRow> = {
      ...FOREIGN,
      'AWS::B::Upsert': { verdict: 'cfn-refuses', evidence: 'measured' },
    };
    expect(analyze(host(), ROWS, refusing).outside).toEqual([
      'AWS::B::Upsert: CloudFormation refuses a holder outside the stack, and cdkd names no create-side refusal',
    ]);
    const guarded = (marker: string, file = GUARD_FILE): Record<string, ForeignHolderRow> => ({
      ...FOREIGN,
      'AWS::B::Upsert': { verdict: 'cfn-refuses', evidence: 'measured', guard: { file, marker } },
    });
    const withGuard = host({ [GUARD_FILE]: '// go-to-k/cdkd#7433: refuse' });
    expect(analyze(withGuard, ROWS, guarded('go-to-k/cdkd#7433')).outside).toEqual([]);
    expect(analyze(withGuard, ROWS, guarded('go-to-k/cdkd#9999')).outside).toEqual([
      `AWS::B::Upsert: ${GUARD_FILE} no longer contains "go-to-k/cdkd#9999"`,
    ]);
    expect(analyze(withGuard, ROWS, guarded('x', 'gone.ts')).outside).toEqual(['AWS::B::Upsert: gone.ts does not exist']);
    // A name-refusal row needs no further guard.
    expect(analyze(host(), ROWS, FOREIGN).outside).toEqual([]);
  });

  it('reads a registration split over lines', () => {
    expect(registeredTypes(REGISTER)).toEqual(['AWS::A::Minted', 'AWS::B::Upsert', 'AWS::C::Named']);
  });

  it('fails on a registered type with no row, and on a row naming no type', () => {
    const { 'AWS::A::Minted': _dropped, ...rest } = ROWS;
    const f = analyze(host(), { ...rest, 'AWS::Z::Gone': { verdict: 'unique', create: 'x' } }, FOREIGN);
    expect(f.gaps).toEqual(['AWS::A::Minted']);
    expect(f.stale).toEqual(['AWS::Z::Gone']);
  });

  it('fails on an adopting or upserting row with no guard', () => {
    const f = analyze(host(), {
      ...ROWS,
      'AWS::B::Upsert': { verdict: 'upserts-other-id', create: 'put' },
      'AWS::C::Named': { verdict: 'adopts-same-id', create: 'named' },
    }, FOREIGN);
    expect(f.unguarded).toEqual(['AWS::B::Upsert (upserts-other-id)', 'AWS::C::Named (adopts-same-id)']);
  });

  it('fails on a holder-check file that calls no surviving-holders helper', () => {
    const f = analyze(host({ [HOLDER_FILE]: `// membersHeldBySurvivors is not called here` }), ROWS, FOREIGN);
    expect(f.brokenGuards).toEqual([
      `AWS::B::Upsert: ${HOLDER_FILE} calls no helper of src/provisioning/surviving-holders.ts`,
    ]);
  });

  it('fails on a holder-check file that imports a helper but never calls it, or does not exist', () => {
    const importOnly = `import { membersHeldBySurvivors } from '../surviving-holders.js';`;
    expect(analyze(host({ [HOLDER_FILE]: importOnly }), ROWS, FOREIGN).brokenGuards).toEqual([
      `AWS::B::Upsert: ${HOLDER_FILE} calls no helper of src/provisioning/surviving-holders.ts`,
    ]);
    const moved = { ...ROWS, 'AWS::B::Upsert': { ...ROWS['AWS::B::Upsert']!, guard: { kind: 'holder-check' as const, file: 'gone.ts' } } };
    expect(analyze(host(), moved, FOREIGN).brokenGuards).toEqual(['AWS::B::Upsert: gone.ts does not exist']);
  });

  it('fails on a name-refusal type missing from NAME_ADOPTING_SDK_CREATE_TYPES', () => {
    const f = analyze(host({ [NAME_ADOPTING_FILE]: `const NAME_ADOPTING_SDK_CREATE_TYPES = new Set([]);` }), ROWS, FOREIGN);
    expect(f.brokenGuards).toEqual([`AWS::C::Named: not in NAME_ADOPTING_SDK_CREATE_TYPES (${NAME_ADOPTING_FILE})`]);
  });

  it('fails on a recorded marker its file no longer contains', () => {
    const f = analyze(host(), {
      ...ROWS,
      'AWS::A::Minted': {
        verdict: 'adopts-same-id',
        create: 'x',
        guard: { kind: 'recorded', ref: '#1', file: HOLDER_FILE, marker: 'not there', why: 'w' },
      },
    }, FOREIGN);
    expect(f.brokenGuards).toEqual([`AWS::A::Minted: ${HOLDER_FILE} no longer contains "not there"`]);
  });

  it('refuses a deploy-name.ts without the name-adopting set rather than reading it as empty', () => {
    expect(() => nameAdoptingTypes('const OTHER = new Set([]);')).toThrow(/NAME_ADOPTING_SDK_CREATE_TYPES not found/);
  });
});

describe('the Cloud Control parent-slot population (#8076, #8105)', () => {
  const IDS = JSON.stringify({
    primaryIdentifiers: {
      'AWS::X::SlotAssociation': ['ValueId', 'ParentId'],
      'AWS::X::Widget': ['ParentId', 'WidgetId'],
      'AWS::X::RoleSetting': ['Id'],
      'AWS::X::Thing': ['ThingId'],
      'AWS::X::Uncaptured': ['Id'],
      'AWS::X::Logged': ['Id'],
      'AWS::X::Foreign': ['Id'],
      'AWS::X::Started': ['Id'],
      'AWS::Xy::Sibling': ['Id'],
      'AWS::B::Upsert': ['ParentId', 'MemberId'],
    },
  });
  const VERBS = JSON.stringify({
    createVerbs: {
      'AWS::X::SlotAssociation': ['x:Associate'],
      'AWS::X::Widget': ['x:Create'],
      'AWS::X::RoleSetting': ['iam:Pass', 'x:Set'],
      'AWS::X::Thing': ['x:Create', 'x:Put'],
      'AWS::X::Logged': ['iam:Create', 'logs:Create', 'x:Put'],
      'AWS::X::Foreign': ['y:Create'],
      'AWS::X::Started': ['x:Import', 'x:Start'],
      'AWS::Xy::Sibling': ['x:Create', 'xy:Put'],
      'AWS::B::Upsert': ['x:Put'],
    },
  });
  const SLOT_SRC = `export const PARENT_SLOT_TYPES: Readonly<Record<string, ParentSlotType>> = {\n  'AWS::X::SlotAssociation': x,\n};`;
  const fixture = host({ [PRIMARY_IDENTIFIERS_FILE]: IDS, [CREATE_VERBS_FILE]: VERBS, [PARENT_SLOT_FILE]: SLOT_SRC });
  const SLOTS = {
    'AWS::X::SlotAssociation': ['overwrites-slot', 'measured'],
    'AWS::X::Widget': ['member', 'inferred'],
    'AWS::X::RoleSetting': ['same-id', 'inferred'],
    'AWS::X::Uncaptured': ['minted-id', 'inferred'],
    'AWS::X::Logged': ['same-id', 'inferred'],
    'AWS::X::Foreign': ['minted-id', 'inferred'],
    'AWS::X::Started': ['displaces', 'x (measured)'],
    'AWS::Xy::Sibling': ['same-id', 'inferred'],
  } as const;

  it('takes every composite type and every single-id type whose create sends no create-family verb, whatever its name', () => {
    // Widget: composite, though created by a Create call and named neither Association nor Attachment.
    // RoleSetting: one identifier, its create only Sets. Thing: makes a new object. Upsert: an SDK provider.
    // Uncaptured: a type the verb capture lacks is taken, so a stale capture cannot shrink the population.
    // Logged: a helper service's Create (`iam:CreateServiceLinkedRole`) makes nothing of the type's own.
    // Foreign: no action of its own service, so whether it creates is unknown: taken.
    // Started: Start / Import write something that exists (`StartConfigurationPolicyAssociation`).
    // Sibling: `x` is a sibling service of `Xy`, not its own, so `x:Create` makes nothing of it.
    expect(parentSlotPopulation(IDS, VERBS, ['AWS::B::Upsert'])).toEqual([
      'AWS::X::Foreign',
      'AWS::X::Logged',
      'AWS::X::RoleSetting',
      'AWS::X::SlotAssociation',
      'AWS::X::Started',
      'AWS::X::Uncaptured',
      'AWS::X::Widget',
      'AWS::Xy::Sibling',
    ]);
    expect(analyze(fixture, ROWS, FOREIGN, SLOTS).slots).toEqual([]);
  });

  it('fails on an unclassified type, and on a row naming no type of the population', () => {
    const { 'AWS::X::RoleSetting': _role, ...rest } = SLOTS;
    expect(analyze(fixture, ROWS, FOREIGN, rest).slots).toEqual([
      'AWS::X::RoleSetting: no CLOUD_CONTROL_SLOTS row (what its create does on a parent another record holds a value in)',
    ]);
    expect(analyze(fixture, ROWS, FOREIGN, { ...SLOTS, 'AWS::X::Thing': ['minted-id', 'x'] }).slots).toEqual([
      'AWS::X::Thing: a CLOUD_CONTROL_SLOTS row naming no type of the population',
    ]);
    expect(analyze(fixture, ROWS, FOREIGN, { ...SLOTS, 'AWS::X::Started': ['displaces', 'x (inferred)'] }).slots).toEqual([
      'AWS::X::Started: a displaces row rests on a measurement (that the old identifier reads as NotFound), and names none',
    ]);
  });

  it('fails on an overwrites-slot row PARENT_SLOT_TYPES does not check, and on an entry without one', () => {
    const unchecked = host({
      [PRIMARY_IDENTIFIERS_FILE]: IDS,
      [CREATE_VERBS_FILE]: VERBS,
      [PARENT_SLOT_FILE]: SLOT_SRC.replace('SlotAssociation', 'Widget'),
    });
    expect(analyze(unchecked, ROWS, FOREIGN, SLOTS).slots).toEqual([
      `AWS::X::SlotAssociation: overwrites a parent slot, and PARENT_SLOT_TYPES (${PARENT_SLOT_FILE}) has no entry checking it`,
      'AWS::X::Widget: in PARENT_SLOT_TYPES without an overwrites-slot row',
    ]);
  });

  it('reads an action as the type own service by a shared prefix or the namespace table', () => {
    expect(isOwnNamespace('AWS::WAFv2::LoggingConfiguration', 'wafv2')).toBe(true);
    expect(isOwnNamespace('AWS::ElasticLoadBalancingV2::Listener', 'elasticloadbalancing')).toBe(true);
    expect(isOwnNamespace('AWS::Cognito::IdentityPoolRoleAttachment', 'cognito-identity')).toBe(true);
    expect(isOwnNamespace('AWS::StepFunctions::Activity', 'states')).toBe(true);
    expect(isOwnNamespace('AWS::WAFv2::LoggingConfiguration', 'iam')).toBe(false);
    expect(isOwnNamespace('AWS::EC2::VPC', 'ecr')).toBe(false);
    expect(isOwnNamespace('AWS::S3::StorageLens', 's3tables')).toBe(false);
    expect(isOwnNamespace('AWS::SSM::Document', 'ssm-sap')).toBe(false);
    expect(isOwnNamespace('AWS::Cognito::UserPool', 'cognito-sync')).toBe(false);
  });

  it('every SERVICE_NAMESPACES entry names a namespace its types actually send', () => {
    const verbs = (JSON.parse(disk(CREATE_VERBS_FILE)) as { createVerbs: Record<string, string[]> }).createVerbs;
    for (const [service, namespaces] of Object.entries(SERVICE_NAMESPACES)) {
      const sent = new Set(
        Object.entries(verbs)
          .filter(([type]) => type.split('::')[1] === service)
          .flatMap(([, v]) => v.map((e) => e.slice(0, e.indexOf(':'))))
      );
      for (const ns of namespaces) expect(sent, `${service} -> ${ns}`).toContain(ns);
    }
  });

  it('refuses an unreadable population or slot table rather than reading either as empty', () => {
    expect(() => parentSlotPopulation('{}', VERBS, [])).toThrow(/lists no primaryIdentifiers/);
    expect(() => parentSlotPopulation(IDS, '{}', [])).toThrow(/lists no createVerbs/);
    expect(() => parentSlotTypes('const OTHER = {};')).toThrow(/PARENT_SLOT_TYPES not found/);
  });

  it('classifies the real population, with floors', () => {
    const population = parentSlotPopulation(
      disk(PRIMARY_IDENTIFIERS_FILE),
      disk(CREATE_VERBS_FILE),
      registeredTypes(disk(REGISTER_FILE))
    );
    expect(Object.keys(CLOUD_CONTROL_SLOTS).sort()).toEqual(population);
    // Literals, so a population that parsed to nothing, or lost either rule, cannot pass.
    expect(population.length).toBeGreaterThanOrEqual(520);
    expect(population).toContain('AWS::Cognito::IdentityPoolRoleAttachment');
    expect(population).toContain('AWS::SecurityHub::PolicyAssociation');
    expect(population).toContain('AWS::S3::StorageLens');
    expect(population).toContain('AWS::QuickSight::Dashboard');
    // Every candidate #8105 raised was measured; these two stay the only slot types.
    expect([...parentSlotTypes(disk(PARENT_SLOT_FILE))].sort()).toEqual([
      'AWS::EC2::VPCDHCPOptionsAssociation',
      'AWS::WAFv2::WebACLAssociation',
    ]);
  });
});

describe('the real tree (#7372)', () => {
  it('classifies every registered SDK type, the runtime registry agreeing with the static read', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, await loadProviderClasses());
    const runtime = registry.getRegisteredTypes().slice().sort();
    expect(registeredTypes(disk(REGISTER_FILE))).toEqual(runtime);
    expect(Object.keys(HELD_KEY_CREATES).sort()).toEqual(runtime);
    // A literal, so a dropped registration cannot pass as a smaller table.
    expect(runtime.length).toBeGreaterThanOrEqual(151);
  });

  it('is clean, with a floor per verdict and per guard kind', () => {
    expect(analyze(disk)).toEqual(CLEAN);
    const outside = Object.values(FOREIGN_HOLDER);
    const outsideCount = (v: ForeignHolderRow['verdict']): number =>
      outside.filter((r) => r.verdict === v).length;
    expect(outsideCount('cfn-adopts')).toBeGreaterThanOrEqual(9);
    expect(outsideCount('cfn-refuses')).toBeGreaterThanOrEqual(13);
    expect(outside.filter((r) => r.guard !== undefined).length).toBeGreaterThanOrEqual(4);
    const rows = Object.values(HELD_KEY_CREATES);
    const count = (pred: (r: HeldKeyRow) => boolean): number => rows.filter(pred).length;
    expect(count((r) => r.verdict === 'refuses')).toBeGreaterThanOrEqual(80);
    expect(count((r) => r.verdict === 'unique')).toBeGreaterThanOrEqual(30);
    expect(count((r) => r.verdict === 'adopts-same-id')).toBeGreaterThanOrEqual(20);
    expect(count((r) => r.verdict === 'upserts-other-id')).toBeGreaterThanOrEqual(6);
    expect(count((r) => r.guard?.kind === 'holder-check')).toBeGreaterThanOrEqual(12);
    expect(count((r) => r.guard?.kind === 'name-refusal')).toBeGreaterThanOrEqual(11);
    expect(count((r) => r.guard?.kind === 'recorded')).toBeGreaterThanOrEqual(8);
    expect(nameAdoptingTypes(disk(NAME_ADOPTING_FILE)).size).toBeGreaterThanOrEqual(11);
  });

  it('has committed generated files matching what the script writes', () => {
    const report = buildReport();
    expect(readFileSync(OUT_JSON, 'utf8')).toBe(serializeReport(report));
    expect(readFileSync(OUT_MD, 'utf8')).toBe(renderMarkdown(report));
  });
});
