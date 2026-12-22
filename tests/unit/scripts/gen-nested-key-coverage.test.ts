import { afterAll, describe, it, expect, vi } from 'vite-plus/test';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  NESTED_KEY_ALLOW_LIST,
  NESTED_KEY_TARGETS,
  REVERSE_MAP_FUNCTION_PREFIXES,
  allowKey,
  buildReport,
  classifyTargetShapes,
  collectSdkInterfaces,
  collectSdkMemberNames,
  collectStringLiterals,
  collectWriteEvidence,
  countExpandingHandoffPoints,
  expandLiteralSegments,
  findDivergences,
  findStaleAllowListEntries,
  findStaleSegmentRenames,
  isHandoffCovered,
  loadReport,
  lowerFirst,
  nestedKeyPathsForTarget,
  reachableSdkMemberNames,
  rebaseRelativeImports,
  inputReachableInterfaces,
  resolveDefinitionInterface,
  wholeDeliveredPathsFor,
  wrapperInterfaceNames,
  type NestedKeyCoverageReport,
  type NestedKeyPath,
  type NestedKeyTarget,
  type ProviderWriteEvidence,
  type SdkMemberType,
  type TargetReport,
} from '../../../scripts/gen-nested-key-coverage.ts';
import {
  extractDefinitionRequired,
  extractDefinitionShapes,
  extractNestedPropertyNames,
  extractNestedPropertyPaths,
} from '../../../scripts/refresh-cfn-schemas.mjs';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { companionFiles } from '../../../scripts/provider-companion-files.js';

// Cases parse the whole providers tree with the TS compiler: seconds each locally and about 3x
// that on CI, so the default 5 s timeout is too short.
vi.setConfig({ testTimeout: CONTENDED_CASE_TIMEOUT_MS });

const repoRoot = process.cwd();
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
/** Cached once per file, so readers must not mutate it. */
let realReport: NestedKeyCoverageReport | undefined;
const loadRealReport = (): NestedKeyCoverageReport => (realReport ??= loadReport());
const providerWithCompanions = (file: string): string =>
  [join(PROVIDERS_DIR, file), ...companionFiles(join(PROVIDERS_DIR, file))]
    .map((path) => rebaseRelativeImports(readFileSync(path, 'utf8'), path, PROVIDERS_DIR))
    .join('\n');

const exactTarget: NestedKeyTarget = {
  resourceType: 'AWS::Fake::Thing',
  providerFile: 'fake-provider.ts',
  sdkClientPackage: '@aws-sdk/client-fake',
  keyStyle: 'exact',
  minNestedKeys: 0,
};

const keyPaths = (topLevelProperty: string, ...chains: string[]): NestedKeyPath[] =>
  chains.map((chain) => {
    const segments = [topLevelProperty, ...chain.split('.')];
    return {
      topLevelProperty,
      key: segments[segments.length - 1]!,
      path: segments.join('.'),
      segments,
    };
  });

const writeEvidence = (
  scopes: Record<string, readonly string[]>,
  handoffScopes: readonly string[] = []
): ProviderWriteEvidence => ({
  scopes: new Map(Object.entries(scopes).map(([k, v]) => [k, new Set(v)])),
  handoffScopes: new Set(handoffScopes),
});

const CASE_CONVERT_SOURCE = readFileSync(
  join(PROVIDERS_DIR, 'agentcore-case-convert.ts'),
  'utf8'
);
const resolveCaseConvert = (specifier: string): string | undefined =>
  specifier === './agentcore-case-convert.js' ? CASE_CONVERT_SOURCE : undefined;

const allHandoffPoints = (evidence: ProviderWriteEvidence): Set<string> =>
  new Set([...evidence.handoffScopes].map((p) => p.slice(p.lastIndexOf('.') + 1)));

const writtenNames = (evidence: ProviderWriteEvidence): Set<string> =>
  new Set([...evidence.scopes.keys()].map((p) => p.slice(p.lastIndexOf('.') + 1)));

const targetReport = (overrides: Partial<TargetReport> = {}): TargetReport => ({
  resourceType: exactTarget.resourceType,
  providerFile: exactTarget.providerFile,
  sdkClientPackage: exactTarget.sdkClientPackage,
  keyStyle: exactTarget.keyStyle,
  nestedKeyCount: 0,
  wholeDeliveredPaths: [],
  shapeEntries: [],
  shapeCleanCount: 0,
  unmatchedDefinitions: [],
  usedSegmentRenames: [],
  ...overrides,
});

describe('collectWriteEvidence (synthetic)', () => {
  it('scopes a write to the members beneath the value it is written with (#1448)', () => {
    const evidence = collectWriteEvidence(`
      const sdk = {
        serviceRole: p['ServiceRole'],
        buildBatchConfig: { serviceRole: p['Inner'], batchReportMode: 1 },
      };
    `);
    const { scopes } = evidence;
    expect(writtenNames(evidence).has('serviceRole')).toBe(true);
    expect([...(scopes.get('buildBatchConfig') ?? [])].sort()).toEqual([
      'batchReportMode',
      'serviceRole',
    ]);
    expect(scopes.get('serviceRole')?.size ?? 0).toBe(0);
  });

  it('resolves a scope through a const binding, a call and a .map callback', () => {
    const { scopes } = collectWriteEvidence(`
      class P {
        build() { return { type: 'X', location: 'Y' }; }
        map(p) {
          const cache = { modes: p['Modes'] };
          return {
            source: this.build(),
            cache,
            tags: p['Tags'].map((t) => ({ key: t.Key, value: t.Value })),
          };
        }
      }
    `);
    expect([...(scopes.get('source') ?? [])].sort()).toEqual(['location', 'type']);
    expect([...(scopes.get('cache') ?? [])].sort()).toEqual(['modes']);
    expect([...(scopes.get('tags') ?? [])].sort()).toEqual(['key', 'value']);
  });

  it('resolves both arms of a conditional / ?? and merges a spread', () => {
    const { scopes } = collectWriteEvidence(`
      const sdk = {
        auth: flag ? { type: 1 } : { resource: 2 },
        env: base ?? { image: 3 },
        merged: { ...{ inner: 4 }, own: 5 },
      };
    `);
    expect([...(scopes.get('auth') ?? [])].sort()).toEqual(['resource', 'type']);
    expect([...(scopes.get('env') ?? [])].sort()).toEqual(['image']);
    expect([...(scopes.get('merged') ?? [])].sort()).toEqual(['inner', 'own']);
  });

  it('records a nested member at its OWN path, not flattened into the ancestor (#1464)', () => {
    const { scopes } = collectWriteEvidence(`
      const sdk = { buildBatchConfig: { restrictions: { computeTypesAllowed: [] } } };
    `);
    expect([...(scopes.get('buildBatchConfig') ?? [])]).toEqual(['restrictions']);
    expect([...(scopes.get('buildBatchConfig.restrictions') ?? [])]).toEqual([
      'computeTypesAllowed',
    ]);
  });

  it('keeps two same-named members at DIFFERENT depths apart (#1464)', () => {
    const { scopes } = collectWriteEvidence(`
      const sdk = {
        environment: {
          type: p['Type'],
          environmentVariables: vars.map((v) => ({ name: v.Name, type: v.Type })),
        },
      };
    `);
    expect([...(scopes.get('environment') ?? [])].sort()).toEqual([
      'environmentVariables',
      'type',
    ]);
    expect([...(scopes.get('environment.environmentVariables') ?? [])].sort()).toEqual([
      'name',
      'type',
    ]);
  });

  it('a purely NESTED write opens no root scope of its own (#1464, bound 2 closed)', () => {
    const { scopes } = collectWriteEvidence(`
      class P {
        c() { return { logsConfig: { cloudWatchLogs: { groupName: 3 } } }; }
      }
    `);
    expect(scopes.has('cloudWatchLogs')).toBe(false);
    expect([...(scopes.get('logsConfig.cloudWatchLogs') ?? [])]).toEqual(['groupName']);
  });

  it('peels `await` off a resolved value', () => {
    const { scopes } = collectWriteEvidence(`
      class P {
        async build() { return { type: 1, location: 2 }; }
        async map() { return { source: await this.build() }; }
      }
    `);
    expect([...(scopes.get('source') ?? [])].sort()).toEqual(['location', 'type']);
  });

  it('climbs OUT to an enclosing scope for a binding, but not into sibling functions', () => {
    const { scopes } = collectWriteEvidence(`
      const DEFAULTS = { alpha: 1 };
      class P {
        other() { const cfg = { fromSibling: 1 }; return cfg; }
        map(cfg) { return { environment: DEFAULTS, cache: cfg }; }
      }
    `);
    expect([...(scopes.get('environment') ?? [])].sort()).toEqual(['alpha']);
    expect([...(scopes.get('cache') ?? [])]).toEqual([]);
  });

  it('does NOT resolve a same-named method on an UNRELATED receiver', () => {
    const source = `
      class P {
        mapSource(s) { return { type: 1, location: 2 }; }
        own() { return { source: this.mapSource(s) }; }
        foreign() { return { artifacts: client.mapSource(s) }; }
      }
    `;
    const { scopes } = collectWriteEvidence(source);
    expect([...(scopes.get('source') ?? [])].sort()).toEqual(['location', 'type']);
    expect([...(scopes.get('artifacts') ?? [])]).toEqual([]);
  });

  it('resolves filter / find / concat through the RECEIVER, not the predicate', () => {
    const { scopes } = collectWriteEvidence(`
      const pool = [{ alpha: 1 }];
      const extra = [{ beta: 2 }];
      const sdk = {
        picked: pool.find((x) => x.alpha === 1),
        kept: pool.filter((x) => Boolean(x)),
        joined: pool.concat(extra),
      };
    `);
    expect([...(scopes.get('picked') ?? [])].sort()).toEqual(['alpha']);
    expect([...(scopes.get('kept') ?? [])].sort()).toEqual(['alpha']);
    expect([...(scopes.get('joined') ?? [])].sort()).toEqual(['alpha', 'beta']);
  });

  it('counts compound assignment operators as writes (#1448 comment item 1)', () => {
    const written = writtenNames(collectWriteEvidence(`
      sdk.batchReportMode ??= 'REPORT_AGGREGATED_BATCH';
      sdk.timeoutInMins ||= 60;
      sdk['combineArtifacts'] &&= true;
      sdk.queuedTimeoutInMinutes += 1;
    `));
    expect([...written].sort()).toEqual([
      'batchReportMode',
      'combineArtifacts',
      'queuedTimeoutInMinutes',
      'timeoutInMins',
    ]);
  });

  it('recognizes Object.defineProperty WITHOUT crediting the descriptor keys', () => {
    const evidence = collectWriteEvidence(`
      Object.defineProperty(sdk, 'batchReportMode', {
        value: { serviceRole: 1 },
        writable: true,
        enumerable: true,
      });
    `);
    const written = writtenNames(evidence);
    const { scopes } = evidence;
    expect(written.has('batchReportMode')).toBe(true);
    expect(written.has('value')).toBe(false);
    expect(written.has('writable')).toBe(false);
    expect(written.has('enumerable')).toBe(false);
    expect(scopes.get('batchReportMode')?.has('serviceRole')).toBe(true);
  });

  it('a computed / variable defineProperty name is not credited', () => {
    const written = writtenNames(collectWriteEvidence(
      `Object.defineProperty(sdk, key, { value: 1 });`
    ));
    expect(written.has('key')).toBe(false);
  });

  it('a COMPARISON-ONLY literal is not delivery (#1448 diff-is-not-delivery)', () => {
    const written = writtenNames(collectWriteEvidence(`
      const changed =
        JSON.stringify({ batchReportMode: next }) !== JSON.stringify({ batchReportMode: prev });
      const empty = Object.keys({ combineArtifacts: next }).length === 0;
      const delivered = { timeoutInMins: 5 };
      send(delivered);
    `));
    expect(written.has('batchReportMode')).toBe(false);
    expect(written.has('combineArtifacts')).toBe(false);
    expect(written.has('timeoutInMins')).toBe(true);
  });

  it('the NESTED half of a comparison-only literal is not delivery either', () => {
    const written = writtenNames(collectWriteEvidence(`
      const changed =
        JSON.stringify({ buildBatchConfig: { batchReportMode: next } }) !==
        JSON.stringify({ buildBatchConfig: { batchReportMode: prev } });
    `));
    expect(written.has('buildBatchConfig')).toBe(false);
    expect(written.has('batchReportMode')).toBe(false);
  });

  it('a literal serialized into a REQUEST is still delivery', () => {
    const written = writtenNames(collectWriteEvidence(
      `const req = { body: JSON.stringify({ batchReportMode: 1 }) };`
    ));
    expect(written.has('batchReportMode')).toBe(true);
  });
});

