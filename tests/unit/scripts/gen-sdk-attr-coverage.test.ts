import { describe, it, expect } from 'vite-plus/test';
import {
  collectStoredAttributeKeys,
  collectStoredAttributeKeysByType,
  collectRefusedAttributes,
  parseFlatObjectAttributes,
  providerBundle,
  collectConstructAttributes,
  constructAttributeFiles,
  classifyType,
  buildReport,
  findGaps,
  renderMarkdown,
  GAP_REMEDY,
  loadAllFixtures,
  SDK_ATTR_ALLOW_LIST,
  type AllowListEntry,
} from '../../../scripts/gen-sdk-attr-coverage.js';
import { parseProviderSource } from '../../../scripts/gen-property-coverage.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bundle = (source: string): Parameters<typeof collectStoredAttributeKeysByType>[0] => [
  { path: 'p.ts', source, entry: true },
];
const keysByType = (source: string, types: string[]): Record<string, string[]> =>
  Object.fromEntries(
    [...collectStoredAttributeKeysByType(bundle(source), types)].map(([t, k]) => [
      t,
      [...k].filter((x) => /(Arn|ARN|Url|URL)$/.test(x)).sort(),
    ])
  );

describe('collectStoredAttributeKeysByType', () => {
  it('counts keys create / update reach, through helpers, but not an import()-only key', () => {
    const src = `
      class P {
        async create(logicalId, resourceType, props) {
          return { physicalId: 'x', attributes: this.buildAttributes() };
        }
        async update() { return { physicalId: 'x', attributes: { UpdatedArn: a } }; }
        buildAttributes() { return { HelperArn: a }; }
        async import() { return { physicalId: 'x', attributes: { ImportOnlyArn: a } }; }
        async getAttribute() { return { GetAttOnlyArn: a }; }
      }
    `;
    expect(keysByType(src, ['AWS::A::A'])).toEqual({ 'AWS::A::A': ['HelperArn', 'UpdatedArn'] });
  });

  it('credits each type only with its own switch clause / if branch', () => {
    const src = `
      class P {
        async create(logicalId, resourceType, props) {
          switch (resourceType) {
            case 'AWS::A::A':
              return { attributes: { AOnlyArn: a } };
            case 'AWS::B::B':
              return this.createB();
            default:
              return { attributes: { DefaultArn: a } };
          }
        }
        async update(logicalId, physicalId, resourceType) {
          if (resourceType === 'AWS::A::A') return { attributes: { AUpdateArn: a } };
          return { attributes: { NotAArn: a } };
        }
        createB() { return { attributes: { BOnlyArn: a } }; }
      }
    `;
    expect(keysByType(src, ['AWS::A::A', 'AWS::B::B', 'AWS::C::C'])).toEqual({
      // `NotAArn` under `AWS::A::A` is an accepted over-credit: code after an `if` counts as the
      // parent's, which can hide a gap but never invent one.
      'AWS::A::A': ['AOnlyArn', 'AUpdateArn', 'NotAArn'],
      'AWS::B::B': ['BOnlyArn', 'NotAArn'],
      'AWS::C::C': ['DefaultArn', 'NotAArn'],
    });
  });

  it("does not narrow on another record's resourceType", () => {
    const src = `
      class P {
        async create(logicalId, resourceType, props) {
          for (const record of others) {
            if (record.resourceType === 'AWS::Other::Thing') continue;
            if (record.resourceType !== 'AWS::Other::Thing') { detach(record); }
          }
          switch (record.resourceType) {
            case 'AWS::Other::Thing':
              return { attributes: { SwitchArn: a } };
          }
          if (ref.resourceType === 'AWS::Other::Thing') return { attributes: { GuardedArn: a } };
          return { attributes: { AfterArn: a } };
        }
      }
    `;
    expect(keysByType(src, ['AWS::A::A'])).toEqual({
      'AWS::A::A': ['AfterArn', 'GuardedArn', 'SwitchArn'],
    });
  });

  it("follows a companion file's exported create and a .call(this) helper", () => {
    const files = [
      { path: 'p.ts', source: 'class P { create(...a) { return create.call(this, ...a); } }', entry: true },
      {
        path: 'p/create.ts',
        source: 'export async function create() { return { attributes: built.call(this) }; }',
        entry: true,
      },
      { path: 'helpers.ts', source: 'export function built() { return { BuiltArn: a }; }', entry: false },
      { path: 'other.ts', source: 'export function create() { return { OtherArn: a }; }', entry: false },
    ];
    const keys = collectStoredAttributeKeysByType(files, ['AWS::A::A']).get('AWS::A::A')!;
    expect(keys.has('BuiltArn')).toBe(true);
    // `OtherArn` is true on purpose: the function is named `create`, so the name match
    // over-credits it.
    expect(keys.has('OtherArn')).toBe(true);
    const noEntry = collectStoredAttributeKeysByType([files[2]!, files[3]!], ['AWS::A::A']);
    expect([...noEntry.get('AWS::A::A')!]).toEqual([]);
  });

  it('builds a bundle from the provider, its companions and their provisioning imports', () => {
    const repo = join(import.meta.dirname, '../../..');
    const files = providerBundle(join(repo, 'src/provisioning/providers/logs-loggroup-provider.ts'));
    const rel = files.map((f) => f.path.slice(repo.length + 1));
    expect(rel).toContain('src/provisioning/providers/logs-loggroup/create.ts');
    expect(files.find((f) => f.path.endsWith('logs-loggroup/create.ts'))?.entry).toBe(true);
    expect(rel.every((p) => p.startsWith('src/provisioning/'))).toBe(true);
    expect(files.some((f) => !f.entry)).toBe(true);
  });
});

