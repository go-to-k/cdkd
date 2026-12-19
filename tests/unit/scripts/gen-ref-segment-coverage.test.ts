import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CREATE_ACTIONS_FILE,
  CREATE_VERBS_FILE,
  DELETE_ACTIONS_FILE,
  IDENTIFIERS_FILE,
  MAPPING_TABLES,
  MIN_REF_DIVERGENT_TYPES,
  REF_IDENTIFIER_DISPOSITIONS,
  REF_SDK_DERIVED_DISPOSITIONS,
  REF_SEGMENT_DISPOSITIONS,
  SDK_COMPOUND_ID_TYPES,
  SDK_DERIVED_ID_CLASSES,
  sdkDerivedIdTypes,
  buildReport,
  buildCreateActionSnapshot,
  buildCreateVerbSnapshot,
  buildDeleteActionSnapshot,
  buildSnapshot,
  createHandlerActions,
  createHandlerVerbs,
  deleteHandlerActions,
  findGaps,
  loadRefDivergentTypes,
  loadReport,
  mergedDispositions,
  orderedPrimaryIdentifier,
  parseMappedTypes,
  refDivergentTypesOf,
  serializeCreateActionSnapshot,
  serializeCreateVerbSnapshot,
  serializeDeleteActionSnapshot,
  serializeSnapshot,
  tableEntriesOf,
  type CreateActionSnapshot,
  type CreateVerbSnapshot,
  type DeleteActionSnapshot,
  type IdentifierSnapshot,
} from '../../../scripts/gen-ref-segment-coverage.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
// The two files the generator reads, concatenated the way it reads them.
const REF_VALUES =
  readFileSync(resolve(ROOT, 'src/deployment/intrinsic-resolver/ref-values.ts'), 'utf8') +
  '\n' +
  readFileSync(resolve(ROOT, 'src/deployment/intrinsic-resolver/ref-values/type-refs.ts'), 'utf8');

const snapshotOf = (ids: Record<string, string[]>, absent: string[] = []): IdentifierSnapshot => ({
  source: 'test',
  generatedAt: '2026-11-19',
  primaryIdentifiers: ids,
  absentFromBundle: absent,
});

describe('gen-ref-segment-coverage: classification (issue #6612)', () => {
  const tiers = { tier1: ['AWS::A::Sdk'], tier2: ['AWS::A::Mapped', 'AWS::A::Doc', 'AWS::A::Gap', 'AWS::A::Single'] };
  const snapshot = snapshotOf({
    'AWS::A::Sdk': ['Id'],
    'AWS::A::Mapped': ['P', 'C'],
    'AWS::A::Doc': ['P', 'C'],
    'AWS::A::Gap': ['P', 'C'],
    'AWS::A::Single': ['Id'],
  });

  it('classifies mapped, recorded and unrecorded compound types, and skips single-field ones', () => {
    const report = buildReport({
      tiers,
      snapshot,
      mapped: new Map([['AWS::A::Mapped', 'REF_RETURNS_SEGMENT_AFTER_PIPE']]),
      dispositions: new Map([['AWS::A::Doc', { kind: 'compound', source: 'docs' }]]),
      sdkCompoundIdTypes: ['AWS::A::Sdk'],
    });
    const status = Object.fromEntries(report.types.map((r) => [r.resourceType, r.status]));
    expect(status).toEqual({
      'AWS::A::Doc': 'compound',
      'AWS::A::Gap': 'gap',
      'AWS::A::Mapped': 'mapped',
      'AWS::A::Sdk': 'gap',
    });
    expect(findGaps(report)).toEqual(['AWS::A::Gap [P, C]', 'AWS::A::Sdk [Id]']);
    expect(report.summary).toMatchObject({ types: 4, mapped: 1, compound: 1, gap: 2 });
  });

  it('reports a disposition for a mapped type, or one outside the universe, as stale', () => {
    const report = buildReport({
      tiers,
      snapshot,
      mapped: new Map([['AWS::A::Mapped', 'case']]),
      dispositions: new Map([
        ['AWS::A::Mapped', { kind: 'compound', source: 'x' }],
        ['AWS::A::Single', { kind: 'no-ref', source: 'x' }],
        ['AWS::A::Doc', { kind: 'unverified', source: 'x' }],
      ]),
      sdkCompoundIdTypes: [],
    });
    expect(report.staleDispositions).toEqual(['AWS::A::Mapped', 'AWS::A::Single']);
  });

  it('reports a tier type the snapshot does not cover, but not one recorded as absent from the bundle', () => {
    const report = buildReport({
      tiers: { tier1: [], tier2: ['AWS::A::New', 'AWS::A::Absent'] },
      snapshot: snapshotOf({}, ['AWS::A::Absent']),
      mapped: new Map(),
      dispositions: new Map(),
      sdkCompoundIdTypes: [],
    });
    expect(report.missingFromSnapshot).toEqual(['AWS::A::New']);
  });
});

