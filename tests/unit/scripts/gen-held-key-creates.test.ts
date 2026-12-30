/**
 * go-to-k/cdkd#7372: `scripts/gen-held-key-creates.ts --check` fails when a
 * registered SDK type is unclassified, a row names no type, a create landing
 * on a held object has no guard, or a guard no longer holds. Each verdict is
 * driven from a fixture, and the real tree is read with floors, so "parsed
 * nothing" cannot pass as clean.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  COVERAGE_FILE,
  coverageTier3,
  NAME_ADOPTING_FILE,
  OUT_JSON,
  PARENT_SLOT_FILE,
  PRIMARY_IDENTIFIERS_FILE,
  CREATE_VERBS_FILE,
  CREATE_ACTIONS_FILE,
  DELETE_ACTIONS_FILE,
  UNMEASURED_REFUSALS_FILE,
  UNREVIEWED_BASELINE_FILE,
  OUT_MD,
  REGISTER_FILE,
  analyze,
  baselineTypes,
  buildReport,
  createActionVerb,
  UNCAPTURED,
  createWritePopulation,
  writesExisting,
  type AnalyzeInputs,
  type Findings,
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
  CREATE_ACTION_ROLES,
  CREATE_FAMILY_VERBS,
  CREATE_WRITE_SLOTS,
  type CreateWriteRow,
  SERVICE_NAMESPACES,
  FOREIGN_HOLDER,
  HELD_KEY_CREATES,
  type ForeignHolderRow,
  type HeldKeyRow,
} from '../../../scripts/held-key-creates.ts';
import { CREATE_SENDS } from '../../../scripts/held-key-create-sends.ts';
import { readCcRoutedTypes } from '../../../scripts/cc-update-population.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { CreateCommandReader, READ_ONLY_COMMAND, registeredClasses, sdkCreateCommands } from '../../../scripts/sdk-create-commands.ts';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

// The real-tree cases walk every provider's source.
vi.setConfig({ testTimeout: CONTENDED_CASE_TIMEOUT_MS });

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

/** The real create actions minus the real SDK types, likewise. */
const REAL_CC_ACTIONS = (() => {
  const sdk = new Set(registeredTypes(disk(REGISTER_FILE)));
  const actions = (JSON.parse(disk(CREATE_ACTIONS_FILE)) as { createActions: Record<string, unknown> }).createActions;
  return JSON.stringify({ createActions: Object.fromEntries(Object.entries(actions).filter(([t]) => !sdk.has(t))) });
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
    [CREATE_ACTIONS_FILE]: REAL_CC_ACTIONS,
    [DELETE_ACTIONS_FILE]: disk(DELETE_ACTIONS_FILE),
    [COVERAGE_FILE]: disk(COVERAGE_FILE),
    // No create-write population unless a test names one (`ccRouted`), so no baseline either.
    [UNREVIEWED_BASELINE_FILE]: '',
    // The fixture registry names no SDK type, so no unmeasured SDK row either.
    [UNMEASURED_REFUSALS_FILE]: disk(UNMEASURED_REFUSALS_FILE).replace('AWS::RDS::DBProxyTargetGroup\n', ''),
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
const CLEAN: Findings = { gaps: [], stale: [], unguarded: [], brokenGuards: [], outside: [], slots: [], writes: [], sends: [] };

/** `analyze` on fixtures: the SDK command pins are their own fixtures (empty unless given). */
function analyzeFx(
  h: SourceHost,
  rows: Readonly<Record<string, HeldKeyRow>>,
  foreign: Readonly<Record<string, ForeignHolderRow>>,
  slots?: Parameters<typeof analyze>[3],
  inputs: AnalyzeInputs = {}
): Findings {
  return analyze(h, rows, foreign, slots, { commands: () => ({}), sends: {}, ccRouted: [], writeRows: {}, ...inputs });
}

describe('gen-held-key-creates (#7372)', () => {
  it('is clean on a fully classified, guarded fixture', () => {
    expect(analyzeFx(host(), ROWS, FOREIGN)).toEqual(CLEAN);
  });

  it('fails on an adopting row with no FOREIGN_HOLDER entry, and on an entry for no adopting row (#7433)', () => {
    const { 'AWS::B::Upsert': _dropped, ...rest } = FOREIGN;
    expect(
      analyzeFx(host(), ROWS, { ...rest, 'AWS::A::Minted': { verdict: 'cfn-adopts', evidence: 'x' } }).outside
    ).toEqual([
      'AWS::A::Minted: a FOREIGN_HOLDER entry for a unique row',
      'AWS::B::Upsert: no FOREIGN_HOLDER entry (what CloudFormation does on a holder outside the stack)',
    ]);
    expect(analyzeFx(host(), ROWS, { ...FOREIGN, 'AWS::Z::Gone': { verdict: 'cfn-adopts', evidence: 'x' } }).outside).toEqual([
      'AWS::Z::Gone: a FOREIGN_HOLDER entry naming no row',
    ]);
  });

  it('fails on a cfn-refuses row with neither a name-refusal nor a create-side guard that holds (#7433)', () => {
    const refusing: Record<string, ForeignHolderRow> = {
      ...FOREIGN,
      'AWS::B::Upsert': { verdict: 'cfn-refuses', evidence: 'measured' },
    };
    expect(analyzeFx(host(), ROWS, refusing).outside).toEqual([
      'AWS::B::Upsert: CloudFormation refuses a holder outside the stack, and cdkd names no create-side refusal',
    ]);
    const guarded = (marker: string, file = GUARD_FILE): Record<string, ForeignHolderRow> => ({
      ...FOREIGN,
      'AWS::B::Upsert': { verdict: 'cfn-refuses', evidence: 'measured', guard: { file, marker } },
    });
    const withGuard = host({ [GUARD_FILE]: '// go-to-k/cdkd#7433: refuse' });
    expect(analyzeFx(withGuard, ROWS, guarded('go-to-k/cdkd#7433')).outside).toEqual([]);
    expect(analyzeFx(withGuard, ROWS, guarded('go-to-k/cdkd#9999')).outside).toEqual([
      `AWS::B::Upsert: ${GUARD_FILE} no longer contains "go-to-k/cdkd#9999"`,
    ]);
    expect(analyzeFx(withGuard, ROWS, guarded('x', 'gone.ts')).outside).toEqual(['AWS::B::Upsert: gone.ts does not exist']);
    // A name-refusal row needs no further guard.
    expect(analyzeFx(host(), ROWS, FOREIGN).outside).toEqual([]);
  });

  it('reads a registration split over lines', () => {
    expect(registeredTypes(REGISTER)).toEqual(['AWS::A::Minted', 'AWS::B::Upsert', 'AWS::C::Named']);
  });

  it('fails on a registered type with no row, and on a row naming no type', () => {
    const { 'AWS::A::Minted': _dropped, ...rest } = ROWS;
    const f = analyzeFx(host(), { ...rest, 'AWS::Z::Gone': { verdict: 'unique', create: 'x' } }, FOREIGN);
    expect(f.gaps).toEqual(['AWS::A::Minted']);
    expect(f.stale).toEqual(['AWS::Z::Gone']);
  });

  it('fails on an adopting or upserting row with no guard', () => {
    const f = analyzeFx(host(), {
      ...ROWS,
      'AWS::B::Upsert': { verdict: 'upserts-other-id', create: 'put' },
      'AWS::C::Named': { verdict: 'adopts-same-id', create: 'named' },
    }, FOREIGN);
    expect(f.unguarded).toEqual(['AWS::B::Upsert (upserts-other-id)', 'AWS::C::Named (adopts-same-id)']);
  });

  it('fails on a holder-check file that calls no surviving-holders helper', () => {
    const f = analyzeFx(host({ [HOLDER_FILE]: `// membersHeldBySurvivors is not called here` }), ROWS, FOREIGN);
    expect(f.brokenGuards).toEqual([
      `AWS::B::Upsert: ${HOLDER_FILE} calls no helper of src/provisioning/surviving-holders.ts`,
    ]);
  });

  it('fails on a holder-check file that imports a helper but never calls it, or does not exist', () => {
    const importOnly = `import { membersHeldBySurvivors } from '../surviving-holders.js';`;
    expect(analyzeFx(host({ [HOLDER_FILE]: importOnly }), ROWS, FOREIGN).brokenGuards).toEqual([
      `AWS::B::Upsert: ${HOLDER_FILE} calls no helper of src/provisioning/surviving-holders.ts`,
    ]);
    const moved = { ...ROWS, 'AWS::B::Upsert': { ...ROWS['AWS::B::Upsert']!, guard: { kind: 'holder-check' as const, file: 'gone.ts' } } };
    expect(analyzeFx(host(), moved, FOREIGN).brokenGuards).toEqual(['AWS::B::Upsert: gone.ts does not exist']);
  });

  it('fails on a name-refusal type missing from NAME_ADOPTING_SDK_CREATE_TYPES', () => {
    const f = analyzeFx(host({ [NAME_ADOPTING_FILE]: `const NAME_ADOPTING_SDK_CREATE_TYPES = new Set([]);` }), ROWS, FOREIGN);
    expect(f.brokenGuards).toEqual([`AWS::C::Named: not in NAME_ADOPTING_SDK_CREATE_TYPES (${NAME_ADOPTING_FILE})`]);
  });

  it('fails on a recorded marker its file no longer contains', () => {
    const f = analyzeFx(host(), {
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
  const slotHost = (refusals = '', slotSrc = SLOT_SRC): SourceHost =>
    host({
      [PRIMARY_IDENTIFIERS_FILE]: IDS,
      [CREATE_VERBS_FILE]: VERBS,
      [PARENT_SLOT_FILE]: slotSrc,
      [UNMEASURED_REFUSALS_FILE]: refusals,
    });
  const fixture = slotHost();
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
    // A Tier 3 type is never created through Cloud Control, though the capture holds its handlers (#8602).
    expect(parentSlotPopulation(IDS, VERBS, ['AWS::B::Upsert'], ['AWS::X::Logged'])).not.toContain('AWS::X::Logged');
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
    expect(analyzeFx(fixture, ROWS, FOREIGN, SLOTS).slots).toEqual([]);
  });

  it('leaves out a type cdkd never provisions, whose create sends nothing', () => {
    const ids = JSON.parse(IDS) as { primaryIdentifiers: Record<string, string[]> };
    const verbs = JSON.parse(VERBS) as { createVerbs: Record<string, string[]> };
    ids.primaryIdentifiers['AWS::CDK::Metadata'] = ['Id'];
    verbs.createVerbs['AWS::CDK::Metadata'] = [];
    expect(parentSlotPopulation(JSON.stringify(ids), JSON.stringify(verbs), ['AWS::B::Upsert'])).not.toContain('AWS::CDK::Metadata');
  });

  it('fails on an unclassified type, and on a row naming no type of the population', () => {
    const { 'AWS::X::RoleSetting': _role, ...rest } = SLOTS;
    expect(analyzeFx(fixture, ROWS, FOREIGN, rest).slots).toEqual([
      'AWS::X::RoleSetting: no CLOUD_CONTROL_SLOTS row (what its create does on a parent another record holds a value in)',
    ]);
    expect(analyzeFx(fixture, ROWS, FOREIGN, { ...SLOTS, 'AWS::X::Thing': ['minted-id', 'x'] }).slots).toEqual([
      'AWS::X::Thing: a CLOUD_CONTROL_SLOTS row naming no type of the population',
    ]);
    expect(analyzeFx(fixture, ROWS, FOREIGN, { ...SLOTS, 'AWS::X::Started': ['displaces', 'x (inferred)'] }).slots).toEqual([
      'AWS::X::Started: a displaces row rests on a measurement (that the old identifier reads as NotFound), and names none',
    ]);
  });

  it('fails on an overwrites-slot row PARENT_SLOT_TYPES does not check, and on an entry without one', () => {
    const unchecked = slotHost('', SLOT_SRC.replace('SlotAssociation', 'Widget'));
    expect(analyzeFx(unchecked, ROWS, FOREIGN, SLOTS).slots).toEqual([
      `AWS::X::SlotAssociation: overwrites a parent slot, and PARENT_SLOT_TYPES (${PARENT_SLOT_FILE}) has no entry checking it`,
      'AWS::X::Widget: in PARENT_SLOT_TYPES without an overwrites-slot row',
    ]);
  });

  it('fails on a refuses row that names no measurement, unless the baseline lists it with a reason (#8924)', () => {
    const widget = (evidence: string) => ({ ...SLOTS, 'AWS::X::Widget': ['refuses', evidence] as const });
    const slots = (evidence: string, baseline = ''): string[] =>
      analyzeFx(slotHost(baseline), ROWS, FOREIGN, widget(evidence)).slots;
    const unmeasured =
      'AWS::X::Widget: a refuses row rests on a measurement (the same create sent twice), and its evidence does not end in "(measured, #<n>)"';
    const stale = `AWS::X::Widget: in ${UNMEASURED_REFUSALS_FILE} but no unmeasured refuses row — delete the line`;
    for (const evidence of ['x (documented)', 'x (inferred)', 'x', 'x (not measurable: y)', 'x (not measured)', 'x (measured)', 'x (measured only via SDK) (inferred)', 'x (measured, #1) (inferred)']) {
      expect(slots(evidence), evidence).toEqual([unmeasured]);
    }
    expect(slots('x (measured, #1)')).toEqual([]);
    expect(slots('x (not measurable: y)', '# why\nAWS::X::Widget\n')).toEqual([]);
    for (const evidence of ['x (documented)', 'x (not measurable: )', 'x (not measurable)']) {
      expect(slots(evidence, 'AWS::X::Widget'), evidence).toEqual([
        `AWS::X::Widget: in ${UNMEASURED_REFUSALS_FILE}, and its evidence does not end in "(not measurable: <reason>)"`,
      ]);
    }
    expect(slots('x (not measurable: y)', 'AWS::X::Widget\nAWS::X::Widget')).toEqual([
      `AWS::X::Widget: listed twice in ${UNMEASURED_REFUSALS_FILE}`,
    ]);
    expect(slots('x (measured, #1)', 'AWS::X::Widget')).toEqual([stale]);
    // Another verdict takes no baseline line, and a CREATE_WRITE_SLOTS row is held to the same rule.
    expect(analyzeFx(slotHost('AWS::X::Widget'), ROWS, FOREIGN, SLOTS).slots).toEqual([stale]);
    expect(
      analyzeFx(fixture, ROWS, FOREIGN, SLOTS, { writeRows: { 'AWS::X::Thing': ['refuses', 'x (inferred)', []] } }).slots
    ).toEqual([unmeasured.replace('Widget', 'Thing')]);
  });

  it('holds the unmeasured refusals to the reviewed list, which only shrinks (#8924)', () => {
    // Exact, so a type once removed cannot return: delete it here too.
    expect(baselineTypes(disk(UNMEASURED_REFUSALS_FILE))).toEqual([
      'AWS::CodeGuruReviewer::RepositoryAssociation',
      'AWS::ControlTower::EnabledBaseline',
      'AWS::GuardDuty::Master',
      'AWS::RDS::DBProxyTargetGroup',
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
    expect(() => coverageTier3('{"tier3":[]}')).toThrow(/lists no tier3/);
    expect(coverageTier3(disk(COVERAGE_FILE))).toContain('AWS::LakeFormation::Permissions');
    expect(() => parentSlotTypes('const OTHER = {};')).toThrow(/PARENT_SLOT_TYPES not found/);
  });

  it('classifies the real population, with floors', () => {
    const population = parentSlotPopulation(
      disk(PRIMARY_IDENTIFIERS_FILE),
      disk(CREATE_VERBS_FILE),
      registeredTypes(disk(REGISTER_FILE)),
      coverageTier3(disk(COVERAGE_FILE))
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
    expect(count((r) => r.verdict === 'adopts-same-id')).toBeGreaterThanOrEqual(26);
    expect(count((r) => r.verdict === 'upserts-other-id')).toBeGreaterThanOrEqual(6);
    expect(count((r) => r.guard?.kind === 'holder-check')).toBeGreaterThanOrEqual(12);
    expect(count((r) => r.guard?.kind === 'engine')).toBeGreaterThanOrEqual(6);
    expect(count((r) => r.guard?.kind === 'name-refusal')).toBeGreaterThanOrEqual(11);
    expect(count((r) => r.guard?.kind === 'recorded')).toBeGreaterThanOrEqual(8);
    expect(nameAdoptingTypes(disk(NAME_ADOPTING_FILE)).size).toBeGreaterThanOrEqual(11);
  });

  it('refuses the engine guard on a type the engine leaves to its provider (#9709)', () => {
    const type = 'AWS::SQS::QueuePolicy';
    const rows = { ...HELD_KEY_CREATES, [type]: { ...HELD_KEY_CREATES[type]!, guard: { kind: 'engine' as const } } };
    expect(analyze(disk, rows).brokenGuards).toEqual([
      `${type}: src/deployment/same-id-holder.ts leaves this type to its provider, so its row needs a holder check`,
    ]);
  });

  it('has committed generated files matching what the script writes', () => {
    const report = buildReport();
    expect(readFileSync(OUT_JSON, 'utf8')).toBe(serializeReport(report));
    expect(readFileSync(OUT_MD, 'utf8')).toBe(renderMarkdown(report));
  });
});

describe('Cloud Control creates that also write something existing (#8241)', () => {
  const IDS = JSON.stringify({
    primaryIdentifiers: {
      'AWS::X::Slot': ['ParentId', 'ValueId'],
      'AWS::X::Configured': ['Id'],
      'AWS::X::Policied': ['Id'],
      'AWS::X::Plain': ['Id'],
      'AWS::X::Tagged': ['Id'],
      'AWS::X::Helper': ['Id'],
      'AWS::X::Wild': ['Id'],
      'AWS::X::Odd': ['Id'],
      'AWS::X::Undone': ['Id'],
      'AWS::X::NotUndone': ['Id'],
      'AWS::X::NoDelete': ['Id'],
      'AWS::X::WildDelete': ['Id'],
      'AWS::B::Upsert': ['Id'],
    },
  });
  const VERBS = JSON.stringify({
    createVerbs: {
      'AWS::X::Slot': ['x:Associate'],
      'AWS::X::Configured': ['x:Create', 'x:Register'],
      'AWS::X::Policied': ['x:Create', 'x:Put'],
      'AWS::X::Plain': ['x:Create', 'x:Describe'],
      'AWS::X::Tagged': ['x:Create', 'x:Put'],
      'AWS::X::Helper': ['iam:Put', 'x:Create'],
      'AWS::X::Wild': ['x:Create'],
      'AWS::X::Odd': ['x:Create', 'x:Frobnicate'],
      'AWS::X::Undone': ['s3:Put', 'x:Create'],
      'AWS::X::NotUndone': ['s3:Put', 'x:Create'],
      'AWS::X::NoDelete': ['s3:Put', 'x:Create'],
      'AWS::X::WildDelete': ['s3:Put', 'x:Create'],
      'AWS::B::Upsert': ['x:Create', 'x:Put'],
    },
  });
  const ACTIONS = JSON.stringify({
    createActions: {
      'AWS::X::Slot': ['x:AssociateValue'],
      'AWS::X::Configured': ['x:CreateConfigured', 'x:RegisterDefaultConfigured'],
      'AWS::X::Policied': ['iam:PassRole', 'x:CreatePolicied', 'x:PutPolicy'],
      'AWS::X::Plain': ['kms:Decrypt', 'x:CreatePlain', 'x:DescribePlain'],
      'AWS::X::Tagged': ['x:CreateTagged', 'x:PutTaggedTagging', 'x:TagResource'],
      'AWS::X::Helper': ['iam:PutRolePolicy', 'x:CreateHelper'],
      'AWS::X::Wild': ['x:*', 'x:CreateWild', 'x:List*'],
      'AWS::X::Odd': ['x:CreateOdd', 'x:FrobnicateParent'],
      'AWS::X::Undone': ['s3:PutBucketPolicy', 'x:CreateUndone'],
      'AWS::X::NotUndone': ['s3:PutBucketPolicy', 'x:CreateNotUndone'],
      'AWS::X::NoDelete': ['s3:PutBucketPolicy', 'x:CreateNoDelete'],
      'AWS::X::WildDelete': ['s3:PutBucketPolicy', 'x:CreateWildDelete'],
      'AWS::B::Upsert': ['x:CreateUpsert', 'x:PutUpsert'],
    },
  });
  const DELETES = JSON.stringify({
    deleteActions: {
      'AWS::X::WildDelete': ['*'],
      'AWS::X::Undone': ['s3:DeleteBucketPolicy', 'x:DeleteUndone'],
      'AWS::X::NotUndone': ['s3:GetBucketPolicy', 'x:DeleteNotUndone'],
      'AWS::X::Helper': ['iam:GetRolePolicy', 'x:DeleteHelper'],
    },
  });
  const SLOT_SRC = `export const PARENT_SLOT_TYPES: Readonly<Record<string, ParentSlotType>> = {\n  'AWS::X::Slot': x,\n};`;
  const SLOTS = { 'AWS::X::Slot': ['overwrites-slot', 'measured'] } as const;
  const WRITE_ROWS: Record<string, CreateWriteRow> = {
    'AWS::X::Configured': ['own-object', 'inferred', ['x:RegisterDefaultConfigured']],
    'AWS::X::Policied': ['own-object', 'inferred', ['x:PutPolicy']],
    'AWS::X::Wild': ['own-object', 'inferred', ['x:*']],
    'AWS::X::Undone': ['member', 'inferred', ['s3:PutBucketPolicy']],
    'AWS::X::WildDelete': ['member', 'inferred', ['s3:PutBucketPolicy']],
  };
  const fixture = (baseline = 'AWS::X::NoDelete\nAWS::X::Odd\nAWS::X::Regional\n', over: Record<string, string> = {}): SourceHost =>
    host({
      [PRIMARY_IDENTIFIERS_FILE]: IDS,
      [CREATE_VERBS_FILE]: VERBS,
      [CREATE_ACTIONS_FILE]: ACTIONS,
      [DELETE_ACTIONS_FILE]: DELETES,
      [PARENT_SLOT_FILE]: SLOT_SRC,
      [UNREVIEWED_BASELINE_FILE]: `# comment\n\n${baseline}`,
      [UNMEASURED_REFUSALS_FILE]: '',
      ...over,
    });
  // Every fixture type is Cloud Control-routed but the SDK one; Regional has no capture.
  const CC_ROUTED = [...Object.keys(JSON.parse(IDS).primaryIdentifiers).filter((t) => t !== 'AWS::B::Upsert'), 'AWS::X::Regional'];
  const run = (h: SourceHost, rows: Record<string, CreateWriteRow> = WRITE_ROWS): Findings =>
    analyzeFx(h, ROWS, FOREIGN, SLOTS, { writeRows: rows, ccRouted: CC_ROUTED });

  it('takes a type whose create, beside its create verb, sends a write its delete can undo, an unknown verb, or a wildcard', () => {
    // Slot: already in the slot population. Plain: reads only. Tagged: tagging only. Upsert: an SDK provider
    // no record routes through Cloud Control. Regional: routed, but the capture lacks it, so it is taken.
    // Odd: a verb CREATE_ACTION_ROLES lacks counts as a write. Wild: `x:*` may send anything, `x:List*` reads.
    // Another service's write counts where the delete also writes through it (Undone), or the delete capture
    // lacks the type (NoDelete) or may send anything (WildDelete); not where the delete only reads it (NotUndone, Helper).
    const population = createWritePopulation(ACTIONS, DELETES, ['AWS::X::Slot'], CC_ROUTED);
    expect(Object.fromEntries(population)).toEqual({
      'AWS::X::Configured': ['x:RegisterDefaultConfigured'],
      'AWS::X::NoDelete': ['s3:PutBucketPolicy'],
      'AWS::X::Odd': ['x:FrobnicateParent'],
      'AWS::X::Policied': ['x:PutPolicy'],
      'AWS::X::Regional': [UNCAPTURED],
      'AWS::X::Undone': ['s3:PutBucketPolicy'],
      'AWS::X::Wild': ['x:*'],
      'AWS::X::WildDelete': ['s3:PutBucketPolicy'],
    });
    // An SDK type a record can route through Cloud Control is taken like any other.
    expect(createWritePopulation(ACTIONS, DELETES, [], ['AWS::B::Upsert']).get('AWS::B::Upsert')).toEqual(['x:PutUpsert']);
    expect(run(fixture())).toMatchObject({ slots: [], writes: [] });
  });

  it('fails on an unclassified type, a row and a baseline line for one type, a stale row or line, a duplicate line', () => {
    const { 'AWS::X::Policied': _p, ...rest } = WRITE_ROWS;
    expect(run(fixture(), rest).writes).toEqual([
      'AWS::X::Policied: no CREATE_WRITE_SLOTS row (its create also sends x:PutPolicy: what does that do on a parent another record holds?)',
    ]);
    expect(run(fixture('AWS::X::NoDelete\nAWS::X::Odd\nAWS::X::Policied\nAWS::X::Regional\n')).writes).toEqual([
      `AWS::X::Policied: classified in CREATE_WRITE_SLOTS, so delete its line from ${UNREVIEWED_BASELINE_FILE}`,
    ]);
    expect(run(fixture(), { ...WRITE_ROWS, 'AWS::X::Plain': ['own-object', 'x', ['x:DescribePlain']] }).writes).toEqual([
      'AWS::X::Plain: a CREATE_WRITE_SLOTS row naming no type of the population (its create no longer writes anything existing, or it left the registry)',
    ]);
    expect(run(fixture('AWS::X::NoDelete\nAWS::X::Odd\nAWS::X::Plain\nAWS::X::Odd\nAWS::X::Regional\n')).writes).toEqual([
      'AWS::X::Plain: in scripts/held-key-creates-unreviewed-baseline.txt but not in the population — delete the line',
      'AWS::X::Odd: listed twice in scripts/held-key-creates-unreviewed-baseline.txt',
    ]);
  });

  it('fails on a verdict read against other actions than the capture holds now', () => {
    const changed = JSON.stringify({
      createActions: { ...JSON.parse(ACTIONS).createActions, 'AWS::X::Policied': ['x:CreatePolicied', 'x:AssociateParent', 'x:PutPolicy'] },
    });
    expect(run(fixture(undefined, { [CREATE_ACTIONS_FILE]: changed })).writes).toEqual([
      'AWS::X::Policied: its create now sends x:AssociateParent, x:PutPolicy; the verdict was read against x:PutPolicy — re-read it, then update the row',
    ]);
    expect(run(fixture(), { ...WRITE_ROWS, 'AWS::X::Wild': ['displaces', 'x (inferred)', ['x:*']] }).writes).toEqual([
      'AWS::X::Wild: a displaces row rests on a measurement (that the old identifier reads as NotFound), and names none',
    ]);
  });

  it('holds an overwrites-slot row of either table to PARENT_SLOT_TYPES', () => {
    const rows: Record<string, CreateWriteRow> = { ...WRITE_ROWS, 'AWS::X::Policied': ['overwrites-slot', 'm', ['x:PutPolicy']] };
    expect(run(fixture(), rows).slots).toEqual([
      `AWS::X::Policied: overwrites a parent slot, and PARENT_SLOT_TYPES (${PARENT_SLOT_FILE}) has no entry checking it`,
    ]);
    const both = fixture(undefined, { [PARENT_SLOT_FILE]: SLOT_SRC.replace("  'AWS::X::Slot': x,", "  'AWS::X::Slot': x,\n  'AWS::X::Policied': x,") });
    expect(run(both, rows).slots).toEqual([]);
    expect(run(both).slots).toEqual(['AWS::X::Policied: in PARENT_SLOT_TYPES without an overwrites-slot row']);
    // `own-object` belongs to CREATE_WRITE_SLOTS: a slot-population row says what happens on the parent.
    expect(analyzeFx(fixture(), ROWS, FOREIGN, { 'AWS::X::Slot': ['own-object', 'x'] }, { writeRows: WRITE_ROWS, ccRouted: CC_ROUTED }).slots).toEqual([
      'AWS::X::Slot: own-object is a CREATE_WRITE_SLOTS verdict; say what the create does on the parent',
      'AWS::X::Slot: in PARENT_SLOT_TYPES without an overwrites-slot row',
    ]);
  });

  it('reads the role verb after Batch / Admin, and leaves tagging out', () => {
    expect(createActionVerb('BatchAssociateProjectAssets')).toBe('associate');
    expect(createActionVerb('AdminSetUserPassword')).toBe('set');
    expect(createActionVerb('PUT')).toBe('put');
    expect(createActionVerb('*')).toBeUndefined();
    expect(writesExisting('s3:PutBucketTagging')).toBe(false);
    expect(writesExisting('ssm:AddTagsToResource')).toBe(false);
    expect(writesExisting('ssm:RegisterDefaultPatchBaseline')).toBe(true);
    expect(writesExisting('geo:CalculateRoute')).toBe(false);
  });

  it('refuses an unreadable action capture rather than reading it as empty', () => {
    expect(() => createWritePopulation('{}', DELETES, [], [])).toThrow(/lists no createActions/);
    expect(() => createWritePopulation(ACTIONS, '{}', [], [])).toThrow(/lists no deleteActions/);
    expect(baselineTypes('# c\n\n AWS::A::B \n')).toEqual(['AWS::A::B']);
  });

  it('classifies the real population, with an exact baseline and floors', () => {
    const registered = registeredTypes(disk(REGISTER_FILE));
    const slotPopulation = parentSlotPopulation(
      disk(PRIMARY_IDENTIFIERS_FILE),
      disk(CREATE_VERBS_FILE),
      registered,
      coverageTier3(disk(COVERAGE_FILE))
    );
    const ccRouted = readCcRoutedTypes(repoRoot, PROPERTY_COVERAGE_BY_TYPE);
    const population = createWritePopulation(disk(CREATE_ACTIONS_FILE), disk(DELETE_ACTIONS_FILE), slotPopulation, ccRouted);
    const baseline = baselineTypes(disk(UNREVIEWED_BASELINE_FILE));
    // The ceiling only goes down: classify a type, delete its line, lower this number.
    expect(baseline.length).toBe(223);
    expect([...Object.keys(CREATE_WRITE_SLOTS), ...baseline].sort()).toEqual([...population.keys()].sort());
    expect(population.size).toBeGreaterThanOrEqual(400);
    // A region-limited type has no capture and is taken; an SDK type that can route through Cloud Control is in.
    expect([...population].filter(([, w]) => w.includes(UNCAPTURED)).length).toBeGreaterThanOrEqual(15);
    expect(population.get('AWS::Logs::LogGroup')).toContain('logs:PutResourcePolicy');
    // Another service's write its delete undoes: the bucket policy a storage configuration sets.
    expect(population.get('AWS::IVS::StorageConfiguration')).toEqual(['s3:PutBucketPolicy']);
    expect(population.get('AWS::SSM::PatchBaseline')).toEqual(['ssm:RegisterDefaultPatchBaseline', 'ssm:RegisterPatchBaselineForPatchGroup']);
    expect(population.get('AWS::ECS::CapacityProvider')).toEqual(['ecs:PutClusterCapacityProviders']);
  });

  it('gives every verb of the real capture a role, the create role being CREATE_FAMILY_VERBS', () => {
    const actions = (JSON.parse(disk(CREATE_ACTIONS_FILE)) as { createActions: Record<string, string[]> }).createActions;
    const missing = new Set<string>();
    for (const list of Object.values(actions)) {
      for (const a of list) {
        const verb = createActionVerb(a.slice(a.indexOf(':') + 1));
        if (verb !== undefined && CREATE_ACTION_ROLES[verb] === undefined) missing.add(`${verb} (${a})`);
      }
    }
    expect([...missing]).toEqual([]);
    const create = Object.entries(CREATE_ACTION_ROLES).filter(([, r]) => r === 'create').map(([v]) => v).sort();
    expect(create).toEqual([...CREATE_FAMILY_VERBS].map((v) => v.toLowerCase()).sort());
  });
});

describe('SDK create commands pinned to each verdict (#8241)', () => {
  it('fails on a create that sends another command, stops sending one, is unpinned, or a pin naming no type', () => {
    const commands = (): Record<string, string[]> => ({
      'AWS::A::Minted': ['CreateACommand'],
      'AWS::B::Upsert': ['PutBCommand', 'AssociateBCommand'].sort(),
      'AWS::C::Named': [],
    });
    const sends = { 'AWS::A::Minted': ['CreateACommand'], 'AWS::B::Upsert': ['DeleteBCommand', 'PutBCommand'], 'AWS::Z::Gone': [] };
    expect(analyzeFx(host(), ROWS, FOREIGN, undefined, { commands, sends }).sends).toEqual([
      'AWS::B::Upsert: its create changed (+AssociateBCommand, -DeleteBCommand) — re-read its HELD_KEY_CREATES verdict against the new create, then update CREATE_SENDS',
      'AWS::C::Named: no CREATE_SENDS entry; its create can send nothing — classify the row against that, then pin it',
      'AWS::Z::Gone: a CREATE_SENDS entry naming no registered type',
    ]);
    expect(analyzeFx(host(), ROWS, FOREIGN, undefined, { commands, sends: commands() }).sends).toEqual([]);
  });

  it('reads the create path: switch and if narrowing, this-methods, imported and mixin functions, a new class', () => {
    const root = mkdtempSync(join(tmpdir(), 'held-key-sends-'));
    const write = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    write(
      'src/provisioning/provider-classes.ts',
      `export { P } from './providers/p.js';\nexport * from './providers/q.js';\nexport { R } from './providers/r.js';`
    );
    write(
      'src/provisioning/providers/r.ts',
      [
        `import { FCommand, GCommand, HCommand, PutRolePolicyCommand as PutPolicy } from '@aws-sdk/client-x';`,
        `import * as sdk from '@aws-sdk/client-y';`,
        `import Helper from './helper-default.js';`,
        `class Field { run() { return new sdk.AttachYCommand({}); } }`,
        `export class R {`,
        `  private readonly field = new Field();`,
        `  private readonly other: Helper;`,
        `  constructor() { this.other = new Helper(); }`,
        `  create(l: string, resourceType: string): unknown {`,
        `    switch (resourceType) {`,
        `      case 'AWS::R::F':`,
        `        new FCommand({});`,
        `      case 'AWS::R::G':`,
        `        return [new GCommand({}), new PutPolicy({}), this.field.run(), this.other.go()];`,
        `      case 'AWS::R::H':`,
        `        return new HCommand({});`,
        `    }`,
        `    return undefined;`,
        `  }`,
        `}`,
      ].join('\n')
    );
    write(
      'src/provisioning/providers/helper-default.ts',
      `import { SetZCommand } from '@aws-sdk/client-z';\nimport arrow from './arrow-default.js';\nexport default class Helper { go() { return [new SetZCommand({}), arrow()]; } }`
    );
    write('src/provisioning/providers/arrow-default.ts', `import { PutArrowCommand } from '@aws-sdk/client-z';\nexport default (() => new PutArrowCommand({}));`);
    write(
      'src/provisioning/providers/p.ts',
      [
        `import { CreateACommand, CreateBCommand, DeleteBCommand, GetACommand, TagResourceCommand, type SetCommand } from '@aws-sdk/client-x';`,
        `import { helper } from './helpers.js';`,
        `import * as ns from './ns.js';`,
        `import { mixin } from './mixin.js';`,
        `export class P {`,
        `  create(logicalId: string, resourceType: string): unknown {`,
        `    switch (resourceType) {`,
        `      case 'AWS::P::A':`,
        `        return this.createA();`,
        `      case 'AWS::P::B':`,
        `      case 'AWS::P::B2':`,
        `        return this.createB();`,
        `      default:`,
        `        return this.fromMixin();`,
        `    }`,
        `  }`,
        `  createA(): unknown { const s: SetCommand | undefined = undefined; return [new CreateACommand({}), new GetACommand({}), new TagResourceCommand({}), s]; }`,
        `  createB(): unknown { if (this.kind === 'AWS::P::A') return new DeleteBCommand({}); return [new CreateBCommand({}), helper(), ns.viaNamespace()]; }`,
        `  kind = 'x';`,
        `}`,
        `for (const methods of [mixin]) Object.assign(P.prototype, methods);`,
      ].join('\n')
    );
    write(
      'src/provisioning/providers/helpers.ts',
      `import { PutHCommand } from '@aws-sdk/client-x';\nimport { Builder } from './builder.js';\nexport function helper(this: unknown) { return [new PutHCommand({}), new Builder()]; }`
    );
    write('src/provisioning/providers/builder.ts', `import { AttachCommand } from '@aws-sdk/client-x';\nexport class Builder { build() { return new AttachCommand({}); } }`);
    write('src/provisioning/providers/ns.ts', `import { SetNsCommand } from '@aws-sdk/client-x';\nexport const viaNamespace = () => new SetNsCommand({});`);
    write(
      'src/provisioning/providers/mixin.ts',
      `import { RegisterMCommand } from '@aws-sdk/client-x';\nfunction fromMixin() { return new RegisterMCommand({}); }\nexport const mixin = { fromMixin };`
    );
    write(
      'src/provisioning/providers/q.ts',
      `import { CreateQCommand } from '@aws-sdk/client-x';\nimport { go } from './go.js';\nexport class Q { create(l: string, t: string) { return go.call(this, l, t); } }`
    );
    write(
      'src/provisioning/providers/go.ts',
      `import { CreateGoCommand } from '@aws-sdk/client-x';\nexport function go(this: { make(): unknown }, l: string, resourceType: string) { if (resourceType !== 'AWS::Q::Q') return undefined; return [new CreateGoCommand({}), this.make()]; }`
    );
    write('src/provisioning/register-providers.ts', `const p = new P();\nregistry.register('AWS::P::A', p);\nregistry.register('AWS::P::B2', p);\nregistry.register('AWS::Q::Q', new Q());`);
    const reader = new CreateCommandReader(root);
    // A: its own clause; the read and the tagging call left out; a type annotation sends nothing.
    expect(reader.createCommands('P', 'AWS::P::A')).toEqual(['CreateACommand']);
    // B2: falls through to B's clause, which reaches an imported function, the class it constructs, a
    // namespace import; `this.kind` is not the type parameter, so both branches of its `if` count.
    expect(reader.createCommands('P', 'AWS::P::B2')).toEqual(['AttachCommand', 'CreateBCommand', 'DeleteBCommand', 'PutHCommand', 'SetNsCommand']);
    // Any other type: the default clause, through a method table installed on the prototype.
    expect(reader.createCommands('P', 'AWS::P::C')).toEqual(['RegisterMCommand']);
    // F falls through into G's clause, which ends in a return; an aliased import records the exported name,
    // a namespace import its member, and `this.field.run()` / `this.other.go()` follow the class each field
    // holds (a default import included).
    const gCommands = ['AttachYCommand', 'GCommand', 'PutArrowCommand', 'PutRolePolicyCommand', 'SetZCommand'];
    expect(reader.createCommands('R', 'AWS::R::F')).toEqual(['FCommand', ...gCommands].sort());
    expect(reader.createCommands('R', 'AWS::R::G')).toEqual(gCommands);
    // No clause and no default takes the type: every clause counts.
    expect(reader.createCommands('R', 'AWS::R::Other')).toEqual(['FCommand', 'HCommand', ...gCommands].sort());
    // `go.call(this, ...)` delegates with the provider as `this`; `!==` keeps the branch the type takes.
    expect(reader.createCommands('Q', 'AWS::Q::Q')).toEqual(['CreateGoCommand']);
    expect(registeredClasses(`const p = new P();\nregistry.register('AWS::P::A', p);\nregistry.register('AWS::Q::Q', new Q());`)).toEqual(
      new Map([
        ['AWS::P::A', 'P'],
        ['AWS::Q::Q', 'Q'],
      ])
    );
    expect(() => registeredClasses(`registry.register('AWS::P::A', unknownVar);`)).toThrow(/cannot tell which provider class/);
    expect(() => reader.createCommands('Missing', 'AWS::P::A')).toThrow(/not exported by/);
    expect(READ_ONLY_COMMAND.test('ListTagsForResourceCommand')).toBe(true);
    expect(READ_ONLY_COMMAND.test('CreateTagsCommand')).toBe(true);
    expect(READ_ONLY_COMMAND.test('PutBucketTaggingCommand')).toBe(true);
    expect(READ_ONLY_COMMAND.test('PutRolePolicyCommand')).toBe(false);
    expect(READ_ONLY_COMMAND.test('CreateDistributionWithTagsCommand')).toBe(false);
  });

  it('pins every registered type of the real tree to what its create sends, with floors', () => {
    const current = sdkCreateCommands(repoRoot);
    expect(current).toEqual(CREATE_SENDS);
    expect(Object.keys(current).length).toBeGreaterThanOrEqual(151);
    // Literals: each is reached through a different route (direct method, `create.call` delegation,
    // a prototype method table, a cross-module helper), so a walk that lost one cannot pass.
    expect(current['AWS::IAM::Policy']).toContain('PutRolePolicyCommand');
    expect(current['AWS::ApiGateway::Account']).toEqual(['UpdateAccountCommand']);
    expect(current['AWS::EC2::VPC']).toContain('CreateVpcCommand');
    expect(current['AWS::EC2::SubnetRouteTableAssociation']).toEqual(['AssociateRouteTableCommand']);
    expect(current['AWS::SNS::TopicPolicy']).toEqual(['SetTopicAttributesCommand']);
    expect(Object.values(current).reduce((n, c) => n + c.length, 0)).toBeGreaterThanOrEqual(400);
  });
});