describe('collectRefusedAttributes (per type, #8017)', () => {
  const fixture = { resourceType: 'AWS::B::B', readOnlyProperties: ['Shared', 'Endpoint'], primaryIdentifier: [] };
  it('does not let another type’s arm or a name elsewhere vouch for this type', () => {
    const refused = collectRefusedAttributes(
      [fixture],
      new Set(['AWS::B::B']),
      new Map(),
      new Map([['AWS::A::A', new Set(['Shared'])]]),
      new Set()
    );
    expect(refused).toEqual([{ resourceType: 'AWS::B::B', attributes: ['Endpoint', 'Shared'] }]);
  });

  it('serves an object the resolver assembles from members the provider stores', () => {
    const flat = parseFlatObjectAttributes(
      "const FLAT_OBJECT_MEMBERS = { 'AWS::B::B': { Endpoint: { required: ['Address'] } } };"
    );
    expect([...flat.get('AWS::B::B')!]).toEqual(['Endpoint']);
    const refused = collectRefusedAttributes(
      [fixture],
      new Set(['AWS::B::B']),
      new Map([['AWS::B::B', new Set(['Endpoint.Address'])]]),
      new Map([['AWS::B::B', new Set(['Shared'])]]),
      new Set(),
      flat
    );
    expect(refused).toEqual([]);
    expect(
      collectRefusedAttributes([fixture], new Set(['AWS::B::B']), new Map(), new Map(), new Set(), flat)
    ).toEqual([{ resourceType: 'AWS::B::B', attributes: ['Endpoint', 'Shared'] }]);
  });

  it('throws when the flat-object table is gone', () => {
    expect(() => parseFlatObjectAttributes('const X = {};')).toThrow(/FLAT_OBJECT_MEMBERS/);
  });
});

const CACHED_ARN_PAIRS = [
  ['AWS::RDS::DBSubnetGroup', 'DBSubnetGroupArn'],
  ['AWS::SSM::Parameter', 'Arn'],
  ['AWS::ApiGatewayV2::Api', 'ExecuteApiArn'],
  ['AWS::AppSync::GraphQLApi', 'Arn'],
  ['AWS::SNS::Subscription', 'Arn'],
] as const;

describe('collectStoredAttributeKeys', () => {
  it('collects object-literal keys, shorthand, and element-access assignment keys', () => {
    const src = `
      class P {
        create() {
          const attributes: Record<string, unknown> = { AgentRuntimeArn: x, 'AgentRuntimeId': y };
          attributes['AgentRuntimeVersion'] = z;
          const shorthand = { Status };
          return { physicalId: id, attributes };
        }
      }
    `;
    const keys = collectStoredAttributeKeys(src);
    expect(keys.has('AgentRuntimeArn')).toBe(true);
    expect(keys.has('AgentRuntimeId')).toBe(true);
    expect(keys.has('AgentRuntimeVersion')).toBe(true);
    expect(keys.has('Status')).toBe(true);
  });

  it('does NOT collect a `case` label / comparison literal (the #1179 precision)', () => {
    const src = `
      class P {
        create() { return { physicalId: id, attributes: { Arn: arn } }; }
        getAttribute(_id, _t, name) {
          if (name === 'AgentRuntimeArn') return this.fetchArn();
          switch (name) { case 'OtherArn': return 1; }
        }
      }
    `;
    const keys = collectStoredAttributeKeys(src);
    expect(keys.has('Arn')).toBe(true);
    expect(keys.has('AgentRuntimeArn')).toBe(false);
    expect(keys.has('OtherArn')).toBe(false);
  });

  it('ignores camelCase SDK-input keys (they never collide with PascalCase CFn ARN names)', () => {
    const src = `class P { create() { const input = {}; input['agentRuntimeName'] = n; return { attributes: {} }; } }`;
    const keys = collectStoredAttributeKeys(src);
    expect(keys.has('agentRuntimeName')).toBe(true);
    expect([...keys].some((k) => k.endsWith('Arn'))).toBe(false);
  });
});