describe('gen-ref-segment-coverage: SDK types whose provider builds the physical id (issue #8625)', () => {
  const tiers = { tier1: ['AWS::C::Generated', 'AWS::C::Measured', 'AWS::C::Minted', 'AWS::C::Pair'], tier2: [] };
  const snapshot = snapshotOf({
    'AWS::C::Generated': ['Id'],
    'AWS::C::Measured': ['Id'],
    'AWS::C::Minted': ['Id'],
    'AWS::C::Pair': ['P', 'C'],
  });

  it('brings a derived-id single-identifier type in, and a minted one stays out', () => {
    const report = buildReport({
      tiers,
      snapshot,
      mapped: new Map(),
      dispositions: new Map([['AWS::C::Measured', { kind: 'cfn-generated', source: 'measured' }]]),
      sdkCompoundIdTypes: [],
      sdkDerivedIdTypes: ['AWS::C::Generated', 'AWS::C::Measured', 'AWS::C::Pair'],
    });
    const status = Object.fromEntries(report.types.map((r) => [r.resourceType, r.status]));
    expect(status).toEqual({
      'AWS::C::Generated': 'gap',
      'AWS::C::Measured': 'cfn-generated',
      'AWS::C::Pair': 'gap',
    });
    expect(report.types.find((r) => r.resourceType === 'AWS::C::Pair')?.sdkDerivedId).toBeUndefined();
    expect(report.summary).toMatchObject({ types: 3, 'cfn-generated': 1, gap: 2 });
  });

  it('keeps a physical-id disposition for a derived-id row, and reports it stale once the type leaves', () => {
    const dispositions = new Map([['AWS::C::Measured', { kind: 'physical-id' as const, source: 'measured' }]]);
    const inside = buildReport({
      tiers,
      snapshot,
      mapped: new Map(),
      dispositions,
      sdkCompoundIdTypes: [],
      sdkDerivedIdTypes: ['AWS::C::Measured'],
    });
    expect(inside.staleDispositions).toEqual([]);
    const outside = buildReport({
      tiers,
      snapshot,
      mapped: new Map(),
      dispositions,
      sdkCompoundIdTypes: [],
      sdkDerivedIdTypes: [],
    });
    expect(outside.staleDispositions).toEqual(['AWS::C::Measured']);
  });

  it('reads the derived classes from SDK_PHYSICAL_ID_CLASSES', () => {
    expect(
      sdkDerivedIdTypes([
        ['AWS::C::A', 'composite', ''],
        ['AWS::C::B', 'generated', ''],
        ['AWS::C::C', 'no-create-only', ''],
        ['AWS::C::D', 'minted', ''],
        ['AWS::C::E', 'name', ''],
        ['AWS::C::F', 'hook', ''],
      ])
    ).toEqual(['AWS::C::A', 'AWS::C::B', 'AWS::C::C']);
    expect([...SDK_DERIVED_ID_CLASSES].sort()).toEqual(['composite', 'generated', 'no-create-only']);
    // The real population: every derived-id single-identifier row is decided.
    const real = loadReport();
    expect(real.types.filter((r) => r.sdkDerivedId === true && r.status === 'gap')).toEqual([]);
    for (const t of REF_SDK_DERIVED_DISPOSITIONS.keys()) {
      expect(real.types.find((r) => r.resourceType === t)?.sdkDerivedId, t).toBe(true);
    }
  });

  it('refuses a type with dispositions in two maps', () => {
    const disposition = { kind: 'cfn-generated' as const, source: 'x' };
    expect(() =>
      mergedDispositions(new Map(), new Map([['AWS::C::T', disposition]]), new Map([['AWS::C::T', disposition]]))
    ).toThrow(/dispositions in more than one map: AWS::C::T/);
  });
});