describe('the BUILDER idiom (synthetic, issue #1474)', () => {
  const scopeAt = (source: string, path: string): string[] =>
    [...(collectWriteEvidence(source).scopes.get(path) ?? [])].sort();

  it('credits an EMPTY-literal seed populated by property assignment', () => {
    const source = `
      class P {
        build(configuration) {
          const mapped = {};
          mapped.MetricTimezone = configuration['MetricTimeZone'];
          mapped.ExcludedTimeRanges = ranges.map((r) => ({
            StartTime: toDate(r['StartTime']),
            EndTime: toDate(r['EndTime']),
          }));
          return mapped;
        }
        put(p) { return { Configuration: this.build(p) }; }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual([
      'ExcludedTimeRanges',
      'MetricTimezone',
    ]);
    expect(scopeAt(source, 'Configuration.ExcludedTimeRanges')).toEqual([
      'EndTime',
      'StartTime',
    ]);
  });

  it('credits a PARTIAL-literal seed alongside an element-access assignment', () => {
    const source = `
      class P {
        apply(cfg) {
          const sdkConfig = { RedirectAllRequestsTo: { HostName: cfg['HostName'] } };
          sdkConfig['IndexDocument'] = { Suffix: cfg['IndexDocument'] };
          return send({ WebsiteConfiguration: sdkConfig });
        }
      }
    `;
    expect(scopeAt(source, 'WebsiteConfiguration')).toEqual([
      'IndexDocument',
      'RedirectAllRequestsTo',
    ]);
    expect(scopeAt(source, 'WebsiteConfiguration.IndexDocument')).toEqual(['Suffix']);
    expect(scopeAt(source, 'WebsiteConfiguration.RedirectAllRequestsTo')).toEqual(['HostName']);
  });

  it('credits a builder SPREAD into the returned object, alongside the literal half', () => {
    const source = `
      class P {
        build() {
          const partial = {};
          partial.Alpha = 1;
          return { ...partial, Beta: 2 };
        }
        put() { return { Configuration: this.build() }; }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual(['Alpha', 'Beta']);
  });

  it('follows a builder through EARLY-RETURN arms and through a `?:`', () => {
    expect(
      scopeAt(
        `
      class P {
        build(cfg) {
          const out = {};
          if (!cfg) return undefined;
          out.Alpha = cfg['Alpha'];
          return out;
        }
        put(cfg) { return { Configuration: this.build(cfg) }; }
      }
    `,
        'Configuration'
      )
    ).toEqual(['Alpha']);
    expect(
      scopeAt(
        `
      class P {
        put(flag) {
          const a = {};
          a.Alpha = 1;
          const b = {};
          b.Beta = 2;
          return { Configuration: flag ? a : b };
        }
      }
    `,
        'Configuration'
      )
    ).toEqual(['Alpha', 'Beta']);
  });

  it('an assignment CHAIN lands at its own depth, not flattened onto the builder', () => {
    const source = `
      class P {
        build(cfg) {
          const out = {};
          out.Rule = {};
          out.Rule.DefaultRetention = { Mode: cfg['Mode'] };
          return out;
        }
        put(cfg) { return { ObjectLockConfiguration: this.build(cfg) }; }
      }
    `;
    expect(scopeAt(source, 'ObjectLockConfiguration')).toEqual(['Rule']);
    expect(scopeAt(source, 'ObjectLockConfiguration.Rule')).toEqual(['DefaultRetention']);
    expect(scopeAt(source, 'ObjectLockConfiguration.Rule.DefaultRetention')).toEqual(['Mode']);
  });

  it('a builder that is never DELIVERED credits nothing at the write path', () => {
    const source = `
      class P {
        build(cfg) {
          const unused = {};
          unused.Alpha = 1;
          return { Beta: 2 };
        }
        put(cfg) { return { Configuration: this.build(cfg) }; }
      }
    `;
    const { scopes } = collectWriteEvidence(source);
    expect([...(scopes.get('Configuration') ?? [])]).toEqual(['Beta']);
    expect(scopes.has('Alpha')).toBe(true);
    expect(scopes.has('Configuration.Alpha')).toBe(false);
  });

  it('a builder whose only consumer is a DIFF is not delivery', () => {
    const { scopes } = collectWriteEvidence(`
      class P {
        unchanged(prev) {
          const probe = {};
          probe.Alpha = 1;
          return JSON.stringify({ Configuration: probe }) === JSON.stringify(prev);
        }
      }
    `);
    expect(scopes.has('Configuration')).toBe(false);
  });

  it('an assignment onto a SAME-NAMED binding in another METHOD does not vouch', () => {
    const source = `
      class P {
        other() { const out = {}; out.Foreign = 1; return out; }
        build() { const out = {}; out.Own = 2; return out; }
        put() { return { Configuration: this.build() }; }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual(['Own']);
  });

  it('two same-named builders in ONE function do not cross-credit (#1474 review)', () => {
    const source = `
      class P {
        build(props) {
          const params = {};
          if (props['A']) { const cfg = {}; cfg.Alpha = 1; params.BlobA = cfg; }
          else { const cfg = {}; cfg.Beta = 2; params.BlobB = cfg; }
          return params;
        }
        put(props) { return { Root: this.build(props) }; }
      }
    `;
    expect(scopeAt(source, 'Root.BlobA')).toEqual(['Alpha']);
    expect(scopeAt(source, 'Root.BlobB')).toEqual(['Beta']);
  });

  it('a nested arrow declaring the same name does not capture the outer builder', () => {
    const source = `
      class P {
        build(props) {
          const inner = props['Xs'].map(() => { const cfg = {}; cfg.Inner = 1; return cfg; });
          const cfg = {};
          cfg.Outer = 2;
          return { Cfg: cfg, Inner: inner };
        }
        put(props) { return { Root: this.build(props) }; }
      }
    `;
    expect(scopeAt(source, 'Root.Cfg')).toEqual(['Outer']);
    expect(scopeAt(source, 'Root.Inner')).toEqual(['Inner']);
  });

  it('the builder-behind-binding hop refuses a wholly-reassigned binding (#1540)', () => {
    const source = `
      class P {
        build(props) {
          let rules = props['Rules'].map(() => { const sdkRule = { Seed: 1 }; sdkRule.Mutated = 2; return sdkRule; });
          rules = opaque(props);
          return { Rules: rules };
        }
        put(props) { return { Cfg: this.build(props) }; }
      }
    `;
    expect(scopeAt(source, 'Cfg.Rules')).toEqual(['Seed']);
    const withoutReassignment = source.replace('rules = opaque(props);', '');
    expect(scopeAt(withoutReassignment, 'Cfg.Rules').sort()).toEqual(['Mutated', 'Seed']);
  });

  it('skips a REVERSE-MAP helper nested inside the builder scope', () => {
    const withReverseMap = `
      class P {
        build(cfg) {
          const out = {};
          out.Forward = 1;
          function readCurrentStateInner() { out.Reverse = 2; }
          return out;
        }
        put(cfg) { return { Configuration: this.build(cfg) }; }
      }
    `;
    const withPlainHelper = withReverseMap.replace(
      'readCurrentStateInner',
      'patchInner'
    );
    expect(scopeAt(withReverseMap, 'Configuration')).toEqual(['Forward']);
    expect(scopeAt(withPlainHelper, 'Configuration')).toEqual(['Forward', 'Reverse']);
  });

  it('credits ONLY the builder, never its enclosing scope', () => {
    const source = `
      class P {
        build(cfg) {
          const out = {};
          const sibling = {};
          out.Delivered = 1;
          sibling.NotDelivered = 2;
          send(sibling);
          return out;
        }
        put(cfg) { return { Configuration: this.build(cfg) }; }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual(['Delivered']);
  });

  it('a COMPUTED key on a builder names a VARIABLE, not a member', () => {
    const source = `
      class P {
        build(k) {
          const out = {};
          out[k] = 1;
          out['Literal'] = 2;
          return out;
        }
        put(k) { return { Configuration: this.build(k) }; }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual(['Literal']);
  });

  /**
   * Each refusal is paired with its accepted spelling, since an empty credit also passes when the
   * walk is broken.
   */
  const refusedVsAccepted = (refused: string, accepted: string): void => {
    const { scopes } = collectWriteEvidence(refused);
    expect(scopes.has('Configuration'), 'the write itself must still be seen').toBe(true);
    expect([...(scopes.get('Configuration') ?? [])]).toEqual([]);
    expect(scopeAt(accepted, 'Configuration'), 'the accepted twin must credit').toEqual(['Alpha']);
  };

  it('BOUND: a binding whose initializer is NOT an object literal is not a builder', () => {
    refusedVsAccepted(
      `
      class P {
        build() { const out = makeThing(); out.Alpha = 1; return out; }
        put() { return { Configuration: this.build() }; }
      }
    `,
      `
      class P {
        build() { const out = {}; out.Alpha = 1; return out; }
        put() { return { Configuration: this.build() }; }
      }
    `
    );
  });

  it('BOUND: a `let` seeded by a LATER assignment is not a builder', () => {
    refusedVsAccepted(
      `
      class P {
        build() { let out; out = {}; out.Alpha = 1; return out; }
        put() { return { Configuration: this.build() }; }
      }
    `,
      `
      class P {
        build() { let out = {}; out.Alpha = 1; return out; }
        put() { return { Configuration: this.build() }; }
      }
    `
    );
  });

  it('BOUND: a binding REASSIGNED as a whole is not a builder', () => {
    refusedVsAccepted(
      `
      class P {
        build(props) { let out = {}; out.Alpha = 1; out = opaque(props); return out; }
        put(props) { return { Configuration: this.build(props) }; }
      }
    `,
      `
      class P {
        build(props) { let out = {}; out.Alpha = 1; return out; }
        put(props) { return { Configuration: this.build(props) }; }
      }
    `
    );
  });

  it('BOUND: Object.defineProperty onto a builder is not credited under it', () => {
    const source = `
      class P {
        build() {
          const out = {};
          Object.defineProperty(out, 'Alpha', { value: 1 });
          out.Beta = 2;
          return out;
        }
        put() { return { Configuration: this.build() }; }
      }
    `;
    expect(writtenNames(collectWriteEvidence(source)).has('Alpha')).toBe(true);
    expect(scopeAt(source, 'Configuration')).toEqual(['Beta']);
  });

  it('BOUND: the walk is FLOW-INSENSITIVE — a post-delivery assignment still counts', () => {
    const source = `
      class P {
        put(cfg) {
          const out = {};
          send({ Configuration: out });
          out.Late = 1;
        }
      }
    `;
    expect(scopeAt(source, 'Configuration')).toEqual(['Late']);
  });
});

describe('whole-blob hand-off walk (synthetic, issue #1445)', () => {
  const inCreate = (body: string): string => `
    class P {
      async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
        ${body}
      }
      ${'' }
    }
  `;

  const pointsOf = (source: string, resolveImport?: (s: string) => string | undefined): Set<string> =>
    allHandoffPoints(
      collectWriteEvidence(source, 'provider.ts', ['readCurrentState'], resolveImport)
    );

  it('records a VERBATIM whole-blob forward off the property bag', () => {
    const points = pointsOf(
      inCreate(`await this.send({ CorsConfiguration: properties['CorsConfiguration'] });`)
    );
    expect(points.has('CorsConfiguration')).toBe(true);
  });

  it('follows the forward through a const binding', () => {
    const points = pointsOf(
      inCreate(`
        const single = properties['SingleMetricAnomalyDetector'] as unknown;
        const params: Record<string, unknown> = {};
        params.SingleMetricAnomalyDetector = single;
      `)
    );
    expect(points.has('SingleMetricAnomalyDetector')).toBe(true);
  });

  it('follows the blob into a same-file GENERIC converter and back out', () => {
    const points = pointsOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { linuxParameters: this.convertLinuxParameters(properties['LinuxParameters']) };
        }
        private convertLinuxParameters(config?: unknown) {
          if (!config) return undefined;
          return flip(config);
        }
      }
      function flip(value: unknown): unknown {
        if (typeof value !== 'object' || value === null) return value;
        const result: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(value)) {
          result[key.charAt(0).toLowerCase() + key.slice(1)] = flip(val);
        }
        return result;
      }
    `);
    expect(points.has('linuxParameters')).toBe(true);
  });

  it('follows the blob into the REAL sibling-module pascalToCamelCaseKeys', () => {
    const source = `
      import { pascalToCamelCaseKeys } from './agentcore-case-convert.js';
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { runtimePlatform: pascalToCamelCaseKeys(properties['RuntimePlatform']) };
        }
      }
    `;
    expect(pointsOf(source, resolveCaseConvert).has('runtimePlatform')).toBe(true);
    expect(pointsOf(source).has('runtimePlatform')).toBe(false);
  });

  it('applies the genericity test ACROSS modules, not just within the provider file', () => {
    const sibling = `
      export function reshape(value: unknown): unknown {
        const v = value as Record<string, unknown>;
        return { logDriver: v['LogDriver'] };
      }
    `;
    const source = `
      import { reshape } from './reshape-helper.js';
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { logConfig: reshape(properties['LogConfig']) };
        }
      }
    `;
    const resolve = (specifier: string): string | undefined =>
      specifier === './reshape-helper.js' ? sibling : undefined;
    expect(pointsOf(source, resolve).has('logConfig')).toBe(false);
  });

  it('refuses a DELEGATING GUARD whose helper names the members (transitive genericity)', () => {
    const points = pointsOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { logConfig: this.convertLog(properties['LogConfig'] as Record<string, unknown>) };
        }
        private convertLog(cfg?: Record<string, unknown>) {
          if (!cfg) return cfg;
          return this.buildLog(cfg);
        }
        private buildLog(cfg: Record<string, unknown>) {
          return { logDriver: cfg['LogDriver'] };
        }
      }
    `);
    expect(points.has('logConfig')).toBe(false);
  });

  it('refuses a converter that names a member through a COMPUTED literal key', () => {
    const points = pointsOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { logConfig: this.convertLog(properties['LogConfig'] as Record<string, unknown>) };
        }
        private convertLog(cfg?: Record<string, unknown>) {
          if (!cfg) return cfg;
          return { ['logDriver']: cfg['LogDriver'] };
        }
      }
    `);
    expect(points.has('logConfig')).toBe(false);
  });

  it('RECORDED BOUND (5): a key-FILTERING converter names nothing and IS credited', () => {
    // If this starts failing, that is an improvement: update known bound (5) in the module header.
    const points = pointsOf(`
      const DROP = new Set(['Secret']);
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { logConfig: this.filterKeys(properties['LogConfig'] as Record<string, unknown>) };
        }
        private filterKeys(blob?: Record<string, unknown>) {
          if (!blob) return blob;
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(blob)) {
            if (DROP.has(k)) continue;
            out[k] = v;
          }
          return out;
        }
      }
    `);
    expect(points.has('logConfig')).toBe(true);
  });

  it('refuses a converter that NAMES A MEMBER of its own', () => {
    const points = pointsOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { loadBalancers: this.convertLoadBalancers(properties['LoadBalancers']) };
        }
        private convertLoadBalancers(lbs?: Array<Record<string, unknown>>) {
          return lbs?.map((lb) => ({ targetGroupArn: lb['TargetGroupArn'] }));
        }
      }
    `);
    expect(points.has('loadBalancers')).toBe(false);
  });

  it('credits a spread-and-patch converter through the SPREAD, not genericity (#1475)', () => {
    const evidence = collectWriteEvidence(
      `
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
        }
        private toSdk(config: Record<string, unknown>) {
          const result = { ...config };
          result['Comment'] = '';
          return result;
        }
      }
      `,
      'provider.ts',
      ['readCurrentState']
    );
    expect(allHandoffPoints(evidence).has('DistributionConfig')).toBe(true);
    expect(evidence.handoffExclusions?.get('DistributionConfig')).toBeUndefined();
  });

  it('refuses a blob that did NOT come off the property bag', () => {
    const points = pointsOf(`
      class P {
        async delete(logicalId: string, physicalId: string) {
          const response = await this.client.send(new GetDistributionConfigCommand({}));
          const config = response.DistributionConfig!;
          await this.client.send(new UpdateDistributionCommand({ DistributionConfig: config }));
        }
      }
    `);
    expect(points.has('DistributionConfig')).toBe(false);
  });

  it('taint is DECLARATION-scoped: the same identifier can be bag-derived in one method and not in another', () => {
    const evidence = collectWriteEvidence(
      `
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const config = properties['TemplateConfig'] as Record<string, unknown>;
          await this.send({ FromTemplate: config });
        }
        async delete(logicalId: string, physicalId: string) {
          const response = await this.client.send(new GetConfigCommand({}));
          const config = response.LiveConfig!;
          await this.send({ FromResponse: config });
        }
      }
      `,
      'provider.ts'
    );
    const points = allHandoffPoints(evidence);
    expect(points.has('FromTemplate')).toBe(true);
    expect(points.has('FromResponse')).toBe(false);
  });

  it('refuses a blob read off the PREVIOUS bag', () => {
    const points = pointsOf(`
      class P {
        async update(id: string, properties: Record<string, unknown>, previousProperties: Record<string, unknown>) {
          await this.send({ CorsConfiguration: previousProperties['CorsConfiguration'] });
        }
      }
    `);
    expect(points.has('CorsConfiguration')).toBe(false);
  });

  it('refuses a hand-off whose result only feeds a comparison', () => {
    const points = pointsOf(
      inCreate(`
        const changed =
          JSON.stringify({ CorsConfiguration: properties['CorsConfiguration'] }) !==
          JSON.stringify({ CorsConfiguration: {} });
      `)
    );
    expect(points.has('CorsConfiguration')).toBe(false);
  });

  it('sees through `?:` / `??` guard arms and a spread-only literal', () => {
    const points = pointsOf(
      inCreate(`
        await this.send({
          A: properties['A'] ? properties['A'] : undefined,
          B: properties['B'] ?? undefined,
          C: { ...(properties['C'] as Record<string, unknown>) },
        });
      `)
    );
    expect([...points].sort()).toEqual(expect.arrayContaining(['A', 'B', 'C']));
  });

  it('registers the point under the SEED key too, so a plural/singular rename resolves', () => {
    const evidence = collectWriteEvidence(
      `
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { placementStrategy: this.pass(properties['PlacementStrategies']) };
        }
        private pass(items?: unknown) { return items; }
      }
      `,
      'provider.ts'
    );
    expect(evidence.handoffScopes.has('placementStrategy')).toBe(true);
    expect(evidence.handoffScopes.has('PlacementStrategies')).toBe(true);
    expect(evidence.handoffScopes.has('placementStrategies')).toBe(true);
  });

  it('records a NESTED hand-off at its FULL path, so the credit is prefix-bounded', () => {
    const evidence = collectWriteEvidence(
      `
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return {
            containerDefinitions: (properties['ContainerDefinitions'] as Array<Record<string, unknown>>).map((def) => ({
              name: def['Name'],
              linuxParameters: this.pass(def['LinuxParameters']),
            })),
          };
        }
        private pass(config?: unknown) { return config; }
      }
      `,
      'provider.ts'
    );
    expect(evidence.handoffScopes.has('containerDefinitions.linuxParameters')).toBe(true);
    expect(isHandoffCovered(evidence.handoffScopes, 'containerDefinitions')).toBe(false);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'containerDefinitions.linuxParameters.capabilities',
        'add'
      )
    ).toBe(true);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'containerDefinitions.portMappings',
        'containerPortRange'
      )
    ).toBe(false);
  });
});

describe('the SPREAD-AND-PATCH forwarder (synthetic, issue #1475)', () => {
  const converter = (body: string): string => `
    class P {
      async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
        return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
      }
      private toSdk(config: Record<string, unknown>) {
        ${body}
      }
    }
  `;
  const evidenceOf = (source: string) =>
    collectWriteEvidence(source, 'provider.ts', ['readCurrentState']);

  it('a LITERAL-key delete on the seeded binding becomes an exclusion, not a refusal', () => {
    // Delete-only on purpose: a literal-key rename write would alias as a hand-off and mask the
    // exclusion.
    const evidence = evidenceOf(
      converter(`
        const result = { ...config };
        delete result['IPV6Enabled'];
        return result;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig',
        'IPV6Enabled',
        evidence.handoffExclusions
      )
    ).toBe(false);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig.IPV6Enabled',
        'Anything',
        evidence.handoffExclusions
      )
    ).toBe(false);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig',
        'PriceClass',
        evidence.handoffExclusions
      )
    ).toBe(true);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig.Origins',
        'Id',
        evidence.handoffExclusions
      )
    ).toBe(true);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig',
        undefined,
        evidence.handoffExclusions
      )
    ).toBe(false);
  });

  it('resolves delete keys through an Object.entries(TABLE) rename loop (the real shape)', () => {
    const evidence = evidenceOf(`
      const CFN_TO_SDK: Record<string, string> = { IPV6Enabled: 'IsIPV6Enabled', Staging: 'IsStaging' };
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
        }
        private toSdk(config: Record<string, unknown>) {
          const result = { ...config };
          for (const [cfnKey, sdkKey] of Object.entries(CFN_TO_SDK)) {
            result[sdkKey] = result[cfnKey];
            delete result[cfnKey];
          }
          return result;
        }
      }
    `);
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])].sort()).toEqual([
      'ipv6enabled',
      'staging',
    ]);
    // Keys must stay computed: a literal-key rename would register a seed-key alias.
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig',
        'IPV6Enabled',
        evidence.handoffExclusions
      )
    ).toBe(false);
  });

  it('resolves delete keys through for-of over a literal array and Object.keys(TABLE)', () => {
    const evidence = evidenceOf(`
      const DROP_LIST = ['Alpha', 'Beta'];
      const DROP_MAP = { Gamma: 1 };
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
        }
        private toSdk(config: Record<string, unknown>) {
          const result = { ...config };
          for (const k of DROP_LIST) delete result[k];
          for (const k of Object.keys(DROP_MAP)) delete result[k];
          return result;
        }
      }
    `);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])].sort()).toEqual([
      'alpha',
      'beta',
      'gamma',
    ]);
  });

  it('an UNRESOLVABLE delete key refuses the whole registration (fail closed)', () => {
    const evidence = evidenceOf(
      converter(`
        const result = { ...config };
        const dynamic = Object.keys(config)[0]!;
        delete result[dynamic];
        return result;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(false);
  });

  it('a delete through a LONGER chain excludes its first segment wholesale', () => {
    const evidence = evidenceOf(
      converter(`
        const result = { ...config };
        delete (result['Restrictions'] as Record<string, unknown>)['GeoRestriction'];
        return result;
      `)
    );
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'restrictions',
    ]);
  });

  it('BOUND (9): an OVERWRITTEN member stays credited through the spread', () => {
    const evidence = evidenceOf(
      converter(`
        const result = { ...config };
        result['Logging'] = { Enabled: false };
        return result;
      `)
    );
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig.Logging',
        'IncludeCookies',
        evidence.handoffExclusions
      )
    ).toBe(true);
  });

  it('a binding REASSIGNED as a whole is refused (the delivered value may not be the seed)', () => {
    const evidence = evidenceOf(
      converter(`
        let result = { ...config };
        result = {};
        return result;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(false);
  });

  it('a delete on the RECEIVING binding of a helper-returned seed still excludes (#1475 review)', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const config = properties['DistributionConfig'] as Record<string, unknown>;
          const result = this.seed(config);
          delete result['IPV6Enabled'];
          await this.send({ DistributionConfig: result });
        }
        private seed(config: Record<string, unknown>) {
          return { ...config };
        }
      }
    `);
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig',
        'IPV6Enabled',
        evidence.handoffExclusions
      )
    ).toBe(false);
  });

  it('a VERBATIM member forward whose subtree the function deletes into is refused (#1475 review)', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const config = properties['DistributionConfig'] as Record<string, unknown>;
          delete (config['ViewerCertificate'] as Record<string, unknown>)['IamCertificateId'];
          await this.send({
            DistributionConfig: { ViewerCertificate: config['ViewerCertificate'] },
          });
        }
      }
    `);
    expect(evidence.handoffScopes.has('DistributionConfig.ViewerCertificate')).toBe(false);
    expect(
      isHandoffCovered(
        evidence.handoffScopes,
        'DistributionConfig.ViewerCertificate',
        'IamCertificateId',
        evidence.handoffExclusions
      )
    ).toBe(false);
    const sibling = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const config = properties['DistributionConfig'] as Record<string, unknown>;
          delete config['Staging'];
          await this.send({
            DistributionConfig: { ViewerCertificate: config['ViewerCertificate'] },
          });
        }
      }
    `);
    expect(sibling.handoffScopes.has('DistributionConfig.ViewerCertificate')).toBe(true);
  });

  it('a delete on an EARLIER binding in the spread chain still excludes (#1475 review)', () => {
    const evidence = evidenceOf(
      converter(`
        const a = { ...config };
        delete a['IPV6Enabled'];
        const b = { ...a };
        return b;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
  });

  it('a delete on the SEED PARAMETER itself excludes (#1475 review)', () => {
    const evidence = evidenceOf(
      converter(`
        delete config['IPV6Enabled'];
        const result = { ...config };
        return result;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
  });

  it('a VERBATIM forward of a deleted-from parameter is refused as a full hand-off (#1475 review)', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { CorsConfiguration: this.pass(properties['CorsConfiguration'] as Record<string, unknown>) };
        }
        private pass(config: Record<string, unknown>) {
          delete config['AllowOrigins'];
          return config;
        }
      }
    `);
    expect(evidence.handoffScopes.has('CorsConfiguration')).toBe(false);
  });

  it('a REASSIGNED delete-key table refuses the registration (#1475 review)', () => {
    const evidence = evidenceOf(`
      const OTHER = { Staging: 1 };
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
        }
        private toSdk(config: Record<string, unknown>) {
          let TABLE: Record<string, number> = { IPV6Enabled: 1 };
          TABLE = OTHER;
          const result = { ...config };
          for (const k of Object.keys(TABLE)) delete result[k];
          return result;
        }
      }
    `);
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(false);
  });

  it('resolves VALUE-side delete keys of an Object.entries loop (elementIndex 1)', () => {
    const evidence = evidenceOf(`
      const SDK_TO_CFN: Record<string, string> = { IsIPV6Enabled: 'IPV6Enabled' };
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          return { DistributionConfig: this.toSdk(properties['DistributionConfig']) };
        }
        private toSdk(config: Record<string, unknown>) {
          const result = { ...config };
          for (const [sdkKey, cfnKey] of Object.entries(SDK_TO_CFN)) {
            delete result[cfnKey];
          }
          return result;
        }
      }
    `);
    expect([...(evidence.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
  });

  it('two BOUNDED registrations at one path INTERSECT their exclusions (union of coverage)', () => {
    // Both sites need deletes: a delete-free site registers a FULL hand-off, which supersedes the
    // bounded ones.
    const both = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const a = { ...(properties['Cfg'] as Record<string, unknown>) };
          delete a['Shared'];
          delete a['OnlyA'];
          await this.send({ Cfg: a });
        }
        async update(logicalId: string, physicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const b = { ...(properties['Cfg'] as Record<string, unknown>) };
          delete b['Shared'];
          await this.send({ Cfg: b });
        }
      }
    `);
    expect(both.handoffScopes.has('Cfg')).toBe(true);
    expect([...(both.handoffExclusions?.get('Cfg') ?? [])]).toEqual(['shared']);
    expect(isHandoffCovered(both.handoffScopes, 'Cfg', 'Shared', both.handoffExclusions)).toBe(
      false
    );
    expect(isHandoffCovered(both.handoffScopes, 'Cfg', 'OnlyA', both.handoffExclusions)).toBe(
      true
    );
  });

  it('a delete-free second site supersedes via a FULL hand-off (exclusion entry cleared)', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const a = { ...(properties['Cfg'] as Record<string, unknown>) };
          delete a['Dropped'];
          await this.send({ Cfg: a });
        }
        async update(logicalId: string, physicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const b = { ...(properties['Cfg'] as Record<string, unknown>) };
          await this.send({ Cfg: b });
        }
      }
    `);
    expect(evidence.handoffScopes.has('Cfg')).toBe(true);
    expect(evidence.handoffExclusions?.get('Cfg')).toBeUndefined();
  });

  it('a FULL hand-off at the path supersedes a bounded registration', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const a = { ...(properties['Cfg'] as Record<string, unknown>) };
          delete a['Dropped'];
          await this.send({ Cfg: a });
        }
        async update(logicalId: string, physicalId: string, resourceType: string, properties: Record<string, unknown>) {
          await this.send({ Cfg: properties['Cfg'] });
        }
      }
    `);
    expect(evidence.handoffScopes.has('Cfg')).toBe(true);
    expect(evidence.handoffExclusions?.get('Cfg')).toBeUndefined();
  });

  it('a binding seeded by LATE ASSIGNMENT is refused (its deletes would be invisible)', () => {
    const evidence = evidenceOf(
      converter(`
        let result: Record<string, unknown>;
        result = { ...config };
        delete result['IPV6Enabled'];
        return result;
      `)
    );
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(false);
  });

  it('a NON-BAG seed is refused (the #1445 taint root)', () => {
    const evidence = evidenceOf(`
      class P {
        async delete(logicalId: string, physicalId: string) {
          const response = await this.client.send(new GetDistributionConfigCommand({}));
          const config = response.DistributionConfig!;
          const result = { ...config };
          result['Enabled'] = false;
          await this.client.send(new UpdateDistributionCommand({ DistributionConfig: result }));
        }
      }
    `);
    expect(evidence.handoffScopes.has('DistributionConfig')).toBe(false);
  });

  it('a MIXED literal `{ ...bag, Extra }` registers too (the old crude-safe refusal)', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          await this.send({
            CorsConfiguration: { ...(properties['CorsConfiguration'] as Record<string, unknown>), AllowCredentials: true },
          });
        }
      }
    `);
    expect(evidence.handoffScopes.has('CorsConfiguration')).toBe(true);
  });

  it('deliversWholeBlob refuses a deleted-from binding, handing it to the bounded path', () => {
    const evidence = evidenceOf(`
      class P {
        async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
          const vc = { ...(properties['ViewerCertificate'] as Record<string, unknown>) };
          delete vc['AcmCertificateArn'];
          await this.send({ ViewerCertificate: vc });
        }
      }
    `);
    expect(evidence.handoffScopes.has('ViewerCertificate')).toBe(true);
    expect([...(evidence.handoffExclusions?.get('ViewerCertificate') ?? [])]).toEqual([
      'acmcertificatearn',
    ]);
  });

  it('an excluded key is not delivered whole, while its un-excluded sibling is', () => {
    const evidence: ProviderWriteEvidence = {
      scopes: new Map([['DistributionConfig', new Set<string>()]]),
      handoffScopes: new Set(['DistributionConfig']),
      handoffExclusions: new Map([['DistributionConfig', new Set(['ipv6enabled'])]]),
    };
    const whole = wholeDeliveredPathsFor(
      exactTarget,
      keyPaths('DistributionConfig', 'IPV6Enabled', 'PriceClass'),
      new Set(['IPV6Enabled', 'PriceClass']),
      evidence
    );
    expect([...whole]).toEqual(['DistributionConfig.PriceClass']);
  });
});