const attrsOf = (src: string): Record<string, string[]> =>
  Object.fromEntries(
    [...collectConstructAttributes(src)].map(([t, a]) => [t, [...a].sort((x, y) => x.localeCompare(y))])
  );

describe('collectConstructAttributes', () => {
  it('credits the case labels of the type block, not the other methods', () => {
    const src = `
      class R {
        private async constructAttribute(resource, attributeName) {
          if (resourceType === 'AWS::EC2::Instance') {
            switch (attributeName) {
              case 'PublicIp':
                return this.ip();
              default:
                return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
            }
          }
        }
        private other(attributeName) {
          if (resourceType === 'AWS::S3::Bucket') {
            switch (attributeName) { case 'Arn': return 'x'; }
          }
        }
      }
    `;
    expect(attrsOf(src)).toEqual({ 'AWS::EC2::Instance': ['PublicIp'] });
  });

  it('does not credit an attribute that only reaches the default: fallback', () => {
    const src = `
      export async function constructAttributeForComputeTypes(resolver, attributeName) {
        if (resourceType === 'AWS::Logs::LogGroup') {
          switch (attributeName) {
            case 'Arn':
              return 'arn:...:*';
            case 'Alias':
            default:
              return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
            case 'Other':
              return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
          }
        }
        return NOT_CONSTRUCTED;
      }
    `;
    expect(attrsOf(src)).toEqual({ 'AWS::Logs::LogGroup': ['Arn'] });
  });

  it('credits fall-through labels sharing a body, and every type of a type group', () => {
    const src = `
      export async function constructAttributeForAppTypes(resolver, attributeName) {
        if (resourceType === 'AWS::RDS::DBInstance' || resourceType === 'AWS::DocDB::DBInstance') {
          switch (attributeName) {
            case 'DBInstanceArn':
            case 'Arn':
              return 'arn';
            case 'DbiResourceId':
              if (resourceType !== 'AWS::RDS::DBInstance') break;
              return readDbi();
          }
          return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
        }
      }
    `;
    expect(attrsOf(src)).toEqual({
      'AWS::RDS::DBInstance': ['Arn', 'DBInstanceArn', 'DbiResourceId'],
      'AWS::DocDB::DBInstance': ['Arn', 'DBInstanceArn'],
    });
  });

  it('narrows a shared-block case by an === type check, crediting or dropping that type', () => {
    const src = `
      export async function constructAttributeForAppTypes(resolver, attributeName) {
        if (resourceType === 'AWS::B::B' || resourceType === 'AWS::C::C' || resourceType === 'AWS::D::D') {
          switch (attributeName) {
            case 'OnlyBArn':
              if (resourceType === 'AWS::B::B') return 'arn';
              return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
            case 'NotCArn': {
              if (resourceType === 'AWS::C::C') {
                refuseUndefinedAttribute(resolver, { logicalId });
              }
              return readLive();
            }
          }
        }
      }
    `;
    expect(attrsOf(src)).toEqual({
      'AWS::B::B': ['NotCArn', 'OnlyBArn'],
      'AWS::D::D': ['NotCArn'],
    });
  });

  it('does not credit a case that only refuses, heals, throws or falls back, block-wrapped or not', () => {
    const src = `
      export async function constructAttributeForCoreTypes(resolver, attributeName) {
        if (resourceType === 'AWS::E::E') {
          switch (attributeName) {
            case 'BlockFallbackArn': {
              return guardedPhysicalIdFallback(resolver, logicalId, attributeName);
            }
            case 'RefuseArn':
              healBeforeConstructing(resolver, context);
              refuseUnconstructibleAttribute(resolver, { logicalId });
              break;
            case 'UndefinedArn':
              return refuseUndefinedAttribute(resolver, { logicalId });
            case 'ThrowArn': {
              throw new Error('no');
            }
            case 'BuiltArn': {
              return 'arn:built';
            }
          }
        }
      }
    `;
    expect(attrsOf(src)).toEqual({ 'AWS::E::E': ['BuiltArn'] });
  });

  it('does not credit a label grouped with default:, even over a value-producing body', () => {
    const src = `
      export async function constructAttributeForCoreTypes(resolver, attributeName) {
        if (resourceType === 'AWS::F::F') {
          switch (attributeName) {
            case 'Arn':
              return 'arn';
            case 'GroupedArn':
            default:
              return physicalId;
          }
        }
      }
    `;
    expect(attrsOf(src)).toEqual({ 'AWS::F::F': ['Arn'] });
  });

  it('credits attributeName === comparisons in the type condition or inside its block', () => {
    const src = `
      export async function constructAttribute(resolver, attributeName) {
        if (resourceType === 'AWS::AutoScaling::AutoScalingGroup' && attributeName === 'AutoScalingGroupARN') {
          return recorded;
        }
        if (resourceType === 'AWS::Connect::Instance') {
          if (attributeName === 'Arn') return physicalId;
          return attributeName === 'Id' ? a : b;
        }
        if (attributeName === 'Loose') return 'no type in context';
      }
    `;
    expect(attrsOf(src)).toEqual({
      'AWS::AutoScaling::AutoScalingGroup': ['AutoScalingGroupARN'],
      'AWS::Connect::Instance': ['Arn', 'Id'],
    });
  });

  it('returns an empty map when there is no constructAttribute method', () => {
    expect(collectConstructAttributes('class X { foo() {} }').size).toBe(0);
  });
});