describe('gen-ref-segment-coverage: single-identifier types whose Ref differs (issue #7286)', () => {
  const tiers = { tier1: [], tier2: ['AWS::B::Arn', 'AWS::B::Same', 'AWS::B::Gap', 'AWS::B::Plain', 'AWS::B::Pair'] };
  const snapshot = snapshotOf({
    'AWS::B::Arn': ['Name'],
    'AWS::B::Same': ['Id'],
    'AWS::B::Gap': ['Id'],
    'AWS::B::Plain': ['Id'],
    'AWS::B::Pair': ['P', 'C'],
  });
  const divergent = new Map<string, readonly string[]>([
    ['AWS::B::Arn', ['Arn']],
    ['AWS::B::Same', ['Name']],
    ['AWS::B::Gap', ['Name']],
    // A compound type keeps its #6612 row; the spec adds no second one.
    ['AWS::B::Pair', ['C']],
  ]);

  it('brings a divergent single-identifier type in, and a plain one stays out', () => {
    const report = buildReport({
      tiers,
      snapshot,
      mapped: new Map([['AWS::B::Arn', 'REF_RETURNS_ARN_FROM_STATE']]),
      dispositions: new Map([['AWS::B::Same', { kind: 'physical-id', source: 'measured' }]]),
      sdkCompoundIdTypes: [],
      refDivergentTypes: divergent,
    });
    const rows = Object.fromEntries(report.types.map((r) => [r.resourceType, r]));
    expect(Object.keys(rows).sort()).toEqual(['AWS::B::Arn', 'AWS::B::Gap', 'AWS::B::Pair', 'AWS::B::Same']);
    expect(rows['AWS::B::Arn']).toMatchObject({ status: 'mapped', specRefIdentifier: ['Arn'] });
    expect(rows['AWS::B::Same']).toMatchObject({ status: 'physical-id', specRefIdentifier: ['Name'] });
    expect(rows['AWS::B::Pair']!.specRefIdentifier).toBeUndefined();
    expect(findGaps(report)).toEqual(['AWS::B::Gap [Id]', 'AWS::B::Pair [P, C]']);
    expect(report.summary['physical-id']).toBe(1);
  });

  it('reads only a differing cfnRefIdentifier, and refuses a spec that yields too few', () => {
    const entities = Array.from({ length: MIN_REF_DIVERGENT_TYPES }, (_, i) => ({
      cloudFormationType: `AWS::C::T${i}`,
      primaryIdentifier: ['Id'],
      cfnRefIdentifier: ['Arn'],
    }));
    const equal = { cloudFormationType: 'AWS::C::Equal', primaryIdentifier: ['Id'], cfnRefIdentifier: ['Id'] };
    const none = { cloudFormationType: 'AWS::C::None', primaryIdentifier: ['Id'] };
    const read = refDivergentTypesOf([...entities, equal, none]);
    // Every cfnRefIdentifier is read (buildReport compares it with the
    // registry identifier); only the differing ones count toward the floor.
    expect(read.size).toBe(MIN_REF_DIVERGENT_TYPES + 1);
    expect(read.has('AWS::C::None')).toBe(false);
    expect(() => refDivergentTypesOf([...entities.slice(1), equal])).toThrow(/fewer than/);
  });

  it('compares with the registry identifier, not the spec one', () => {
    const report = buildReport({
      tiers: { tier1: [], tier2: ['AWS::D::RegistryName', 'AWS::D::SameAsRegistry'] },
      snapshot: snapshotOf({ 'AWS::D::RegistryName': ['Name'], 'AWS::D::SameAsRegistry': ['Id'] }),
      mapped: new Map(),
      dispositions: new Map(),
      sdkCompoundIdTypes: [],
      refDivergentTypes: new Map([
        ['AWS::D::RegistryName', ['Id']],
        ['AWS::D::SameAsRegistry', ['Id']],
      ]),
    });
    expect(findGaps(report)).toEqual(['AWS::D::RegistryName [Name]']);
  });

  it('refuses a type in both disposition maps, and a physical-id disposition on a compound row', () => {
    const disposition = { kind: 'physical-id' as const, source: 'x' };
    expect(() =>
      mergedDispositions(new Map([['AWS::E::T', disposition]]), new Map([['AWS::E::T', disposition]]))
    ).toThrow(/dispositions in more than one map: AWS::E::T/);
    const report = buildReport({
      tiers: { tier1: [], tier2: ['AWS::E::Pair'] },
      snapshot: snapshotOf({ 'AWS::E::Pair': ['P', 'C'] }),
      mapped: new Map(),
      dispositions: new Map([['AWS::E::Pair', disposition]]),
      sdkCompoundIdTypes: [],
    });
    expect(report.staleDispositions).toEqual(['AWS::E::Pair']);
  });

  it('on the real tree: the spec yields its population, and removing the job definition mapping is a gap', () => {
    const divergentReal = loadRefDivergentTypes();
    expect(divergentReal.size).toBeGreaterThanOrEqual(MIN_REF_DIVERGENT_TYPES);
    expect(divergentReal.get('AWS::Batch::JobDefinition')).toEqual(['JobDefinitionArn']);
    const coverage = JSON.parse(
      readFileSync(resolve(ROOT, 'docs/_generated/provider-coverage.json'), 'utf8')
    ) as { tier1: string[]; tier2: string[] };
    const snapshot = JSON.parse(readFileSync(IDENTIFIERS_FILE, 'utf8')) as IdentifierSnapshot;
    const removed = REF_VALUES.replace("  ['AWS::Batch::JobDefinition', ['JobDefinitionArn']],\n", '');
    expect(removed).not.toBe(REF_VALUES);
    const report = buildReport({
      tiers: coverage,
      snapshot,
      mapped: parseMappedTypes(removed),
      refDivergentTypes: divergentReal,
    });
    expect(findGaps(report)).toEqual(['AWS::Batch::JobDefinition [JobDefinitionName]']);
  });
});