describe('reachableSdkMemberNames + hand-off credit bounding (issues #1445 / #1464)', () => {
  const interfaces = new Map<string, Map<string, SdkMemberType>>([
    [
      'ContainerDefinition',
      new Map<string, SdkMemberType>([
        ['name', { kind: 'scalar' }],
        ['linuxParameters', { kind: 'ref', refName: 'LinuxParameters' }],
        // `portMappings` must stay unreachable from `linuxParameters`, or the anti-wildcard
        // assertion is vacuous.
        ['portMappings', { kind: 'array', refName: 'PortMapping' }],
      ]),
    ],
    [
      'PortMapping',
      new Map<string, SdkMemberType>([
        ['containerPort', { kind: 'scalar' }],
        ['containerPortRange', { kind: 'scalar' }],
      ]),
    ],
    [
      'LinuxParameters',
      new Map<string, SdkMemberType>([
        ['capabilities', { kind: 'ref', refName: 'KernelCapabilities' }],
        ['tmpfs', { kind: 'array', refName: 'Tmpfs' }],
        ['swappiness', { kind: 'scalar' }],
      ]),
    ],
    [
      'KernelCapabilities',
      new Map<string, SdkMemberType>([
        ['add', { kind: 'array' }],
        ['drop', { kind: 'array' }],
      ]),
    ],
    [
      'Tmpfs',
      new Map<string, SdkMemberType>([
        ['containerPath', { kind: 'scalar' }],
        ['mountOptions', { kind: 'array' }],
      ]),
    ],
  ]);

  it('walks ref AND array-element edges transitively', () => {
    expect([...reachableSdkMemberNames('linuxParameters', interfaces)].sort()).toEqual([
      'add',
      'capabilities',
      'containerPath',
      'drop',
      'mountOptions',
      'swappiness',
      'tmpfs',
    ]);
  });

  it('expands a SCALAR member to nothing at all', () => {
    expect(reachableSdkMemberNames('swappiness', interfaces).size).toBe(0);
  });

  it('survives a reference cycle', () => {
    const cyclic = new Map<string, Map<string, SdkMemberType>>([
      ['Holder', new Map<string, SdkMemberType>([['node', { kind: 'ref', refName: 'Node' }]])],
      [
        'Node',
        new Map<string, SdkMemberType>([
          ['child', { kind: 'ref', refName: 'Node' }],
          ['leaf', { kind: 'scalar' }],
        ]),
      ],
    ]);
    expect([...reachableSdkMemberNames('node', cyclic).values()].sort()).toEqual([
      'child',
      'leaf',
    ]);
  });

  it('bounds the hand-off credit to the blob, by PATH PREFIX (#1464)', () => {
    const handoffScopes = new Set(['containerDefinitions.linuxParameters']);
    const split = (path: string): [string, string] => [
      path.slice(0, path.lastIndexOf('.')),
      path.slice(path.lastIndexOf('.') + 1),
    ];
    for (const covered of [
      'containerDefinitions.linuxParameters',
      'containerDefinitions.linuxParameters.capabilities',
      'containerDefinitions.linuxParameters.capabilities.add',
      'containerDefinitions.linuxParameters.tmpfs.mountOptions',
    ]) {
      expect(isHandoffCovered(handoffScopes, ...split(covered)), covered).toBe(true);
    }
    for (const uncovered of [
      'containerDefinitions',
      'containerDefinitions.name',
      'containerDefinitions.portMappings.containerPortRange',
      'containerDefinitions.linuxParametersExtra.add',
    ]) {
      expect(isHandoffCovered(handoffScopes, ...split(uncovered)), uncovered).toBe(false);
    }
    const cased = new Set(['corsConfiguration.CORSRules.ID']);
    expect(isHandoffCovered(cased, 'corsConfiguration.CorsRules', 'ID')).toBe(true);
    expect(isHandoffCovered(cased, 'corsConfiguration.CorsRules', 'Id')).toBe(false);
    const ancestor = new Set(['corsConfiguration.CORSRules']);
    expect(isHandoffCovered(ancestor, 'corsConfiguration.CorsRules', 'Id')).toBe(true);
    expect(reachableSdkMemberNames('portMappings', interfaces).has('containerPortRange'))
      .toBe(true);
  });

  it('counts only BLOB-CARRYING hand-off points, not inert scalar forwards', () => {
    const evidence: ProviderWriteEvidence = {
      scopes: new Map(),
      handoffScopes: new Set([
        'containerDefinitions.linuxParameters',
        'containerDefinitions.name',
        'containerDefinitions.swappiness',
      ]),
    };
    expect(countExpandingHandoffPoints(evidence, interfaces)).toBe(1);
  });

  it('counts zero when the provider hands nothing off', () => {
    const evidence: ProviderWriteEvidence = {
      scopes: new Map([['a', new Set(['b'])]]),
      handoffScopes: new Set(),
    };
    expect(countExpandingHandoffPoints(evidence, interfaces)).toBe(0);
  });
});