describe('classifyType', () => {
  const EMPTY = new Map<string, AllowListEntry>();

  it('flags an Arn readOnly that is neither cached nor constructAttribute-covered (the #1179 gap)', () => {
    const c = classifyType(
      'AWS::BedrockAgentCore::Runtime',
      ['AgentRuntimeArn', 'Status'],
      new Set(['Arn', 'AgentRuntimeId']),
      new Map(),
      EMPTY
    );
    expect(c.bucket).toBe('gap');
    expect(c.gaps).toEqual(['AgentRuntimeArn']);
  });

  it('marks cached when the provider records the ARN under its CFn name', () => {
    const c = classifyType(
      'AWS::BedrockAgentCore::Runtime',
      ['AgentRuntimeArn'],
      new Set(['AgentRuntimeArn']),
      new Map(),
      EMPTY
    );
    expect(c.bucket).toBe('covered');
    expect(c.arnAttributes[0].status).toBe('cached');
  });

  it('marks construct-attribute when the resolver has an arm for the attribute', () => {
    const c = classifyType(
      'AWS::Foo::Bar',
      ['FooArn'],
      new Set(),
      new Map([['AWS::Foo::Bar', new Set(['FooArn'])]]),
      EMPTY
    );
    expect(c.bucket).toBe('covered');
    expect(c.arnAttributes[0].status).toBe('construct-attribute');
  });

  it('flags an Arn the type handler has no arm for, although it handles the type', () => {
    const c = classifyType(
      'AWS::Logs::LogGroup',
      ['Arn', 'LogGroupArn'],
      new Set(),
      new Map([['AWS::Logs::LogGroup', new Set(['Arn'])]]),
      EMPTY
    );
    expect(c.bucket).toBe('gap');
    expect(c.gaps).toEqual(['LogGroupArn']);
    expect(c.arnAttributes.find((a) => a.name === 'Arn')?.status).toBe('construct-attribute');
  });

  it('respects the allow-list', () => {
    const allow = new Map<string, AllowListEntry>([
      ['AWS::SNS::Subscription', { attributes: ['Arn'], rationale: 'Arn == physicalId' }],
    ]);
    const c = classifyType('AWS::SNS::Subscription', ['Arn'], new Set(), new Map(), allow);
    expect(c.bucket).toBe('covered');
    expect(c.arnAttributes[0].status).toBe('allow-listed');
  });

  it('classifies a type with only non-ARN/URL readOnly attributes as no-arn-attr', () => {
    const c = classifyType('AWS::Foo::Bar', ['Id', 'Status'], new Set(), new Map(), EMPTY);
    expect(c.bucket).toBe('no-arn-attr');
  });

  it('treats a *Url attribute the same as *Arn', () => {
    const c = classifyType('AWS::Foo::Bar', ['ServiceUrl'], new Set(), new Map(), EMPTY);
    expect(c.bucket).toBe('gap');
    expect(c.gaps).toEqual(['ServiceUrl']);
  });

  it('flags an upper-case *ARN readOnly that is not cached', () => {
    const c = classifyType(
      'AWS::AutoScaling::AutoScalingGroup',
      ['AutoScalingGroupARN'],
      new Set(),
      new Map(),
      EMPTY
    );
    expect(c.bucket).toBe('gap');
    expect(c.gaps).toEqual(['AutoScalingGroupARN']);
  });

  it('flags an upper-case *URL readOnly that is not cached', () => {
    const c = classifyType('AWS::Foo::Bar', ['QueueURL'], new Set(), new Map(), EMPTY);
    expect(c.bucket).toBe('gap');
    expect(c.gaps).toEqual(['QueueURL']);
  });

  it('marks an upper-case *ARN readOnly covered once the provider caches it', () => {
    const c = classifyType(
      'AWS::AutoScaling::AutoScalingGroup',
      ['AutoScalingGroupARN'],
      new Set(['AutoScalingGroupARN']),
      new Map(),
      EMPTY
    );
    expect(c.bucket).toBe('covered');
    expect(c.arnAttributes[0].status).toBe('cached');
  });
});