describe('gen-ref-segment-coverage: parsing ref-values.ts', () => {
  it('finds every mapping table with entries (a reshape would yield an empty list)', () => {
    for (const table of MAPPING_TABLES) {
      expect(tableEntriesOf(REF_VALUES, table).length, table).toBeGreaterThan(0);
    }
    expect(tableEntriesOf(REF_VALUES, 'REF_RETURNS_SEGMENT_AFTER_PIPE').length).toBeGreaterThanOrEqual(25);
    expect(tableEntriesOf(REF_VALUES, 'REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE').length).toBeGreaterThanOrEqual(7);
  });

  it("reads cfnRefValueFromPhysicalId's per-type arms", () => {
    const mapped = parseMappedTypes(REF_VALUES);
    for (const t of ['AWS::Logs::LogStream', 'AWS::Glue::Table', 'AWS::WAFv2::WebACL', 'AWS::S3Tables::Namespace']) {
      expect(mapped.get(t), t).toBe('case');
    }
    expect(mapped.get('AWS::SSM::MaintenanceWindowTarget')).toBe('REF_RETURNS_SEGMENT_AFTER_PIPE');
    expect(mapped.get('AWS::Route53::RecordSetGroup')).toBe('REF_RETURNS_SEGMENT_AT_INDEX');
    expect(mapped.get('AWS::ApplicationAutoScaling::ScalingPolicy')).toBe('REF_FROM_PHYSICAL_ID_HELPERS');
  });

  it('counts an `if (resourceType === ...)` arm, never a comment mentioning one', () => {
    const src = [
      'export function cfnRefValueFromPhysicalId(resourceType: string) {',
      "  // resourceType === 'AWS::A::Comment' is only mentioned here",
      "  if (resourceType === 'AWS::A::Arm') {",
      '    return 1;',
      '  }',
      '  if (',
      "    resourceType === 'AWS::A::First' ||",
      "    resourceType === 'AWS::A::Second'",
      '  ) {',
      '    return 2;',
      '  }',
      '}',
      '',
    ].join('\n');
    expect([...parseMappedTypes(src).keys()].sort()).toEqual(['AWS::A::Arm', 'AWS::A::First', 'AWS::A::Second']);
  });

  it('a type removed from a table becomes a gap on the real tree', () => {
    const removed = REF_VALUES.replace("  'AWS::SSM::MaintenanceWindowTask',\n", '');
    expect(removed).not.toBe(REF_VALUES);
    const real = loadReport();
    const coverage = JSON.parse(
      readFileSync(resolve(ROOT, 'docs/_generated/provider-coverage.json'), 'utf8')
    ) as { tier1: string[]; tier2: string[] };
    const snapshot = JSON.parse(readFileSync(IDENTIFIERS_FILE, 'utf8')) as IdentifierSnapshot;
    const report = buildReport({ tiers: coverage, snapshot, mapped: parseMappedTypes(removed) });
    expect(findGaps(report)).toEqual(['AWS::SSM::MaintenanceWindowTask [WindowId, WindowTaskId]']);
    expect(findGaps(real)).toEqual([]);
  });
});