describe('wholeDeliveredPathsFor: segmentRenames (synthetic)', () => {
  it('segmentRenames resolves an intermediate segment for the hand-off mapping (#1464)', () => {
    const paths = keyPaths('ProxyConfiguration', 'ProxyConfigurationProperties.Name');
    const evidence = writeEvidence(
      { ProxyConfiguration: ['properties'], 'ProxyConfiguration.properties': [] },
      ['ProxyConfiguration.properties']
    );
    expect([...wholeDeliveredPathsFor(exactTarget, paths, new Set(['Name']), evidence)]).toEqual(
      []
    );
    const renamed: NestedKeyTarget = {
      ...exactTarget,
      segmentRenames: { ProxyConfigurationProperties: 'properties' },
    };
    const used = new Set<string>();
    expect([
      ...wholeDeliveredPathsFor(renamed, paths, new Set(['Name']), evidence, used),
    ]).toEqual(['ProxyConfiguration.ProxyConfigurationProperties.Name']);
    expect([...used]).toEqual(['ProxyConfigurationProperties']);
  });

  it('segmentRenames NEVER applies to the terminal segment (#1464)', () => {
    const target: NestedKeyTarget = { ...exactTarget, segmentRenames: { Name: 'properties' } };
    const evidence = writeEvidence({ Top: [] }, ['Top']);
    const used = new Set<string>();
    expect([
      ...wholeDeliveredPathsFor(target, keyPaths('Top', 'Name'), new Set(['properties']), evidence, used),
    ]).toEqual([]);
    expect([...used]).toEqual([]);
    expect([
      ...wholeDeliveredPathsFor(target, keyPaths('Top', 'Name'), new Set(['Name']), evidence),
    ]).toEqual(['Top.Name']);
  });

  it('a segmentRename whose UN-RENAMED chain resolves is reported unused (#1464)', () => {
    const target: NestedKeyTarget = {
      ...exactTarget,
      segmentRenames: { Middle: 'renamedMiddle' },
    };
    const used = new Set<string>();
    wholeDeliveredPathsFor(
      target,
      keyPaths('Top', 'Middle.Leaf'),
      new Set(['Leaf']),
      writeEvidence({ Top: ['Middle'], 'Top.Middle': ['Leaf'] }),
      used
    );
    expect([...used]).toEqual([]);
  });

  it('a segmentRename stays USED when neither chain resolves (#1464)', () => {
    const target: NestedKeyTarget = {
      ...exactTarget,
      segmentRenames: { Middle: 'renamedMiddle' },
    };
    const used = new Set<string>();
    wholeDeliveredPathsFor(
      target,
      keyPaths('Top', 'Middle.Leaf'),
      new Set(['Leaf']),
      writeEvidence({ Top: ['renamedMiddle'], 'Top.renamedMiddle': [] }),
      used
    );
    expect([...used]).toEqual(['Middle']);
  });

  it('findStaleSegmentRenames reports the entry no path needed', () => {
    const target: NestedKeyTarget = {
      ...exactTarget,
      resourceType: 'AWS::Fake::Thing',
      segmentRenames: { Middle: 'renamedMiddle', Gone: 'nope' },
    };
    const report = buildReport([targetReport({ usedSegmentRenames: ['Middle'] })]);
    expect(findStaleSegmentRenames(report, [target])).toEqual(['AWS::Fake::Thing#Gone']);
  });

  it('a SCOPED segmentRenames key applies only under its declared parent (#1540)', () => {
    const target: NestedKeyTarget = {
      ...exactTarget,
      segmentRenames: { 'S3Key.Rules': 'FilterRules' },
    };
    const evidence = writeEvidence(
      {
        Top: ['S3Key', 'Lifecycle'],
        'Top.S3Key': ['FilterRules'],
        'Top.S3Key.FilterRules': ['Name'],
        'Top.Lifecycle': ['Rules'],
        'Top.Lifecycle.Rules': ['Name'],
      },
      ['Top.S3Key.FilterRules', 'Top.Lifecycle.Rules']
    );
    const used = new Set<string>();
    expect([
      ...wholeDeliveredPathsFor(target, keyPaths('Top', 'S3Key.Rules.Name'), new Set(['Name']), evidence, used),
    ]).toEqual(['Top.S3Key.Rules.Name']);
    expect([...used]).toEqual(['S3Key.Rules']);
    const usedElsewhere = new Set<string>();
    expect([
      ...wholeDeliveredPathsFor(
        target,
        keyPaths('Top', 'Lifecycle.Rules.Name'),
        new Set(['Name']),
        evidence,
        usedElsewhere
      ),
    ]).toEqual(['Top.Lifecycle.Rules.Name']);
    expect([...usedElsewhere]).toEqual([]);
  });

  it('a SCOPED segmentRenames key WINS over a bare-name entry for the same segment (#1540)', () => {
    const target: NestedKeyTarget = {
      ...exactTarget,
      segmentRenames: { Middle: 'bareTarget', 'Top.Middle': 'scopedTarget' },
    };
    const used = new Set<string>();
    const whole = wholeDeliveredPathsFor(
      target,
      keyPaths('Top', 'Middle.Leaf'),
      new Set(['Leaf']),
      writeEvidence({ Top: ['scopedTarget'], 'Top.scopedTarget': [] }, ['Top.scopedTarget']),
      used
    );
    expect([...whole]).toEqual(['Top.Middle.Leaf']);
    expect([...used]).toEqual(['Top.Middle']);
  });

  it('lowerFirst flips only the first character', () => {
    expect(lowerFirst('MaximumPercent')).toBe('maximumPercent');
    expect(lowerFirst('')).toBe('');
  });
});

describe('collectStringLiterals', () => {
  it('skips the reverse map body (#1448 comment item 2)', () => {
    const source = `
      class P {
        map(p) { return { forward: p['ForwardOnly'] }; }
        readCurrentStateStage() { const r = {}; r['ReadOnlyKey'] = 1; return r; }
      }
    `;
    expect(collectStringLiterals(source).has('ForwardOnly')).toBe(true);
    expect(collectStringLiterals(source).has('ReadOnlyKey')).toBe(false);
    expect(collectStringLiterals(source, 'p.ts', []).has('ReadOnlyKey')).toBe(true);
  });

  it('collects string literals, object-literal property names, and template literals — not comments', () => {
    const literals = collectStringLiterals(`
      // AcmCommentOnly should not count
      const MAP = { AcmCertificateArn: 'ACMCertificateArn' };
      const x = obj['OriginSSLProtocols'];
      const t = \`IPV6Enabled\`;
    `);
    expect(literals.has('AcmCertificateArn')).toBe(true);
    expect(literals.has('ACMCertificateArn')).toBe(true);
    expect(literals.has('OriginSSLProtocols')).toBe(true);
    expect(literals.has('IPV6Enabled')).toBe(true);
    expect(literals.has('AcmCommentOnly')).toBe(false);
  });
});

describe('extractNestedPropertyNames (fixture capture)', () => {
  it('walks properties, $refs (cycle-guarded), items, and combinators', () => {
    const schema = JSON.stringify({
      properties: {
        Config: { $ref: '#/definitions/Config' },
        Scalar: { type: 'string' },
        List: { type: 'array', items: { properties: { Entry: { type: 'string' } } } },
      },
      definitions: {
        Config: {
          properties: {
            Name: { type: 'string' },
            Self: { $ref: '#/definitions/Config' },
            Choice: { oneOf: [{ properties: { OptionA: { type: 'string' } } }] },
          },
        },
      },
    });
    const nested = extractNestedPropertyNames(schema);
    expect(nested['Config']).toEqual(['Choice', 'Name', 'OptionA', 'Self']);
    expect(nested['List']).toEqual(['Entry']);
    expect(nested['Scalar']).toBeUndefined();
  });
});

describe('extractNestedPropertyPaths (fixture capture, issue #1464)', () => {
  const schema = JSON.stringify({
    properties: {
      Config: { $ref: '#/definitions/Config' },
      Scalar: { type: 'string' },
      List: { type: 'array', items: { properties: { Entry: { type: 'string' } } } },
    },
    definitions: {
      Config: {
        properties: {
          Name: { type: 'string' },
          Self: { $ref: '#/definitions/Config' },
          Choice: { oneOf: [{ properties: { OptionA: { type: 'string' } } }] },
        },
      },
    },
  });

  it('keeps the full chain where the flattened capture keeps only names', () => {
    const paths = extractNestedPropertyPaths(schema);
    expect(paths['Config']).toEqual(['Choice', 'Choice.OptionA', 'Name', 'Self']);
    expect(paths['List']).toEqual(['Entry']);
    expect(paths['Scalar']).toBeUndefined();
  });

  it('re-visits a definition reached down TWO sibling branches', () => {
    const shared = JSON.stringify({
      properties: {
        Top: {
          properties: {
            Left: { $ref: '#/definitions/Leaf' },
            Right: { $ref: '#/definitions/Leaf' },
          },
        },
      },
      definitions: { Leaf: { properties: { Value: { type: 'string' } } } },
    });
    expect(extractNestedPropertyPaths(shared)['Top']).toEqual([
      'Left',
      'Left.Value',
      'Right',
      'Right.Value',
    ]);
    expect(extractNestedPropertyNames(shared)['Top']).toEqual(['Left', 'Right', 'Value']);
  });

  it('walks patternProperties, additionalProperties, anyOf and allOf', () => {
    const shaped = JSON.stringify({
      properties: {
        Pattern: { patternProperties: { '^x-': { properties: { Inner: { type: 'string' } } } } },
        Map: { additionalProperties: { properties: { Value: { type: 'string' } } } },
        Any: { anyOf: [{ properties: { FromAny: { type: 'string' } } }] },
        All: { allOf: [{ properties: { FromAll: { type: 'string' } } }] },
      },
    });
    const paths = extractNestedPropertyPaths(shaped);
    expect(paths['Pattern']).toEqual(['Inner']);
    expect(paths['Map']).toEqual(['Value']);
    expect(paths['Any']).toEqual(['FromAny']);
    expect(paths['All']).toEqual(['FromAll']);
  });

  it('throws a NAMED error on a diamond-shaped definition graph', () => {
    const definitions: Record<string, unknown> = {};
    const depth = 18;
    for (let i = 0; i < depth; i++) {
      definitions[`D${i}`] = {
        properties: {
          L: { $ref: `#/definitions/D${i + 1}` },
          R: { $ref: `#/definitions/D${i + 1}` },
        },
      };
    }
    definitions[`D${depth}`] = { properties: { Leaf: { type: 'string' } } };
    const diamond = JSON.stringify({
      properties: { Top: { $ref: '#/definitions/D0' } },
      definitions,
    });
    expect(() => extractNestedPropertyPaths(diamond, 'AWS::Fake::Diamond')).toThrow(
      /AWS::Fake::Diamond: nested path capture for "Top" exceeded/
    );
  });

  it('every flattened name reappears as a PATH terminal under the same top-level', () => {
    for (const file of readdirSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas'))) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue;
      const fixture = JSON.parse(
        readFileSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas', file), 'utf8')
      ) as {
        nestedProperties?: Record<string, string[]>;
        nestedPropertyPaths?: Record<string, string[]>;
      };
      if (fixture.nestedPropertyPaths === undefined) continue;
      for (const [top, names] of Object.entries(fixture.nestedProperties ?? {})) {
        const terminals = new Set(
          (fixture.nestedPropertyPaths[top] ?? []).map((p) => p.slice(p.lastIndexOf('.') + 1))
        );
        for (const name of names) {
          expect(terminals.has(name), `${file} ${top}.${name}`).toBe(true);
        }
      }
    }
  });

  it('every audited fixture carries the capture the critic reads', () => {
    for (const target of NESTED_KEY_TARGETS) {
      const fixture = JSON.parse(
        readFileSync(
          resolve(
            repoRoot,
            `tests/fixtures/cfn-schemas/${target.resourceType.replace(/::/g, '-')}.json`
          ),
          'utf8'
        )
      ) as { nestedPropertyPaths?: Record<string, string[]> };
      expect(fixture.nestedPropertyPaths, target.resourceType).toBeDefined();
    }
  });
});

describe('nestedKeyPathsForTarget', () => {
  it('yields one PATH per (handled top-level, nested chain) pair (#1448)', () => {
    const fixture = {
      nestedPropertyPaths: {
        Handled: ['A', 'B'],
        AlsoHandled: ['B', 'C'],
        Unhandled: ['D'],
      },
    };
    const paths = nestedKeyPathsForTarget(fixture, new Set(['Handled', 'AlsoHandled']));
    expect(paths.map((p) => p.path)).toEqual([
      'AlsoHandled.B',
      'AlsoHandled.C',
      'Handled.A',
      'Handled.B',
    ]);
    expect(paths.map((p) => p.topLevelProperty)).toEqual([
      'AlsoHandled',
      'AlsoHandled',
      'Handled',
      'Handled',
    ]);
  });

  it('keeps the FULL chain, and the terminal name as the key (#1464)', () => {
    const paths = nestedKeyPathsForTarget(
      { nestedPropertyPaths: { Environment: ['Type', 'EnvironmentVariables', 'EnvironmentVariables.Type'] } },
      new Set(['Environment'])
    );
    expect(paths.map((p) => p.path)).toEqual([
      'Environment.EnvironmentVariables',
      'Environment.EnvironmentVariables.Type',
      'Environment.Type',
    ]);
    expect(paths.map((p) => p.key)).toEqual(['EnvironmentVariables', 'Type', 'Type']);
    expect(paths.map((p) => p.segments)).toEqual([
      ['Environment', 'EnvironmentVariables'],
      ['Environment', 'EnvironmentVariables', 'Type'],
      ['Environment', 'Type'],
    ]);
    expect(new Set(paths.map((p) => p.topLevelProperty))).toEqual(new Set(['Environment']));
  });

  it('de-duplicates a repeated chain within one top-level', () => {
    const paths = nestedKeyPathsForTarget(
      { nestedPropertyPaths: { Handled: ['A', 'A'] } },
      new Set(['Handled'])
    );
    expect(paths.map((p) => p.path)).toEqual(['Handled.A']);
  });

  it('reads nestedPropertyPaths, NOT the flattened nestedProperties (#1464)', () => {
    expect(
      nestedKeyPathsForTarget(
        { nestedProperties: { Handled: ['A'] } } as { nestedPropertyPaths?: Record<string, string[]> },
        new Set(['Handled'])
      )
    ).toEqual([]);
  });
});

describe('report plumbing (positive direction)', () => {
  const sdkMembers = new Set(['ACMCertificateArn', 'Comment']);

  it('findStaleAllowListEntries returns an entry that matches no allow-listed shape verdict', () => {
    const allow = new Map([
      [allowKey('AWS::Fake::Thing', 'UsedKey'), { rationale: 'kept' }],
      [allowKey('AWS::Fake::Thing', 'GoneKey'), { rationale: 'obsolete' }],
    ]);
    const report = buildReport([
      targetReport({
        shapeEntries: [
          {
            resourceType: exactTarget.resourceType,
            nestedKey: 'UsedKey',
            definition: 'Config',
            pass: 'definition',
            bucket: 'allow-listed',
            rationale: 'kept',
            allowMatchKey: allowKey('AWS::Fake::Thing', 'UsedKey'),
          },
        ],
      }),
    ]);
    expect(findStaleAllowListEntries(report, allow)).toEqual(['AWS::Fake::Thing#GoneKey']);
  });

  it('findDivergences surfaces both SHAPE blocking buckets through buildReport (#1378)', () => {
    const report = buildReport([
      targetReport({
        nestedKeyCount: 3,
        wholeDeliveredPaths: ['Top.A', 'Top.B'],
        shapeEntries: [
          {
            resourceType: exactTarget.resourceType,
            nestedKey: 'WrappedList',
            definition: 'Config',
            pass: 'wrapper',
            bucket: 'array-vs-wrapper',
            sdkDetail: 'SDK wraps it as `WrappedList` ({ Quantity, Items })',
          },
          {
            resourceType: exactTarget.resourceType,
            nestedKey: 'MovedMember',
            definition: 'Config',
            pass: 'definition',
            bucket: 'definition-member-missing',
          },
          {
            resourceType: exactTarget.resourceType,
            nestedKey: 'Mixed',
            definition: 'Config',
            pass: 'wrapper',
            bucket: 'ambiguous',
          },
        ],
      }),
    ]);
    expect(findDivergences(report).map((d) => [d.nestedKey, d.bucket])).toEqual([
      ['WrappedList', 'array-vs-wrapper'],
      ['MovedMember', 'definition-member-missing'],
    ]);
    expect(report.summary.arrayVsWrapper).toBe(1);
    expect(report.summary.definitionMemberMissing).toBe(1);
    expect(report.summary.shapeAmbiguous).toBe(1);
    expect(report.summary.wholeDeliveredPathCount).toBe(2);
    expect(report.summary.nestedKeyCount).toBe(3);
  });
});