describe('buildReport / findGaps', () => {
  it('only classifies SDK-backed types and surfaces gaps', () => {
    const fixtures = [
      { resourceType: 'AWS::Sdk::Ok', readOnlyProperties: ['ThingArn'] },
      { resourceType: 'AWS::Sdk::Gap', readOnlyProperties: ['ThingArn'] },
      { resourceType: 'AWS::Cc::Only', readOnlyProperties: ['ThingArn'] },
    ];
    const report = buildReport(
      fixtures,
      new Set(['AWS::Sdk::Ok', 'AWS::Sdk::Gap']),
      new Map([['AWS::Sdk::Ok', new Set(['ThingArn'])]]),
      new Map()
    );
    expect(report.summary.classifiedCount).toBe(2);
    const gaps = findGaps(report);
    expect(gaps.map((g) => g.resourceType)).toEqual(['AWS::Sdk::Gap']);
  });

  it('audits an ARN the FIXTURE names as its primaryIdentifier (issue 3324)', () => {
    // Must go through loadAllFixtures + buildReport: classifyType cannot express a fixture's
    // primaryIdentifier.
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-sdk-attr-pid-'));
    try {
      writeFileSync(
        join(dir, 'AWS-Sdk-IdIsArn.json'),
        JSON.stringify({
          resourceType: 'AWS::Sdk::IdIsArn',
          readOnlyProperties: ['ThingArn'],
          primaryIdentifier: ['ThingArn'],
        })
      );
      const report = buildReport(
        loadAllFixtures(dir),
        new Set(['AWS::Sdk::IdIsArn']),
        new Map(),
        new Map()
      );
      const classified = report.types.find((t) => t.resourceType === 'AWS::Sdk::IdIsArn');
      expect(classified?.arnAttributes.map((a) => a.name)).toEqual(['ThingArn']);
      expect(classified?.bucket).toBe('gap');
      expect(findGaps(report).map((g) => g.resourceType)).toEqual(['AWS::Sdk::IdIsArn']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderMarkdown', () => {
  it('prints the shared remedy in the gap section (the surface a real gap shows)', () => {
    const report = buildReport(
      [{ resourceType: 'AWS::Sdk::Gap', readOnlyProperties: ['ThingArn'] }],
      new Set(['AWS::Sdk::Gap']),
      new Map(),
      new Map()
    );
    const md = renderMarkdown(report);
    // Scoped to the gap section: the full-classification table further down also names the type.
    const start = md.indexOf('## Latent gaps');
    expect(start, 'the gap section no longer renders for a report WITH a gap').toBeGreaterThan(0);
    const next = md.indexOf('\n## ', start + 1);
    const section = md.slice(start, next === -1 ? undefined : next);
    expect(section).toContain('`AWS::Sdk::Gap`');
    expect(section).toContain('`ThingArn`');
    expect(section).toContain(GAP_REMEDY.replace(/\n/g, ' '));
    expect(section).not.toContain('\n' + GAP_REMEDY.split('\n')[1]);
  });
});

describe('real repo coverage (regression floor)', () => {
  const repoRoot = join(import.meta.dirname, '../../..');

  // Reading every fixture and provider can exceed the 5 s default on a loaded machine.
  const REAL_REPO_TIMEOUT_MS = 60_000;

  it('classifies a substantial number of SDK-backed types with an Arn/Url attribute', () => {
    const fixtures = loadAllFixtures(join(repoRoot, 'tests/fixtures/cfn-schemas'));
    const providersDir = join(repoRoot, 'src/provisioning/providers');
    const sdkBacked = new Set<string>();
    const cached = new Map<string, Set<string>>();
    for (const file of readdirSync(providersDir)) {
      if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
      const src = readFileSync(join(providersDir, file), 'utf8');
      const parsed = parseProviderSource(src, file);
      if (parsed.handled.size === 0) continue;
      const byType = collectStoredAttributeKeysByType(providerBundle(join(providersDir, file)), [
        ...parsed.handled.keys(),
      ]);
      for (const [type, keys] of byType) {
        sdkBacked.add(type);
        const t = cached.get(type) ?? new Set<string>();
        for (const k of keys) t.add(k);
        cached.set(type, t);
      }
    }
    const ctorAttrs = new Map<string, Set<string>>();
    const ctorFiles = constructAttributeFiles(join(repoRoot, 'src/deployment/intrinsic-resolver'));
    expect(ctorFiles.length).toBeGreaterThanOrEqual(4);
    for (const file of ctorFiles) {
      for (const [type, attrs] of collectConstructAttributes(readFileSync(file, 'utf8'))) {
        const set = ctorAttrs.get(type) ?? new Set<string>();
        for (const a of attrs) set.add(a);
        ctorAttrs.set(type, set);
      }
    }
    expect(ctorAttrs.size).toBeGreaterThan(40);
    expect([...(ctorAttrs.get('AWS::Logs::LogGroup') ?? [])].sort()).toEqual(['Arn', 'LogGroupArn']);
    const report = buildReport(fixtures, sdkBacked, cached, ctorAttrs);

    expect(report.summary.classifiedCount).toBeGreaterThan(100);
    const withArn = report.types.filter((t) => t.arnAttributes.length > 0);
    expect(withArn.length).toBeGreaterThan(30);
    expect(findGaps(report)).toEqual([]);

    // Vacuous while the allow list is empty, but it is the only stale-entry detection.
    for (const [resourceType, entry] of SDK_ATTR_ALLOW_LIST) {
      const classified = report.types.find((t) => t.resourceType === resourceType);
      expect(classified, `allow-list entry for ${resourceType} classifies nothing`).toBeDefined();
      for (const attr of entry.attributes) {
        const found = classified!.arnAttributes.find((a) => a.name === attr);
        expect(
          found?.status,
          `${resourceType}.${attr} no longer needs its allow-list entry — delete it`
        ).toBe('allow-listed');
      }
    }

    // Require `cached`, not just "not a gap": a new allow-list entry or a deleted matrix row must
    // fail.
    for (const [resourceType, attr] of CACHED_ARN_PAIRS) {
      const classified = report.types.find((t) => t.resourceType === resourceType);
      expect(classified, `${resourceType} classifies nothing`).toBeDefined();
      const found = classified!.arnAttributes.find((a) => a.name === attr);
      expect(
        found?.status,
        `${resourceType}.${attr} must be CACHED by its provider — not allow-listed, and not dropped from the matrix`
      ).toBe('cached');
    }
  }, REAL_REPO_TIMEOUT_MS);

  it('carries no KNOWN GAP entries — the issue-1824 pair was fixed, not carved out', () => {
    const knownGapTypes = [...SDK_ATTR_ALLOW_LIST]
      .filter(([, e]) => e.knownGap === true)
      .map(([t]) => t);

    expect(knownGapTypes).toEqual([]);

  });

  it('is EMPTY, and AWS::SNS::Subscription is not in it (issues 3324 / 3329)', () => {
    expect([...SDK_ATTR_ALLOW_LIST.keys()]).toEqual([]);
  });

  it('does NOT allow-list AWS::Lambda::EventSourceMapping (the #1190 gap was fixed by caching the ARN)', () => {
    expect(SDK_ATTR_ALLOW_LIST.has('AWS::Lambda::EventSourceMapping')).toBe(false);
  });
});