describe('gen-ref-segment-coverage: the committed tree', () => {
  const report = loadReport();

  it('has no gap, no stale disposition and a snapshot covering every tier type', () => {
    expect(findGaps(report)).toEqual([]);
    expect(report.staleDispositions).toEqual([]);
    expect(report.missingFromSnapshot).toEqual([]);
  });

  it('classifies a universe of the expected size (floors per bucket)', () => {
    expect(report.summary.types).toBeGreaterThanOrEqual(300);
    expect(report.summary.mapped).toBeGreaterThanOrEqual(50);
    expect(report.summary.compound).toBeGreaterThanOrEqual(80);
    expect(report.summary['no-ref']).toBeGreaterThanOrEqual(30);
  });

  it('brings the SDK compound-id types in although their schema identifier is one field', () => {
    for (const t of SDK_COMPOUND_ID_TYPES) {
      expect(report.types.some((r) => r.resourceType === t), t).toBe(true);
    }
  });

  it('brings the single-identifier types the spec lists in (floor), each decided', () => {
    const singles = report.types.filter((r) => r.specRefIdentifier !== undefined);
    expect(singles.length).toBeGreaterThanOrEqual(9);
    expect(singles.find((r) => r.resourceType === 'AWS::Batch::JobDefinition')?.status).toBe('mapped');
    expect(report.summary['physical-id']).toBeGreaterThanOrEqual(6);
  });

  it('gives every disposition a source', () => {
    for (const [t, disposition] of [
      ...REF_SEGMENT_DISPOSITIONS,
      ...REF_IDENTIFIER_DISPOSITIONS,
      ...REF_SDK_DERIVED_DISPOSITIONS,
    ]) {
      expect(disposition.source.length, t).toBeGreaterThan(5);
    }
  });

  it('matches the committed docs/_generated/ref-segment-coverage.json', () => {
    const committed = JSON.parse(
      readFileSync(resolve(ROOT, 'docs/_generated/ref-segment-coverage.json'), 'utf8')
    );
    expect(committed).toEqual(JSON.parse(JSON.stringify(report)));
  });
});