describe('loadReport loud-failure fences', () => {
  const realTarget = NESTED_KEY_TARGETS[0]!;

  it('throws on a target whose fixture is missing', () => {
    expect(() =>
      loadReport([{ ...realTarget, resourceType: 'AWS::NoSuch::Type', minNestedKeys: 1 }])
    ).toThrow(/missing CFn schema fixture/);
  });

  it('throws when the nested-key yield falls below the per-target floor', () => {
    expect(() => loadReport([{ ...realTarget, minNestedKeys: 100000 }])).toThrow(
      /fixture capture or handledProperties regression/
    );
  });

  it('throws on a fixture without a definitionShapes capture (#1378)', () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'cdkd-nkc-shapes-'));
    try {
      cpSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas'), fixtureDir, { recursive: true });
      const path = join(fixtureDir, 'AWS-CodeBuild-Project.json');
      const fixture = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      expect(fixture['definitionShapes'], 'fixture had no definitionShapes to remove').toBeDefined();
      delete fixture['definitionShapes'];
      writeFileSync(path, JSON.stringify(fixture, null, 2));

      expect(() =>
        loadReport(
          [{ ...realTarget, resourceType: 'AWS::CodeBuild::Project', minNestedKeys: 0 }],
          undefined,
          undefined,
          fixtureDir
        )
      ).toThrow(/definitionShapes/);
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('fires the SDK MEMBER-parse floor on a collapsed model dir (red direction)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-nkc-members-'));
    writeFileSync(join(dir, 'models_0.d.ts'), 'export interface A { M1?: string; }\n');
    try {
      expect(() => loadReport([realTarget], () => dir)).toThrow(
        /SDK member parse .* collapsed/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires the SDK INTERFACE-parse floor when only the interface visitor collapses (red direction)', () => {
    // Type-literal members count for the member parse but not the interface parse, so only the
    // interface floor fires.
    const members = Array.from({ length: 60 }, (_, i) => `M${i}?: string;`).join(' ');
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-nkc-ifaces-'));
    writeFileSync(join(dir, 'models_0.d.ts'), `export type Blob = { ${members} };\n`);
    try {
      expect(() => loadReport([realTarget], () => dir)).toThrow(
        /SDK interface parse .* collapsed/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires the write-SCOPE floor (red direction, #1448)', () => {
    const td = NESTED_KEY_TARGETS.find((t) => t.resourceType === 'AWS::ECS::TaskDefinition')!;
    expect(td.minWriteScopes, 'the probed target declares the floor').toBeDefined();
    expect(() => loadReport([{ ...td, minWriteScopes: 100_000 }])).toThrow(
      /write-scope resolution .* collapsed/
    );
  });

  it('fires the hand-off floor (red direction, #1445)', () => {
    const svc = NESTED_KEY_TARGETS.find((t) => t.resourceType === 'AWS::ECS::Service')!;
    expect(() => loadReport([{ ...svc, minHandoffPoints: 100_000 }])).toThrow(
      /whole-blob hand-off walk .* collapsed/
    );
  });

  it('throws when the provider declares no handledProperties for the target type', () => {
    expect(() =>
      loadReport([
        { ...realTarget, resourceType: 'AWS::CloudWatch::AnomalyDetector', minNestedKeys: 0 },
      ])
    ).toThrow(/declares no handledProperties/);
  });
});

describe('shape pass (synthetic)', () => {
  const iface = (members: Record<string, SdkMemberType>): Map<string, SdkMemberType> =>
    new Map(Object.entries(members));
  const sdk = new Map<string, Map<string, SdkMemberType>>([
    ['Aliases', iface({ Quantity: { kind: 'scalar' }, Items: { kind: 'array' } })],
    [
      'DistributionConfig',
      iface({ Aliases: { kind: 'ref', refName: 'Aliases' }, Comment: { kind: 'scalar' } }),
    ],
    [
      'AllowedMethods',
      iface({
        Quantity: { kind: 'scalar' },
        Items: { kind: 'array' },
        CachedMethods: { kind: 'ref', refName: 'CachedMethods' },
      }),
    ],
    ['CachedMethods', iface({ Quantity: { kind: 'scalar' }, Items: { kind: 'array' } })],
    [
      'CacheBehavior',
      iface({ AllowedMethods: { kind: 'ref', refName: 'AllowedMethods' } }),
    ],
    ['Other', iface({ BareList: { kind: 'array' } })],
  ]);

  it('flags a CFn bare array whose only SDK members are wrapper refs', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { DistributionConfig: { Aliases: 'array' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries).toEqual([
      {
        resourceType: exactTarget.resourceType,
        nestedKey: 'Aliases',
        definition: 'DistributionConfig',
        pass: 'wrapper',
        bucket: 'array-vs-wrapper',
        sdkDetail: 'SDK wraps it as `Aliases` ({ Quantity, Items })',
      },
    ]);
  });

  it('credits a dotted-path literal for shape handling (segment expansion)', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { DistributionConfig: { Aliases: 'array' } },
      sdk,
      new Set(['SomeParent.Aliases']),
      new Map()
    );
    expect(result.entries[0]?.bucket).toBe('provider-handled');
    expect(expandLiteralSegments(new Set(['SomeParent.Aliases'])).has('Aliases')).toBe(true);
  });

  it('segment expansion ignores non-key-path dotted literals (filenames, messages)', () => {
    const expanded = expandLiteralSegments(
      new Set(['index.html', 'some error. Retry later', 'ForwardedValues.Headers'])
    );
    expect(expanded.has('html')).toBe(false);
    expect(expanded.has('Retry later')).toBe(false);
    expect(expanded.has('Headers')).toBe(true);
  });

  it('classifies a mixed CFn shape as ambiguous instead of silently skipping it', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { DistributionConfig: { Aliases: 'mixed' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries).toEqual([
      {
        resourceType: exactTarget.resourceType,
        nestedKey: 'Aliases',
        definition: 'DistributionConfig',
        pass: 'wrapper',
        bucket: 'ambiguous',
      },
    ]);
  });

  it('counts a bare-array pair as clean when any same-named SDK member is an array', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { Other: { BareList: 'array' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries).toEqual([]);
    expect(result.cleanCount).toBe(1);
  });

  it('flags a member missing from its same-named SDK interface (sibling-vs-nested)', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { CacheBehavior: { AllowedMethods: 'array', CachedMethods: 'array' } },
      sdk,
      new Set(),
      new Map()
    );
    const definitionEntry = result.entries.find(
      (e) => e.pass === 'definition' && e.nestedKey === 'CachedMethods'
    );
    expect(definitionEntry?.bucket).toBe('definition-member-missing');
    expect(definitionEntry?.sdkDetail).toContain('no `CachedMethods` member');
    expect(
      result.entries.find((e) => e.pass === 'definition' && e.nestedKey === 'AllowedMethods')
    ).toBeUndefined();
  });

  it('skips keys with no same-spelled SDK member anywhere (no interface to ask)', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { DistributionConfig: { NoSuchKeyAnywhere: 'array' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries).toEqual([]);
    expect(result.cleanCount).toBe(0);
  });

  it('classifies an unjudgeable array pair as ambiguous unless provider-named', () => {
    const oddSdk = new Map([['X', iface({ Tags: { kind: 'ref', refName: 'NotAWrapper' } })]]);
    const ambiguous = classifyTargetShapes(
      exactTarget,
      { '#top': { Tags: 'array' } },
      oddSdk,
      new Set(),
      new Map()
    );
    expect(ambiguous.entries[0]?.bucket).toBe('ambiguous');
    const named = classifyTargetShapes(
      exactTarget,
      { '#top': { Tags: 'array' } },
      oddSdk,
      new Set(['Tags']),
      new Map()
    );
    expect(named.entries[0]?.bucket).toBe('provider-handled');
  });

  it('honors the allow-list for both shape buckets', () => {
    const allow = new Map([
      [allowKey('AWS::Fake::Thing', 'Aliases'), { rationale: 'deliberate' }],
    ]);
    const result = classifyTargetShapes(
      exactTarget,
      { DistributionConfig: { Aliases: 'array' } },
      sdk,
      new Set(),
      allow
    );
    expect(result.entries[0]?.bucket).toBe('allow-listed');
    expect(result.entries[0]?.rationale).toBe('deliberate');
  });

  it('lists definitions with no same-named SDK interface as unmatched', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { LegacyThing: { Comment: 'scalar' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.unmatchedDefinitions).toEqual(['LegacyThing']);
  });

  it('wrapper verdicts dedupe per key across definitions', () => {
    const result = classifyTargetShapes(
      exactTarget,
      {
        DistributionConfig: { Aliases: 'array' },
        SomeOtherDef: { Aliases: 'array' },
      },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries.filter((e) => e.pass === 'wrapper')).toHaveLength(1);
  });
});

describe('shape pass: a literal does not vouch for a member a generic converter forwards (PR #4324)', () => {
  const iface = (members: Record<string, SdkMemberType>): Map<string, SdkMemberType> =>
    new Map(Object.entries(members));
  const lowerFirstTarget: NestedKeyTarget = { ...exactTarget, keyStyle: 'lower-first' };
  const sdk = new Map<string, Map<string, SdkMemberType>>([
    [
      'CreateServiceRequest',
      iface({
        loadBalancers: { kind: 'array', refName: 'LoadBalancer' },
        vpcLatticeConfigurations: { kind: 'array', refName: 'VpcLatticeConfiguration' },
        pair: { kind: 'ref', refName: 'Pair' },
      }),
    ],
    ['Pair', iface({ roleArn: { kind: 'scalar' } })],
    [
      'LoadBalancer',
      iface({
        advancedConfiguration: { kind: 'ref', refName: 'AdvancedConfiguration' },
        targetGroupArn: { kind: 'scalar' },
      }),
    ],
    [
      'VpcLatticeConfiguration',
      iface({ roleArn: { kind: 'scalar' }, targetGroupArn: { kind: 'scalar' } }),
    ],
    ['AdvancedConfiguration', iface({ testListenerRule: { kind: 'scalar' } })],
  ]);
  const definitions = {
    LoadBalancer: { AdvancedConfiguration: 'object', TargetGroupArn: 'scalar' },
    VpcLatticeConfiguration: {
      AdvancedConfiguration: 'object',
      RoleArn: 'scalar',
      TargetGroupArn: 'scalar',
    },
  };
  const nestedKeys = [
    ...keyPaths('LoadBalancers', 'AdvancedConfiguration', 'TargetGroupArn'),
    ...keyPaths('VpcLatticeConfigurations', 'AdvancedConfiguration', 'RoleArn', 'TargetGroupArn'),
  ];
  const latticeBucket = (
    defs: Readonly<Record<string, Record<string, string>>>,
    paths: readonly string[] | undefined
  ): string | undefined =>
    classifyTargetShapes(
      lowerFirstTarget,
      defs,
      sdk,
      new Set(['AdvancedConfiguration']),
      new Map(),
      paths === undefined ? undefined : { nestedKeys, paths: new Set(paths) }
    ).entries.find((e) => e.definition === 'VpcLatticeConfiguration')?.bucket;

  it('withdraws the rescue when the definition is handed off whole and another definition explains the literal', () => {
    expect(
      latticeBucket(definitions, ['VpcLatticeConfigurations.AdvancedConfiguration'])
    ).toBe('definition-member-missing');
  });

  it('keeps the rescue without whole-delivery evidence', () => {
    expect(latticeBucket(definitions, undefined)).toBe('provider-handled');
    expect(latticeBucket(definitions, [])).toBe('provider-handled');
  });

  it('keeps the rescue when the whole-delivered path is an instance of ANOTHER definition', () => {
    expect(latticeBucket(definitions, ['LoadBalancers.AdvancedConfiguration'])).toBe(
      'provider-handled'
    );
  });

  it('keeps the rescue when nothing else explains the literal (a relocating converter)', () => {
    const { LoadBalancer: _explainer, ...withoutExplainer } = definitions;
    expect(
      latticeBucket(withoutExplainer, ['VpcLatticeConfigurations.AdvancedConfiguration'])
    ).toBe('provider-handled');
  });

  it('the hand-off rule reports a path whose parent is handed off, never a per-member hand-off', () => {
    const whole = wholeDeliveredPathsFor(
      lowerFirstTarget,
      nestedKeys,
      new Set(['advancedConfiguration', 'roleArn', 'targetGroupArn']),
      writeEvidence({ loadBalancers: ['targetGroupArn'] }, [
        'vpcLatticeConfigurations',
        'loadBalancers.advancedConfiguration',
      ])
    );
    expect([...whole].sort()).toEqual([
      'VpcLatticeConfigurations.AdvancedConfiguration',
      'VpcLatticeConfigurations.RoleArn',
      'VpcLatticeConfigurations.TargetGroupArn',
    ]);
  });

  it('the hand-off rule reports a spread-and-patch parent for every member it does not delete', () => {
    const whole = wholeDeliveredPathsFor(
      lowerFirstTarget,
      nestedKeys,
      new Set(['advancedConfiguration', 'roleArn', 'targetGroupArn']),
      {
        ...writeEvidence({ vpcLatticeConfigurations: ['roleArn'] }, ['vpcLatticeConfigurations']),
        handoffExclusions: new Map([['vpcLatticeConfigurations', new Set(['rolearn'])]]),
      }
    );
    expect([...whole].sort()).toEqual([
      'VpcLatticeConfigurations.AdvancedConfiguration',
      'VpcLatticeConfigurations.TargetGroupArn',
    ]);
  });

  it('a smaller definition does not claim a larger definition’s whole-delivered parent', () => {
    const withPair = {
      ...definitions,
      Pair: { AdvancedConfiguration: 'object', RoleArn: 'scalar' },
    };
    const pairBucket = classifyTargetShapes(
      lowerFirstTarget,
      withPair,
      sdk,
      new Set(['AdvancedConfiguration']),
      new Map(),
      { nestedKeys, paths: new Set(['VpcLatticeConfigurations.AdvancedConfiguration']) }
    ).entries.find((e) => e.definition === 'Pair')?.bucket;
    expect(pairBucket).toBe('provider-handled');
    expect(
      latticeBucket(withPair, ['VpcLatticeConfigurations.AdvancedConfiguration'])
    ).toBe('definition-member-missing');
  });

  describe('through loadReport (synthetic provider, fixture and SDK model)', () => {
    const fakeTarget: NestedKeyTarget = {
      resourceType: 'AWS::Fake::Thing',
      providerFile: 'fake-provider.ts',
      sdkClientPackage: '@aws-sdk/client-fake',
      keyStyle: 'exact',
      minNestedKeys: 3,
    };
    const filler = Array.from({ length: 60 }, (_, i) => `M${i}?: string;`).join(' ');
    const providerSource = (outerWrite: string): string => `
export class FakeProvider {
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Fake::Thing', new Set(['Outer', 'Other'])],
  ]);
  async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
    const outer = properties['Outer'] as Record<string, unknown>;
    const other = properties['Other'] as Record<string, unknown>;
    await this.client.send(new CreateThingCommand({ Outer: ${outerWrite}, Other: { Extra: other['Extra'] } }));
  }
}
`;
    const run = (outerWrite: string) => {
      const root = mkdtempSync(join(tmpdir(), 'cdkd-nkc-4324-'));
      try {
        const models = join(root, 'models');
        const fixtures = join(root, 'fixtures');
        const providers = join(root, 'providers');
        for (const d of [models, fixtures, providers]) mkdirSync(d, { recursive: true });
        writeFileSync(
          join(models, 'models_0.d.ts'),
          'export interface CreateThingRequest { Outer?: Outer; Other?: Other; }\n' +
            'export interface Outer { Name?: string; }\n' +
            'export interface Other { Extra?: string; }\n' +
            `export interface Filler { ${filler} }\n`
        );
        writeFileSync(
          join(fixtures, 'AWS-Fake-Thing.json'),
          JSON.stringify({
            nestedPropertyPaths: { Outer: ['Name', 'Extra'], Other: ['Extra'] },
            definitionShapes: {
              Outer: { Name: 'scalar', Extra: 'scalar' },
              Other: { Extra: 'scalar' },
            },
          })
        );
        writeFileSync(join(providers, 'fake-provider.ts'), providerSource(outerWrite));
        const target = loadReport([fakeTarget], () => models, providers, fixtures).targets[0]!;
        return {
          whole: target.wholeDeliveredPaths,
          bucket: target.shapeEntries.find((e) => e.definition === 'Outer' && e.nestedKey === 'Extra')
            ?.bucket,
        };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it('a verbatim forward of the definition withdraws the literal rescue', () => {
      const { whole, bucket } = run("properties['Outer']");
      expect(whole).toContain('Outer.Extra');
      expect(bucket).toBe('definition-member-missing');
    });

    it('a per-member write keeps the rescue (control)', () => {
      const { whole, bucket } = run("{ Name: outer['Name'], Extra: outer['Extra'] }");
      expect(whole).not.toContain('Outer.Extra');
      expect(bucket).toBe('provider-handled');
    });
  });
});

describe('extractDefinitionShapes (fixture capture)', () => {
  it('classifies members to terminal kinds, resolving refs with a cycle guard', () => {
    const schema = JSON.stringify({
      properties: { Config: { $ref: '#/definitions/Config' }, Name: { type: 'string' } },
      definitions: {
        Config: {
          properties: {
            List: { type: 'array' },
            Nested: { $ref: '#/definitions/Inner' },
            Self: { $ref: '#/definitions/Config' },
            Mixed: { oneOf: [{ type: 'string' }, { type: 'array' }] },
            Agreeing: { oneOf: [{ type: 'string' }, { type: 'string' }] },
            LabelMap: { patternProperties: { '.*': { type: 'string' } } },
            ArrayFormType: { type: ['array', 'string'] },
          },
        },
        Inner: { type: 'object', properties: { Leaf: { type: 'integer' } } },
        NoProps: { type: 'string' },
      },
    });
    const shapes = extractDefinitionShapes(schema);
    expect(shapes['#top']).toEqual({ Config: 'object', Name: 'scalar' });
    expect(shapes['Config']).toEqual({
      List: 'array',
      Nested: 'object',
      Self: 'object',
      Mixed: 'mixed',
      Agreeing: 'scalar',
      LabelMap: 'object',
      ArrayFormType: 'mixed',
    });
    expect(shapes['Inner']).toEqual({ Leaf: 'scalar' });
    expect(shapes['NoProps']).toBeUndefined();
  });
});

describe('extractDefinitionRequired (fixture capture, issue #1800)', () => {
  it('captures each definition required list, sorted, with the top-level under #top', () => {
    const schema = JSON.stringify({
      required: ['Name', 'Cluster'],
      properties: { Name: { type: 'string' }, Config: { $ref: '#/definitions/Config' } },
      definitions: {
        Config: {
          required: ['Rollback', 'Enable'],
          properties: { Enable: { type: 'boolean' }, Rollback: { type: 'boolean' } },
        },
        Optional: { properties: { StepPercent: { type: 'integer' } } },
        EmptyRequired: { required: [], properties: { A: { type: 'string' } } },
        NotAnObject: 'string',
      },
    });

    const required = extractDefinitionRequired(schema);

    expect(required['#top']).toEqual(['Cluster', 'Name']);
    expect(required['Config']).toEqual(['Enable', 'Rollback']);
    expect(required['Optional']).toBeUndefined();
    expect(required['EmptyRequired']).toBeUndefined();
    expect(required['NotAnObject']).toBeUndefined();
    expect(Object.keys(required).sort()).toEqual(['#top', 'Config']);
  });

  it('returns an empty map for a schema that requires nothing anywhere', () => {
    const schema = JSON.stringify({
      properties: { Name: { type: 'string' } },
      definitions: { Inner: { properties: { Leaf: { type: 'string' } } } },
    });

    expect(extractDefinitionRequired(schema)).toEqual({});
  });

  it('does NOT see required-ness expressed by a combinator or an inline nested object', () => {
    // If capture of these shapes is added, update the contract note on
    // `extractDefinitionRequired`, not just this test.
    const schema = JSON.stringify({
      properties: { Logging: { $ref: '#/definitions/Logging' } },
      definitions: {
        TargetObjectKeyFormat: {
          oneOf: [{ required: ['SimplePrefix'] }, { required: ['PartitionedPrefix'] }],
          properties: { SimplePrefix: { type: 'object' }, PartitionedPrefix: { type: 'object' } },
        },
        Logging: {
          properties: {
            SingleHeader: { type: 'object', required: ['Name'], properties: { Name: {} } },
          },
        },
      },
    });

    const required = extractDefinitionRequired(schema);

    expect(required['TargetObjectKeyFormat']).toBeUndefined();
    expect(required['SingleHeader']).toBeUndefined();
    expect(required['Logging']).toBeUndefined();
    expect(required).toEqual({});
  });

  it('ignores non-string members and a non-array required', () => {
    const schema = JSON.stringify({
      required: 'Name',
      definitions: { Mixed: { required: ['Real', 42, null] } },
    });

    const required = extractDefinitionRequired(schema);

    expect(required['#top']).toBeUndefined();
    expect(required['Mixed']).toEqual(['Real']);
  });
});

describe('collectSdkInterfaces (real repo)', () => {
  const interfaces = collectSdkInterfaces(
    resolve(repoRoot, 'node_modules/@aws-sdk/client-cloudfront/dist-types/models')
  );

  it('parses member type kinds from the real CloudFront model', () => {
    const cacheBehavior = interfaces.get('CacheBehavior');
    expect(cacheBehavior?.get('AllowedMethods')).toEqual({
      kind: 'ref',
      refName: 'AllowedMethods',
    });
    expect(cacheBehavior?.get('TargetOriginId')?.kind).toBe('scalar');
  });

  it('carries a map member’s VALUE type, keeping `refName` the member’s own', () => {
    // Pins live `@aws-sdk/client-apigatewayv2` typings, so an SDK bump can fail this without a
    // generator bug.
    const apigw = collectSdkInterfaces(
      resolve(repoRoot, 'node_modules/@aws-sdk/client-apigatewayv2/dist-types/models')
    );
    expect(apigw.get('CreateRouteRequest')?.get('RequestParameters')).toEqual({
      kind: 'ref',
      refName: 'Record',
      valueRefName: 'ParameterConstraints',
    });
    expect(inputReachableInterfaces(apigw).has('ParameterConstraints')).toBe(true);
  });

  it('detects the { Quantity, Items } wrapper interfaces', () => {
    const wrappers = wrapperInterfaceNames(interfaces);
    for (const name of ['Aliases', 'Origins', 'AllowedMethods', 'CachedMethods']) {
      expect(wrappers.has(name), name).toBe(true);
    }
    expect(wrappers.has('CacheBehavior')).toBe(false);
  });
});

describe('real-repo audit (regression floors)', () => {
  const report = loadRealReport();

  it('reports zero blocking divergences', () => {
    expect(findDivergences(report)).toEqual([]);
  });

  it('has no stale allow-list entries', () => {
    expect(findStaleAllowListEntries(report)).toEqual([]);
  });

  it('audits the CloudFront target with a healthy nested-key count', () => {
    const cf = report.targets.find((t) => t.resourceType === 'AWS::CloudFront::Distribution');
    expect(cf).toBeDefined();
    expect(cf!.nestedKeyCount).toBeGreaterThanOrEqual(100);
  });

  it('audits the S3 Bucket target with a healthy nested-key count (#1430)', () => {
    const s3 = report.targets.find((t) => t.resourceType === 'AWS::S3::Bucket');
    expect(s3).toBeDefined();
    expect(s3!.nestedKeyCount).toBeGreaterThanOrEqual(100);
  });

  it('audits the Lambda EventSourceMapping target with a healthy nested-key count (#1393 item 3)', () => {
    const esm = report.targets.find(
      (t) => t.resourceType === 'AWS::Lambda::EventSourceMapping'
    );
    expect(esm).toBeDefined();
    const declared = NESTED_KEY_TARGETS.find(
      (t) => t.resourceType === 'AWS::Lambda::EventSourceMapping'
    )!;
    expect(esm!.nestedKeyCount).toBeGreaterThan(declared.minNestedKeys);
  });

  it('audits the mixed-case-island targets with healthy nested-key counts (#1393 item 3)', () => {
    const declared = new Map(NESTED_KEY_TARGETS.map((t) => [t.resourceType, t]));
    for (const type of [
      'AWS::Events::Rule',
      'AWS::Scheduler::Schedule',
      'AWS::Glue::Crawler',
      'AWS::Glue::Table',
      'AWS::Glue::Connection',
      'AWS::Glue::Trigger',
      'AWS::Glue::Database',
      'AWS::Glue::SecurityConfiguration',
      'AWS::Glue::Job',
    ]) {
      const audited = report.targets.find((t) => t.resourceType === type);
      expect(audited, type).toBeDefined();
      expect(audited!.nestedKeyCount, type).toBeGreaterThan(declared.get(type)!.minNestedKeys);
    }
  });

  it('declares every mixed-case-island target `exact` (#1393 item 1)', () => {
    for (const type of [
      'AWS::Events::Rule',
      'AWS::Scheduler::Schedule',
      'AWS::Glue::Crawler',
      'AWS::Glue::Table',
      'AWS::Glue::Connection',
      'AWS::Glue::Trigger',
      'AWS::Glue::Database',
      'AWS::Glue::SecurityConfiguration',
      'AWS::Glue::Job',
    ]) {
      const target = NESTED_KEY_TARGETS.find((t) => t.resourceType === type);
      expect(target, type).toBeDefined();
      expect(target!.keyStyle, type).toBe('exact');
    }
  });

  it('credits Glue DynamoDBTarget.ScanAll to the provider conversion in the shape pass (#1393 item 1)', () => {
    const crawlerShapes = report.targets
      .find((t) => t.resourceType === 'AWS::Glue::Crawler')!
      .shapeEntries.filter((e) => e.nestedKey === 'ScanAll');
    expect(crawlerShapes.map((e) => e.bucket)).toEqual(['provider-handled']);
  });

  it('leaves AWS::Glue::Workflow unregistered — it has nothing to audit', () => {
    // A stale capture also lacks `nestedPropertyPaths`; the `generatedAt` and `#top`-only checks
    // keep this falsifiable.
    expect(
      NESTED_KEY_TARGETS.some((t) => t.resourceType === 'AWS::Glue::Workflow')
    ).toBe(false);
    const fixture = JSON.parse(
      readFileSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas/AWS-Glue-Workflow.json'), 'utf8')
    ) as {
      generatedAt?: string;
      nestedPropertyPaths?: Record<string, string[]>;
      definitionShapes?: Record<string, Record<string, string>>;
      primaryIdentifier?: string[];
    };
    expect(
      fixture.generatedAt ?? '',
      'capture predates the nestedPropertyPaths extension — re-run the refresher'
    ).not.toBe('');
    expect(fixture.generatedAt! >= '2026-08-10', `stale capture: ${fixture.generatedAt}`).toBe(
      true
    );
    expect(Object.keys(fixture.definitionShapes ?? {})).toEqual(['#top']);
    expect(fixture.primaryIdentifier).toBeDefined();
    expect(fixture.nestedPropertyPaths).toBeUndefined();
    const control = JSON.parse(
      readFileSync(resolve(repoRoot, 'tests/fixtures/cfn-schemas/AWS-Glue-Crawler.json'), 'utf8')
    ) as { nestedPropertyPaths?: Record<string, string[]>; definitionRequired?: unknown };
    expect(control.nestedPropertyPaths).toBeDefined();

    expect((fixture as { definitionRequired?: unknown }).definitionRequired).toBeUndefined();
    expect(control.definitionRequired).toBeDefined();
  });

  it('pins the shape pass BLIND SPOT on these targets — unmatchedDefinitions (#1393 item 5)', () => {
    const unmatched = Object.fromEntries(
      report.targets
        .filter((t) =>
          ['AWS::Events::Rule', 'AWS::Scheduler::Schedule'].includes(t.resourceType) ||
          t.resourceType.startsWith('AWS::Glue::')
        )
        .map((t) => [t.resourceType, t.unmatchedDefinitions])
    );
    expect(unmatched).toEqual({
      'AWS::Events::Rule': [],
      'AWS::Scheduler::Schedule': [],
      'AWS::Glue::Connection': [],
      'AWS::Glue::SecurityConfiguration': [],
      'AWS::Glue::Trigger': [],
      'AWS::Glue::Crawler': ['Targets'],
      'AWS::Glue::Database': ['PrincipalPrivileges'],
      'AWS::Glue::Job': ['DefaultArguments', 'NonOverridableArguments'],
      'AWS::Glue::Table': ['IcebergTableInput', 'SerdeInfo'],
    });
  });

  it('shape pass reports zero blocking divergences with healthy floors (#1378)', () => {
    expect(report.summary.arrayVsWrapper).toBe(0);
    expect(report.summary.definitionMemberMissing).toBe(0);
    expect(report.summary.shapeHandled).toBeGreaterThanOrEqual(10);
    expect(report.summary.shapeClean).toBeGreaterThanOrEqual(40);
  });

  it('fences the CloudFront wrapper family + CachedMethods placement as provider-handled', () => {
    const cf = report.targets.find((t) => t.resourceType === 'AWS::CloudFront::Distribution')!;
    const wrapperHandled = cf.shapeEntries.filter(
      (e) => e.pass === 'wrapper' && e.bucket === 'provider-handled'
    );
    for (const key of ['Aliases', 'Origins', 'CacheBehaviors', 'AllowedMethods']) {
      expect(
        wrapperHandled.some((e) => e.nestedKey === key),
        key
      ).toBe(true);
    }
    const cachedMethods = cf.shapeEntries.find(
      (e) => e.pass === 'definition' && e.nestedKey === 'CachedMethods'
    );
    expect(cachedMethods?.bucket).toBe('provider-handled');
  });

  it('fences the legacy S3Origin as shape-allow-listed', () => {
    const cf = report.targets.find((t) => t.resourceType === 'AWS::CloudFront::Distribution')!;
    const s3Origin = cf.shapeEntries.find((e) => e.nestedKey === 'S3Origin');
    expect(s3Origin?.bucket).toBe('allow-listed');
  });
});

describe('split provider text (companion files)', () => {
  const converter = `export function pascalToCamelCaseKeys(v: unknown): unknown { return v; }`;
  const resolveSibling = (specifier: string): string | undefined =>
    specifier === './case.js' ? converter : undefined;
  const provider = (delegator: string): string => `
export class FakeProvider {
  async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
    await this.client.send(new CreateThingCommand({ outer: this.toOuter(properties['Outer']) }));
  }
  ${delegator}
}
`;
  const companion = `import { pascalToCamelCaseKeys } from '../case.js';
export function toOuter(this: FakeProvider, cfg: unknown): unknown {
  return pascalToCamelCaseKeys(cfg);
}
`;
  const source = (delegator: string): string =>
    provider(delegator) +
    '\n' +
    rebaseRelativeImports(companion, join(PROVIDERS_DIR, 'fake/to-outer.ts'), PROVIDERS_DIR);
  const handoffs = (text: string): string[] =>
    [...collectWriteEvidence(text, 'fake-provider.ts', [], resolveSibling).handoffScopes].sort();

  it('rebases a companion import onto the provider directory, and leaves the provider as is', () => {
    expect(
      rebaseRelativeImports(companion, join(PROVIDERS_DIR, 'fake/to-outer.ts'), PROVIDERS_DIR)
    ).toContain("from './case.js'");
    expect(
      rebaseRelativeImports(
        "import { a } from '../../../utils/a.js';\nexport { b } from './b.js';\n",
        join(PROVIDERS_DIR, 'fake/deep/x.ts'),
        PROVIDERS_DIR
      )
    ).toBe("import { a } from '../utils/a.js';\nexport { b } from './fake/deep/b.js';\n");
    const own = "import { x } from '../tag-list.js';\n";
    expect(rebaseRelativeImports(own, join(PROVIDERS_DIR, 'fake-provider.ts'), PROVIDERS_DIR)).toBe(
      own
    );
  });

  it('follows `this.x()` through a delegating method into the moved body', () => {
    const delegating = `toOuter(cfg: unknown): unknown {
    return toOuter.call(this, cfg);
  }`;
    expect(handoffs(source(delegating))).toEqual(['Outer', 'outer']);
    const unrebased = provider(delegating) + '\n' + companion;
    expect(handoffs(unrebased)).toEqual([]);
  });

  it('does not treat a method that changes its arguments as a delegator', () => {
    for (const notDelegating of [
      `toOuter(cfg: unknown): unknown {
    return toOuter.call(this, {});
  }`,
      `toOuter(cfg: unknown): unknown {
    log(cfg);
    return toOuter.call(this, cfg);
  }`,
      `toOuter(cfg: unknown, extra: unknown): unknown {
    return toOuter.call(this, cfg);
  }`,
      `toOuter(cfg: unknown, extra: unknown): unknown {
    return toOuter.call(this, extra, cfg);
  }`,
      `toOuter(cfg: unknown): unknown {
    return toOuter.call(other, cfg);
  }`,
      `toOuter(...cfg: unknown[]): unknown {
    return toOuter.call(this, cfg);
  }`,
      `toOuter(cfg: unknown): unknown {
    return toOuter.call(this, cfg);
    log(cfg);
  }`,
      `toOuter(cfg: unknown = {}): unknown {
    return toOuter.call(this, cfg);
  }`,
      `*toOuter(cfg: unknown): unknown {
    return toOuter.call(this, cfg);
  }`,
    ]) {
      expect(handoffs(source(notDelegating)), notDelegating).toEqual([]);
    }
  });

  it('keeps a delegator whose target the text does not declare indexed as itself', () => {
    const text = `import { toOuter } from './outer.js';
export class FakeProvider {
  async create(logicalId: string, resourceType: string, properties: Record<string, unknown>) {
    await this.client.send(new CreateThingCommand({ outer: this.toOuter(properties['Outer']) }));
  }
  toOuter(cfg: unknown): unknown {
    return missing.call(this, cfg);
  }
}
`;
    const outer = `export function toOuter(v: unknown): unknown { return v; }`;
    const evidence = collectWriteEvidence(text, 'fake-provider.ts', [], (specifier) =>
      specifier === './outer.js' ? outer : undefined
    );
    expect([...evidence.handoffScopes]).toEqual([]);
  });
});

describe('whole-blob hand-off walk (real repo, issue #1445)', () => {
  const providerSource = (file: string): string => providerWithCompanions(file);
  const evidenceFor = (file: string): ProviderWriteEvidence =>
    collectWriteEvidence(providerSource(file), file, ['readCurrentState'], resolveCaseConvert);
  const ecsInterfaces = collectSdkInterfaces(
    resolve(repoRoot, 'node_modules/@aws-sdk/client-ecs/dist-types/models')
  );

  it('reports VpcLatticeConfigurations as delivered whole, which the shape pass relies on (PR #4324)', () => {
    const ecsService = NESTED_KEY_TARGETS.find((t) => t.resourceType === 'AWS::ECS::Service')!;
    const [svc] = loadReport([ecsService]).targets;
    expect(
      svc!.wholeDeliveredPaths.filter((p) => p.startsWith('VpcLatticeConfigurations.'))
    ).toEqual([
      'VpcLatticeConfigurations.AdvancedConfiguration',
      'VpcLatticeConfigurations.AdvancedConfiguration.AlternateTargetGroupArn',
      'VpcLatticeConfigurations.AdvancedConfiguration.ProductionListenerRule',
      'VpcLatticeConfigurations.AdvancedConfiguration.TestListenerRule',
      'VpcLatticeConfigurations.PortName',
      'VpcLatticeConfigurations.RoleArn',
      'VpcLatticeConfigurations.TargetGroupArn',
    ]);
  });

  it('credits the members of LinuxParameters, and ONLY through the walk', () => {
    const raw = evidenceFor('ecs-provider.ts');
    const handoff = 'containerDefinitions.linuxParameters';
    expect(raw.handoffScopes.has(handoff)).toBe(true);
    for (const member of [
      'capabilities',
      'devices',
      'tmpfs',
      'swappiness',
      'maxSwap',
      'sharedMemorySize',
      'initProcessEnabled',
      'capabilities.add',
      'capabilities.drop',
      'devices.hostPath',
      'tmpfs.mountOptions',
    ]) {
      const path = `${handoff}.${member}`;
      const parent = path.slice(0, path.lastIndexOf('.'));
      const terminal = path.slice(path.lastIndexOf('.') + 1);
      expect(
        raw.scopes.get(parent)?.has(terminal) ?? false,
        `${member} must have no per-member write`
      ).toBe(false);
      expect(isHandoffCovered(raw.handoffScopes, parent, terminal), `${member} must be credited`)
        .toBe(true);
    }
    expect(
      raw.scopes.get('containerDefinitions.portMappings')?.has('containerPortRange')
    ).toBe(true);
    // The direct write is stripped because otherwise wildcard credit and write credit are
    // indistinguishable.
    const strippedSource = providerSource('ecs-provider.ts').replace(
      /^\s*containerPortRange: m\['ContainerPortRange'\] as string \| undefined,\n/m,
      ''
    );
    expect(strippedSource).not.toBe(providerSource('ecs-provider.ts'));
    const stripped = collectWriteEvidence(
      strippedSource,
      'ecs-provider.ts',
      ['readCurrentState'],
      resolveCaseConvert
    );
    expect(stripped.scopes.get('containerDefinitions.portMappings')?.has('containerPortRange'))
      .toBe(false);
    expect(
      isHandoffCovered(
        stripped.handoffScopes,
        'containerDefinitions.portMappings',
        'containerPortRange'
      )
    ).toBe(false);
    expect(reachableSdkMemberNames('portMappings', ecsInterfaces).has('containerPortRange'))
      .toBe(true);
  });

  it('records the real ECS / API Gateway v2 hand-off points and skips the naming converters', () => {
    const ecs = allHandoffPoints(evidenceFor('ecs-provider.ts'));
    for (const point of [
      'linuxParameters',
      'repositoryCredentials',
      'systemControls',
      'extraHosts',
      'restartPolicy',
      'resourceRequirements',
      'runtimePlatform',
      'ephemeralStorage',
      'deploymentConfiguration',
    ]) {
      expect(ecs.has(point), point).toBe(true);
    }
    for (const point of ['containerDefinitions', 'loadBalancers', 'portMappings']) {
      expect(ecs.has(point), point).toBe(false);
    }
    const apigw = allHandoffPoints(evidenceFor('apigatewayv2-provider.ts'));
    for (const point of ['CorsConfiguration', 'DefaultRouteSettings', 'JwtConfiguration']) {
      expect(apigw.has(point), point).toBe(true);
    }
    const cloudfront = evidenceFor('cloudfront-distribution-provider.ts');
    expect(allHandoffPoints(cloudfront).has('DistributionConfig')).toBe(true);
    expect([...(cloudfront.handoffExclusions?.get('DistributionConfig') ?? [])]).toEqual([
      'ipv6enabled',
    ]);
  });

  it('holds the API Gateway v2 hand-off floor it declares', () => {
    const apigw = NESTED_KEY_TARGETS.find((t) => t.resourceType === 'AWS::ApiGatewayV2::Api')!;
    expect(apigw.minHandoffPoints, 'the probed target declares the floor').toBeDefined();
    const evidence = evidenceFor('apigatewayv2-provider.ts');
    expect(
      countExpandingHandoffPoints(
        evidence,
        collectSdkInterfaces(
          resolve(repoRoot, 'node_modules/@aws-sdk/client-apigatewayv2/dist-types/models')
        )
      )
    ).toBeGreaterThanOrEqual(apigw.minHandoffPoints!);
    expect(allHandoffPoints(evidence).size).toBeGreaterThan(20);
  });

  it('RED probe (#1520): the widened reverse-map exclusion withdraws a read-back write the old prefix-only exclusion kept', () => {
    const source = providerWithCompanions('s3-bucket-provider.ts');
    // Only the FORWARD write is stripped; the reverse read-back must keep its spelling.
    const regressed = source.replace(
      "sdkCriteria['SseKmsEncryptedObjects']",
      "sdkCriteria['XseKmsEncryptedObjects']"
    );
    expect(regressed).not.toBe(source);

    const oldExclusion = collectWriteEvidence(regressed, 's3-bucket-provider.ts', [
      'readCurrentState',
    ]);
    expect(writtenNames(oldExclusion).has('SseKmsEncryptedObjects')).toBe(true);

    const widened = collectWriteEvidence(regressed, 's3-bucket-provider.ts');
    expect(writtenNames(widened).has('SseKmsEncryptedObjects')).toBe(false);

    const clean = collectWriteEvidence(source, 's3-bucket-provider.ts');
    expect(writtenNames(clean).has('SseKmsEncryptedObjects')).toBe(true);
  });

  it('RED probe (#1540): dropping a lifecycle BUILDER mutation is caught at its scope', () => {
    const source = providerWithCompanions('s3-bucket-provider.ts');
    const regressed = source.replace(
      /^\s*sdkRule\.AbortIncompleteMultipartUpload = \{\n[^}]*\};\n/m,
      ''
    );
    expect(regressed).not.toBe(source);
    const stripped = collectWriteEvidence(regressed, 's3-bucket-provider.ts');
    expect(
      stripped.scopes.get('LifecycleConfiguration.Rules')?.has('AbortIncompleteMultipartUpload')
    ).toBe(false);
    const clean = collectWriteEvidence(source, 's3-bucket-provider.ts');
    expect(
      clean.scopes.get('LifecycleConfiguration.Rules')?.has('AbortIncompleteMultipartUpload')
    ).toBe(true);
    expect(
      clean.scopes.get('LifecycleConfiguration.Rules.AbortIncompleteMultipartUpload')?.has(
        'DaysAfterInitiation'
      )
    ).toBe(true);
  });

  it('the for-of taint hop registers a verbatim forward inside a config loop as a hand-off (#1540)', () => {
    const src = `
      class P {
        apply(properties) {
          const configs = properties['MetricsConfigurations'];
          for (const config of configs) {
            const tagFilters = config['TagFilters'];
            this.client.send(
              new Cmd({ MetricsConfiguration: { Filter: { And: { Tags: tagFilters } } } })
            );
          }
        }
      }
    `;
    const ev = collectWriteEvidence(src, 'p.ts');
    expect(ev.handoffScopes.has('MetricsConfiguration.Filter.And.Tags')).toBe(true);
    expect(ev.handoffScopes.has('MetricsConfiguration.Filter.And.TagFilters')).toBe(true);
  });
});

describe('real-code regression probes (per the repo checker rules)', () => {
  const cfTarget = NESTED_KEY_TARGETS.find(
    (t) => t.resourceType === 'AWS::CloudFront::Distribution'
  )!;
  const cfFixture = JSON.parse(
    readFileSync(
      resolve(repoRoot, 'tests/fixtures/cfn-schemas/AWS-CloudFront-Distribution.json'),
      'utf8'
    )
  ) as { nestedPropertyPaths: Record<string, string[]> };
  const cfSdkMembers = collectSdkMemberNames(
    resolve(repoRoot, 'node_modules/@aws-sdk/client-cloudfront/dist-types/models')
  );
  const cfSource = providerWithCompanions('cloudfront-distribution-provider.ts');
  it('SDK member parse floor holds (parser-regression fence)', () => {
    expect(cfSdkMembers.size).toBeGreaterThanOrEqual(50);
    expect(cfSdkMembers.has('ACMCertificateArn')).toBe(true);
  });

  const cfShapes = (
    cfFixture as unknown as { definitionShapes: Record<string, Record<string, string>> }
  ).definitionShapes;
  const cfInterfaces = collectSdkInterfaces(
    resolve(repoRoot, 'node_modules/@aws-sdk/client-cloudfront/dist-types/models')
  );

  it('flags the real provider with the Aliases wrap handling removed (array-vs-wrapper)', () => {
    const regressed = cfSource.replaceAll('Aliases', 'Xliases');
    const result = classifyTargetShapes(
      cfTarget,
      cfShapes,
      cfInterfaces,
      collectStringLiterals(regressed)
    );
    const hit = result.entries.find((e) => e.nestedKey === 'Aliases' && e.pass === 'wrapper');
    expect(hit?.bucket).toBe('array-vs-wrapper');
  });

  it('flags the real provider with the CachedMethods handling removed (definition-member-missing)', () => {
    const regressed = cfSource.replaceAll('CachedMethods', 'XachedMethods');
    const result = classifyTargetShapes(
      cfTarget,
      cfShapes,
      cfInterfaces,
      collectStringLiterals(regressed)
    );
    const hit = result.entries.find(
      (e) => e.nestedKey === 'CachedMethods' && e.pass === 'definition'
    );
    expect(hit?.bucket).toBe('definition-member-missing');
  });

  it('the unregressed real provider classifies both shape keys as provider-handled', () => {
    const result = classifyTargetShapes(
      cfTarget,
      cfShapes,
      cfInterfaces,
      collectStringLiterals(cfSource)
    );
    expect(
      result.entries.find((e) => e.nestedKey === 'Aliases' && e.pass === 'wrapper')?.bucket
    ).toBe('provider-handled');
    expect(
      result.entries.find((e) => e.nestedKey === 'CachedMethods' && e.pass === 'definition')
        ?.bucket
    ).toBe('provider-handled');
  });

  const s3Source = providerWithCompanions('s3-bucket-provider.ts');
  const cbSource = providerWithCompanions('codebuild-provider.ts');
  it('a purely NESTED write opens no root scope (#1464 — the #1448 bound, inverted)', () => {
    const { scopes } = collectWriteEvidence(`
      class P {
        a() { return { environment: { alpha: 1 } }; }
        b() { return { environment: { beta: 2 } }; }
        c() { return { logsConfig: { cloudWatchLogs: { groupName: 3 } } }; }
      }
    `);
    expect([...(scopes.get('environment') ?? [])].sort()).toEqual(['alpha', 'beta']);
    expect(scopes.has('cloudWatchLogs')).toBe(false);
    expect([...(scopes.get('logsConfig.cloudWatchLogs') ?? [])]).toEqual(['groupName']);
  });

  it('a collapsed scope index still records every written name (why the scope floor exists)', () => {
    const evidence = collectWriteEvidence(`
      const sdk = {
        source: external(a),
        environment: external(b),
        cache: external(c),
        artifacts: external(d),
      };
    `);
    expect([...writtenNames(evidence)].sort()).toEqual([
      'artifacts',
      'cache',
      'environment',
      'source',
    ]);
    expect([...evidence.scopes.values()].filter((v) => v.size > 0)).toHaveLength(0);
  });

  it('the unregressed BuildBatchConfig scope resolves through a let-bound literal', () => {
    const { scopes } = collectWriteEvidence(cbSource);
    expect([...(scopes.get('buildBatchConfig') ?? [])].sort()).toEqual([
      'batchReportMode',
      'combineArtifacts',
      'restrictions',
      'serviceRole',
      'timeoutInMins',
    ]);
    expect([...(scopes.get('buildBatchConfig.restrictions') ?? [])].sort()).toEqual([
      'computeTypesAllowed',
      'fleetsAllowed',
      'maximumBuildsAllowed',
    ]);
  });

  it('a scope resolves through a this.method(...) call returning a literal', () => {
    const { scopes } = collectWriteEvidence(cbSource);
    const scope = scopes.get('source');
    for (const member of ['type', 'location', 'gitCloneDepth', 'auth', 'buildStatusConfig']) {
      expect(scope?.has(member), member).toBe(true);
    }
    expect(scope?.has('resource')).toBe(false);
    expect([...(scopes.get('source.auth') ?? [])].sort()).toEqual(['resource', 'type']);
  });

  it('a scope resolves through an array .map(cb) callback literal', () => {
    const scope = collectWriteEvidence(cbSource).scopes.get('tags');
    expect([...(scope ?? [])].sort()).toEqual(['key', 'value']);
  });

  it('every write SHAPE the collector claims is anchored on REAL provider code', () => {
    const evidence = collectWriteEvidence(cbSource);
    expect(writtenNames(evidence).has('batchReportMode'), 'property assignment').toBe(true);
    expect(cbSource).toMatch(/^\s{4}buildBatchConfig,$/m);
    expect(writtenNames(evidence).has('buildBatchConfig'), 'shorthand property').toBe(true);
    // This is the only write of `OriginKeepaliveTimeout`, so it isolates element-access
    // assignment.
    const cfEvidence = collectWriteEvidence(cfSource, 'cloudfront-distribution-provider.ts');
    expect(cfSource).toContain("c['OriginKeepaliveTimeout'] = 5");
    expect(writtenNames(cfEvidence).has('OriginKeepaliveTimeout'), 'element access').toBe(true);
    // This is the only write of `client`, so it isolates property-access assignment.
    expect(cbSource).toContain('this.client = new CodeBuildClient(');
    expect(writtenNames(evidence).has('client'), 'property access').toBe(true);
  });

  it('the readCurrentState exclusion withdraws real reverse-map writes (#1393 item 2)', () => {
    const scoped = writtenNames(collectWriteEvidence(s3Source));
    const unscoped = writtenNames(collectWriteEvidence(s3Source, 's3-bucket-provider.ts', []));
    const ecsSource = providerWithCompanions('ecs-provider.ts');
    const ecsWithdrawn =
      writtenNames(collectWriteEvidence(ecsSource, 'ecs-provider.ts', [])).size -
      writtenNames(collectWriteEvidence(ecsSource)).size;
    expect(ecsWithdrawn).toBeGreaterThanOrEqual(40);

    const withdrawn = [...unscoped].filter((n) => !scoped.has(n)).sort();
    expect(withdrawn).toEqual([
      'AnalyticsConfigurations',
      'BucketEncryption',
      'BucketName',
      'ContinuationToken',
      'CorsConfiguration',
      'CorsRules',
      'DestinationBucketName',
      'EventBridgeEnabled',
      'ExposedHeaders',
      'Function',
      'IntelligentTieringConfigurations',
      'InventoryConfigurations',
      'LambdaConfigurations',
      'LogFilePrefix',
      'LoggingConfiguration',
      'MaxAge',
      'MetricsConfigurations',
      'Queue',
      'RedirectRule',
      'RoutingRuleCondition',
      'S3Key',
      'ServerSideEncryptionByDefault',
      'TagFilter',
      'Topic',
      'TransitionDate',
      'TransitionInDays',
    ]);
  });

  it('the reverse map no longer supplies LITERAL evidence either (#1448 comment item 2)', () => {
    const scoped = collectStringLiterals(cbSource, 'codebuild-provider.ts');
    const unscoped = collectStringLiterals(cbSource, 'codebuild-provider.ts', []);
    const withdrawn = [...unscoped].filter((n) => !scoped.has(n));
    for (const key of ['BucketOwnerAccess', 'Value']) {
      expect(withdrawn, key).toContain(key);
    }
  });
});

describe('refresh-cfn-schemas CLI guard (#1378 rider)', () => {
  const script = resolve(repoRoot, 'scripts/refresh-cfn-schemas.mjs');

  it('--help prints usage and exits 0 without fetching anything', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)(process.execPath, [script, '--help'], {
      timeout: 10_000,
    });
    expect(stdout).toContain('Usage:');
    expect(stdout).not.toContain('Refreshing CFn schemas');
    // Pins the log string so the negative assertion above cannot go vacuous after a reword.
    expect(readFileSync(script, 'utf8')).toContain('Refreshing CFn schemas');
  });

  it('an unknown flag exits 1 with usage on stderr instead of silently full-refetching', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    // The timeout matters: a guard regression would otherwise run a full live fetch.
    await expect(
      promisify(execFile)(process.execPath, [script, '--bogus'], { timeout: 10_000 })
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Usage:') });
  });

  it('a single-dash typo is rejected as a flag attempt, not a type filter', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await expect(
      promisify(execFile)(process.execPath, [script, '-only-missing'], { timeout: 10_000 })
    ).rejects.toMatchObject({ code: 1 });
  });
});