describe('gen-ref-segment-coverage: snapshot capture', () => {
  it('keeps the schema ORDER of the identifier (the committed fixtures sort it)', () => {
    const schema = JSON.stringify({ primaryIdentifier: ['/properties/WindowId', '/properties/A'] });
    expect(orderedPrimaryIdentifier(schema)).toEqual(['WindowId', 'A']);
  });

  it('records a type the bundle lacks as absent, never as an empty identifier', () => {
    const snap = buildSnapshot(
      { tier1: ['AWS::X::Y'], tier2: ['AWS::X::Z'] },
      new Map([['aws-x-z.json', JSON.stringify({ primaryIdentifier: ['/properties/B', '/properties/A'] })]]),
      (t) => t.toLowerCase().replace(/::/g, '-') + '.json',
      '2026-11-19'
    );
    expect(snap.primaryIdentifiers).toEqual({ 'AWS::X::Z': ['B', 'A'] });
    expect(snap.absentFromBundle).toEqual(['AWS::X::Y']);
    expect(JSON.parse(serializeSnapshot(snap))).toEqual(snap);
  });

  it('the committed snapshot round-trips through the serializer byte for byte', () => {
    const text = readFileSync(IDENTIFIERS_FILE, 'utf8');
    expect(serializeSnapshot(JSON.parse(text) as IdentifierSnapshot)).toBe(text);
  });

  it('captures each create handler verb, read-only ones dropped (#8105)', () => {
    const schema = (permissions: unknown): string => JSON.stringify({ handlers: { create: { permissions } } });
    expect(
      createHandlerVerbs(
        schema([
          'cognito-identity:SetIdentityPoolRoles',
          'iam:PassRole',
          'cognito-identity:GetIdentityPoolRoles',
          'cognito-identity:TagResource',
          'ec2:CreateTags',
          's3:PutBucketTagging',
          'rds:AddTagsToResource',
          'servicecatalog:CreateTagOption',
        ])
      )
    ).toEqual(['cognito-identity:Set', 'iam:Pass', 'servicecatalog:Create']);
    // HTTP-verb actions keep their case; a lowercase action is capitalised.
    expect(createHandlerVerbs(schema(['apigateway:POST', 'apigateway:GET', 'codestar-notifications:createNotificationRule', 'Bare']))).toEqual([
      'apigateway:POST',
      'codestar-notifications:Create',
    ]);
    // #8583: a leading wildcard may send any verb, so it stays as `namespace:*`; a trailing one keeps its verb.
    expect(
      createHandlerVerbs(schema(['glue:*', 's3:*Object', 'sqs:Create*', 'ec2:Describe*', 'lambda:Get*', 'events:*']))
    ).toEqual(['events:*', 'glue:*', 's3:*', 'sqs:Create']);
    expect(createHandlerVerbs(schema(['*', 'x:CreateY']))).toEqual(['*:*', 'x:Create']);
    expect(createHandlerVerbs(JSON.stringify({ handlers: {} }))).toBeUndefined();
    const snap = buildCreateVerbSnapshot(
      { tier1: ['AWS::X::Y'], tier2: ['AWS::X::Z', 'AWS::X::Gone'] },
      new Map([
        ['aws-x-y.json', schema(['x:PutThing'])],
        ['aws-x-z.json', JSON.stringify({})],
      ]),
      (t) => t.toLowerCase().replace(/::/g, '-') + '.json',
      '2026-12-12'
    );
    expect(snap.createVerbs).toEqual({ 'AWS::X::Y': ['x:Put'] });
    expect(JSON.parse(serializeCreateVerbSnapshot(snap))).toEqual(snap);
  });

  it('the committed create-verb capture round-trips byte for byte and covers the identifier snapshot (#8105)', () => {
    const text = readFileSync(CREATE_VERBS_FILE, 'utf8');
    const snap = JSON.parse(text) as CreateVerbSnapshot;
    expect(serializeCreateVerbSnapshot(snap)).toBe(text);
    // A literal floor, and the capture names nearly every type the identifier snapshot does.
    expect(Object.keys(snap.createVerbs).length).toBeGreaterThanOrEqual(1800);
    expect(snap.createVerbs['AWS::EC2::VPCDHCPOptionsAssociation']).toEqual(['ec2:Associate']);
    expect(snap.createVerbs['AWS::SecurityLake::DataLake']).toContain('glue:*');
  });

  it('captures each delete handler action whole, sorted and de-duplicated (#8172)', () => {
    const schema = (permissions: unknown): string => JSON.stringify({ handlers: { delete: { permissions } } });
    expect(
      deleteHandlerActions(schema(['iam:DeleteVirtualMFADevice', 'iam:DeactivateMFADevice', 'iam:DeactivateMFADevice', 'Bare', 7]))
    ).toEqual(['iam:DeactivateMFADevice', 'iam:DeleteVirtualMFADevice']);
    expect(deleteHandlerActions(schema([]))).toEqual([]);
    expect(deleteHandlerActions(JSON.stringify({ handlers: {} }))).toBeUndefined();
    const snap = buildDeleteActionSnapshot(
      { tier1: ['AWS::X::Y'], tier2: ['AWS::X::Z', 'AWS::X::Gone'] },
      new Map([
        ['aws-x-y.json', schema(['x:SetThing'])],
        ['aws-x-z.json', JSON.stringify({})],
      ]),
      (t) => t.toLowerCase().replace(/::/g, '-') + '.json',
      '2026-12-12'
    );
    expect(snap.deleteActions).toEqual({ 'AWS::X::Y': ['x:SetThing'] });
    expect(JSON.parse(serializeDeleteActionSnapshot(snap))).toEqual(snap);
  });

  it('the committed delete-action capture round-trips byte for byte and matches the create capture (#8172)', () => {
    const text = readFileSync(DELETE_ACTIONS_FILE, 'utf8');
    const snap = JSON.parse(text) as DeleteActionSnapshot;
    expect(serializeDeleteActionSnapshot(snap)).toBe(text);
    expect(Object.keys(snap.deleteActions).length).toBeGreaterThanOrEqual(1800);
    expect(snap.deleteActions['AWS::CloudFormation::HookTypeConfig']).toEqual(['cloudformation:SetTypeConfiguration']);
    // Captured from the same bundle as the create verbs, by the same refresh.
    const create = JSON.parse(readFileSync(CREATE_VERBS_FILE, 'utf8')) as CreateVerbSnapshot;
    expect(snap.generatedAt).toBe(create.generatedAt);
  });

  it('captures each create handler action whole, sorted and de-duplicated (#8241)', () => {
    const schema = (permissions: unknown): string => JSON.stringify({ handlers: { create: { permissions } } });
    expect(createHandlerActions(schema(['ssm:RegisterDefaultPatchBaseline', 'ssm:CreatePatchBaseline', 'ssm:CreatePatchBaseline', 'Bare', 7]))).toEqual([
      'ssm:CreatePatchBaseline',
      'ssm:RegisterDefaultPatchBaseline',
    ]);
    expect(createHandlerActions(JSON.stringify({ handlers: { delete: { permissions: ['x:DeleteY'] } } }))).toBeUndefined();
    const snap = buildCreateActionSnapshot(
      { tier1: ['AWS::X::Y'], tier2: ['AWS::X::Z', 'AWS::X::Gone'] },
      new Map([
        ['aws-x-y.json', schema(['x:CreateY', 'x:PutYPolicy'])],
        ['aws-x-z.json', JSON.stringify({})],
      ]),
      (t) => t.toLowerCase().replace(/::/g, '-') + '.json',
      '2026-12-12'
    );
    expect(snap.createActions).toEqual({ 'AWS::X::Y': ['x:CreateY', 'x:PutYPolicy'] });
    expect(JSON.parse(serializeCreateActionSnapshot(snap))).toEqual(snap);
  });

  it('the committed create-action capture round-trips and agrees with the create verb capture, type by type (#8241)', () => {
    const text = readFileSync(CREATE_ACTIONS_FILE, 'utf8');
    const snap = JSON.parse(text) as CreateActionSnapshot;
    expect(serializeCreateActionSnapshot(snap)).toBe(text);
    const verbs = JSON.parse(readFileSync(CREATE_VERBS_FILE, 'utf8')) as CreateVerbSnapshot;
    expect(snap.generatedAt).toBe(verbs.generatedAt);
    // The same types, and each type's verbs are what its full actions reduce to: one bundle, one refresh.
    expect(Object.keys(snap.createActions)).toEqual(Object.keys(verbs.createVerbs));
    for (const [type, actions] of Object.entries(snap.createActions)) {
      expect(createHandlerVerbs(JSON.stringify({ handlers: { create: { permissions: actions } } })), type).toEqual(
        verbs.createVerbs[type]
      );
    }
    expect(Object.keys(snap.createActions).length).toBeGreaterThanOrEqual(1800);
  });
});