describe('target-table hygiene', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  it('every target with segmentRenames declares minWriteScopes, and only those do (#1448)', () => {
    for (const t of NESTED_KEY_TARGETS) {
      if (Object.keys(t.segmentRenames ?? {}).length > 0) {
        expect(t.minWriteScopes, `${t.resourceType} minWriteScopes`).toBeGreaterThan(0);
      } else {
        expect(
          t.minWriteScopes,
          `${t.resourceType} declares minWriteScopes without segmentRenames`
        ).toBeUndefined();
      }
    }
    expect(
      NESTED_KEY_TARGETS.filter((t) => t.segmentRenames !== undefined)
        .map((t) => t.resourceType)
        .sort()
    ).toEqual(['AWS::ECS::TaskDefinition', 'AWS::S3::Bucket']);
  });

  it('every target the hand-off walk delivers a path for declares minHandoffPoints (#1445 / PR #4324)', () => {
    const report = loadRealReport();
    const dependent = report.targets.filter((t) => t.wholeDeliveredPaths.length > 0);
    for (const t of dependent) {
      const declared = NESTED_KEY_TARGETS.find((d) => d.resourceType === t.resourceType);
      expect(declared?.minHandoffPoints, `${t.resourceType} minHandoffPoints`).toBeGreaterThanOrEqual(
        1
      );
    }
    expect(dependent.map((t) => t.resourceType)).toEqual(
      expect.arrayContaining([
        'AWS::CloudWatch::AnomalyDetector',
        'AWS::ECS::Service',
        'AWS::ECS::TaskDefinition',
        'AWS::S3::Bucket',
        'AWS::CloudFront::Distribution',
        'AWS::ApiGatewayV2::Api',
        'AWS::Events::Rule',
        'AWS::Glue::Job',
        'AWS::Lambda::EventSourceMapping',
      ])
    );
  });

  const HYGIENE_PROBE_TIMEOUT_MS = CONTENDED_CASE_TIMEOUT_MS;

  it('the write-walk floors are calibrated to their measured yields (#1445)', () => {
    const declared = NESTED_KEY_TARGETS.filter(
      (t) => t.minWriteScopes !== undefined || t.minHandoffPoints !== undefined
    );
    expect(declared.length, 'no target declares a walk floor').toBeGreaterThan(0);
    const evidenceByFile = new Map<string, ProviderWriteEvidence>();
    const interfacesByPackage = new Map<string, ReturnType<typeof collectSdkInterfaces>>();
    for (const target of declared) {
      let evidence = evidenceByFile.get(target.providerFile);
      if (evidence === undefined) {
        evidence = collectWriteEvidence(
          providerWithCompanions(target.providerFile),
          target.providerFile,
          REVERSE_MAP_FUNCTION_PREFIXES,
          resolveCaseConvert
        );
        evidenceByFile.set(target.providerFile, evidence);
      }
      const label = target.resourceType;
      if (target.minWriteScopes !== undefined) {
        const scopes = [...evidence.scopes.values()].filter((s) => s.size > 0).length;
        expect(target.minWriteScopes, `${label} minWriteScopes above yield`).toBeLessThanOrEqual(
          scopes
        );
        expect(target.minWriteScopes, `${label} minWriteScopes too slack`).toBeGreaterThanOrEqual(
          Math.floor(scopes * 0.25)
        );
      }
      if (target.minHandoffPoints !== undefined) {
        let interfaces = interfacesByPackage.get(target.sdkClientPackage);
        if (interfaces === undefined) {
          interfaces = collectSdkInterfaces(
            resolve(repoRoot, `node_modules/${target.sdkClientPackage}/dist-types/models`)
          );
          interfacesByPackage.set(target.sdkClientPackage, interfaces);
        }
        const expanding = countExpandingHandoffPoints(evidence, interfaces);
        expect(target.minHandoffPoints, `${label} minHandoffPoints above yield`).toBeLessThanOrEqual(
          expanding
        );
        expect(target.minHandoffPoints, `${label} minHandoffPoints`).toBeGreaterThanOrEqual(1);
      }
    }
  }, HYGIENE_PROBE_TIMEOUT_MS);

  it('every minNestedKeys floor is calibrated to the PATH unit (#1448 / #1464)', () => {
    const report = loadRealReport();
    for (const t of NESTED_KEY_TARGETS) {
      const audited = report.targets.find((r) => r.resourceType === t.resourceType)!.nestedKeyCount;
      if (audited >= 3) {
        expect(t.minNestedKeys, `${t.resourceType} floor at or above yield`).toBeLessThan(audited);
      } else {
        expect(t.minNestedKeys, `${t.resourceType} floor above yield`).toBeLessThanOrEqual(audited);
      }
      if (audited >= 5) {
        expect(t.minNestedKeys, `${t.resourceType} floor too slack`).toBeGreaterThanOrEqual(
          Math.floor(audited * 0.6)
        );
      }
    }
  }, HYGIENE_PROBE_TIMEOUT_MS);

  it('every allow-list entry names a target resource type', () => {
    const targetTypes = new Set(NESTED_KEY_TARGETS.map((t) => t.resourceType));
    for (const key of NESTED_KEY_ALLOW_LIST.keys()) {
      const [type] = key.split('#');
      expect(targetTypes.has(type!), key).toBe(true);
    }
  });
});

describe('input-reachable interface resolution', () => {
  const iface = (members: Record<string, SdkMemberType>): Map<string, SdkMemberType> =>
    new Map(Object.entries(members));

  const sdk = new Map<string, Map<string, SdkMemberType>>([
    [
      'CreateConnectionRequest',
      iface({ ConnectionInput: { kind: 'ref', refName: 'ConnectionInput' } }),
    ],
    [
      'ConnectionInput',
      iface({
        AuthenticationConfiguration: {
          kind: 'ref',
          refName: 'AuthenticationConfigurationInput',
        },
      }),
    ],
    [
      'AuthenticationConfigurationInput',
      iface({ AuthenticationType: { kind: 'scalar' }, BasicAuthenticationCredentials: { kind: 'scalar' } }),
    ],
    ['AuthenticationConfiguration', iface({ AuthenticationType: { kind: 'scalar' } })],
    // `ChangeDetail` must have no input-root suffix, so that only the array edge can reach it.
    ['BatchRequest', iface({ Changes: { kind: 'array', refName: 'ChangeDetail' } })],
    ['ChangeDetail', iface({ Action: { kind: 'scalar' } })],
    ['Retry', iface({ MaxAttempts: { kind: 'scalar' }, OnlyOnExact: { kind: 'scalar' } })],
    ['RetryInput', iface({ MaxAttempts: { kind: 'scalar' } })],
    ['StartRequest', iface({ Retry: { kind: 'ref', refName: 'Retry' }, R2: { kind: 'ref', refName: 'RetryInput' } })],
    ['OrphanShape', iface({ Whatever: { kind: 'scalar' } })],
  ]);

  it('walks ref AND array edges out of the input roots', () => {
    const reachable = inputReachableInterfaces(sdk);
    expect([...reachable].sort()).toEqual([
      'AuthenticationConfigurationInput',
      'BatchRequest',
      'ChangeDetail',
      'ConnectionInput',
      'CreateConnectionRequest',
      'Retry',
      'RetryInput',
      'StartRequest',
    ]);
    expect(reachable.has('ChangeDetail')).toBe(true);
    expect(reachable.has('AuthenticationConfiguration')).toBe(false);
    expect(reachable.has('OrphanShape')).toBe(false);
  });

  it('prefers the exact name when BOTH spellings are input-reachable', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('Retry', sdk, reachable);
    expect(resolved?.name).toBe('Retry');
    expect(resolved?.via).toBe('exact');
    expect(resolved?.members.has('OnlyOnExact')).toBe(true);
  });

  it('prefers the input-reachable twin when the exact name is response-only', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('AuthenticationConfiguration', sdk, reachable);
    expect(resolved?.name).toBe('AuthenticationConfigurationInput');
    expect(resolved?.via).toBe('Input');
    expect(resolved?.members.has('BasicAuthenticationCredentials')).toBe(true);
  });

  it('keeps the exact match when it IS input-reachable', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('ConnectionInput', sdk, reachable);
    expect(resolved?.name).toBe('ConnectionInput');
    expect(resolved?.via).toBe('exact');
  });

  it('falls back to the exact match when NEITHER candidate is input-reachable', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('OrphanShape', sdk, reachable);
    expect(resolved?.name).toBe('OrphanShape');
    expect(resolved?.via).toBe('exact-unreachable');
    expect(resolveDefinitionInterface('ConnectionInput', sdk, reachable)?.via).toBe('exact');
  });

  it('REFUSES a twin that shares too few members with the exact shape', () => {
    const unrelated = new Map<string, Map<string, SdkMemberType>>([
      ['ListRequest', iface({ F: { kind: 'ref', refName: 'FilterType' } })],
      ['Filter', iface({ Key: { kind: 'scalar' }, Values: { kind: 'array' } })],
      ['FilterType', iface({ Unit: { kind: 'scalar' }, Precision: { kind: 'scalar' } })],
    ]);
    const reachable = inputReachableInterfaces(unrelated);
    const resolved = resolveDefinitionInterface('Filter', unrelated, reachable);
    expect(resolved?.name).toBe('Filter');
    expect(resolved?.via).toBe('exact-unreachable');
    const related = new Map(unrelated);
    related.set('FilterType', iface({ Key: { kind: 'scalar' }, Unit: { kind: 'scalar' } }));
    expect(resolveDefinitionInterface('Filter', related, inputReachableInterfaces(related))?.name).toBe(
      'FilterType'
    );

    const empty = new Map(unrelated);
    empty.set('Filter', iface({}));
    expect(resolveDefinitionInterface('Filter', empty, inputReachableInterfaces(empty))?.via).toBe(
      'exact-unreachable'
    );
  });

  it('follows a MAP-VALUE edge, so a shape carried only as a map value is reachable', () => {
    const mapped = new Map<string, Map<string, SdkMemberType>>([
      [
        'CreateRouteRequest',
        iface({ Params: { kind: 'ref', refName: 'Record', valueRefName: 'Constraint' } }),
      ],
      ['Constraint', iface({ Required: { kind: 'scalar' } })],
    ]);
    expect(inputReachableInterfaces(mapped).has('Constraint')).toBe(true);
  });

  it('resolves nothing when the definition names no interface at all', () => {
    const reachable = inputReachableInterfaces(sdk);
    expect(resolveDefinitionInterface('NoSuchThing', sdk, reachable)).toBeUndefined();
  });

  it('reports the interface it CONSULTED, not the definition name', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { AuthenticationConfiguration: { NotAMember: 'scalar' } },
      new Map([...sdk, ['SomeOtherShape', iface({ NotAMember: { kind: 'scalar' } })]]),
      new Set(),
      new Map()
    );
    const missing = result.entries.filter((e) => e.bucket === 'definition-member-missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.sdkDetail).toContain('`AuthenticationConfigurationInput`');
    expect(missing[0]!.sdkDetail).not.toContain('`AuthenticationConfiguration` has');
  });

  it('clears a member that exists only on the request twin', () => {
    const result = classifyTargetShapes(
      exactTarget,
      { AuthenticationConfiguration: { BasicAuthenticationCredentials: 'scalar' } },
      sdk,
      new Set(),
      new Map()
    );
    expect(result.entries.filter((e) => e.bucket === 'definition-member-missing')).toEqual([]);
  });
});

describe('input-root suffixes beyond `Input`', () => {
  const iface = (members: Record<string, SdkMemberType>): Map<string, SdkMemberType> =>
    new Map(Object.entries(members));

  const sdk = new Map<string, Map<string, SdkMemberType>>([
    ['UpdateGroupType', iface({ Members: { kind: 'array', refName: 'GroupMember' } })],
    ['GroupMember', iface({ Weight: { kind: 'scalar' } })],
    ['SendMessage', iface({ Body: { kind: 'ref', refName: 'BodyPart' } })],
    ['BodyPart', iface({ Text: { kind: 'scalar' } })],
    ['DoThingCommandInput', iface({ Opt: { kind: 'scalar' } })],
    // `CommandInput` names also end in `Input`, so only a twin lookup can detect that suffix being
    // removed.
    ['Widget', iface({ Shared: { kind: 'scalar' } })],
    ['WidgetCommandInput', iface({ Shared: { kind: 'scalar' }, OnlyOnCommandInput: { kind: 'scalar' } })],
    ['Policy', iface({ Version: { kind: 'scalar' } })],
    ['PolicyRequest', iface({ Version: { kind: 'scalar' }, Statements: { kind: 'array' } })],
    ['PolicyInput', iface({ SomethingElse: { kind: 'scalar' } })],
    ['AttachRequest', iface({ Policy: { kind: 'ref', refName: 'PolicyRequest' } })],
  ]);

  it('seeds every suffix in the list as a root', () => {
    const reachable = inputReachableInterfaces(sdk);
    for (const root of ['UpdateGroupType', 'SendMessage', 'DoThingCommandInput', 'AttachRequest']) {
      expect(reachable.has(root), `${root} is not seeded as an input root`).toBe(true);
    }
    expect(reachable.has('GroupMember')).toBe(true);
    expect(reachable.has('BodyPart')).toBe(true);
  });

  it('resolves a twin through a NON-`Input` suffix', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('Policy', sdk, reachable);
    expect(resolved?.name).toBe('PolicyRequest');
    expect(resolved?.via).toBe('Request');
  });

  it('resolves a twin through the `CommandInput` suffix', () => {
    const reachable = inputReachableInterfaces(sdk);
    const resolved = resolveDefinitionInterface('Widget', sdk, reachable);
    expect(resolved?.name).toBe('WidgetCommandInput');
    expect(resolved?.via).toBe('CommandInput');
    expect(resolved?.members.has('OnlyOnCommandInput')).toBe(true);
  });

  it('takes the suffixes in list order, so `Request` beats `Input`', () => {
    const reachable = inputReachableInterfaces(sdk);
    expect(resolveDefinitionInterface('Policy', sdk, reachable)?.members.has('Statements')).toBe(
      true
    );
    expect(resolveDefinitionInterface('Policy', sdk, reachable)?.members.has('SomethingElse')).toBe(
      false
    );
  });

  it('does NOT rebind a definition that matches no interface at all', () => {
    const reachable = inputReachableInterfaces(sdk);
    // Both names need a twin that would be taken without the gate, or the assertions are vacuous.
    expect(resolveDefinitionInterface('UpdateGroup', sdk, reachable)).toBeUndefined();
    expect(resolveDefinitionInterface('Attach', sdk, reachable)).toBeUndefined();
  });
});

describe('the two INPUT_ROOT_SUFFIXES lists stay in step', () => {
  it('declares the same suffixes as scripts/offline-property-evidence.ts', async () => {
    const read = async (rel: string) => {
      const src = readFileSync(resolve(repoRoot, rel), 'utf8');
      const m = /const INPUT_ROOT_SUFFIXES = \[([^\]]+)\]/.exec(src);
      expect(m, `${rel} no longer declares INPUT_ROOT_SUFFIXES as a literal array`).not.toBeNull();
      return m![1]
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter((s) => s.length > 0);
    };
    const critic = await read('scripts/gen-nested-key-coverage.ts');
    const evidence = await read('scripts/offline-property-evidence.ts');
    expect(critic).toEqual(['Request', 'Input', 'CommandInput', 'Type', 'Message']);
    expect(critic).toEqual(evidence);
  });
});
