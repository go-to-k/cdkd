/** Probes must never write to src/: mutating ones run on a scratch copy via --providers-dir=. */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  FLOORS,
  OMITS_UPDATE_CONTEXT,
  SELF_PROBE_CASES,
  buildReport,
  findViolations,
  runSelfProbes,
} from '../../../scripts/check-provider-update-context.ts';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/check-provider-update-context.ts');
const PROVIDERS_DIR = join(REPO_ROOT, 'src/provisioning/providers');
const SPAWN_TIMEOUT_MS = 60_000;

/**
 * CustomResourceProvider is constructed by ProviderRegistry itself, so registerAllProviders never
 * registers it.
 */
const UNREGISTERED_PROVIDER_CLASSES = ['CustomResourceProvider'];

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function copyProvidersTree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-2613-probe-'));
  scratchDirs.push(dir);
  const dest = join(dir, 'providers');
  cpSync(PROVIDERS_DIR, dest, { recursive: true });
  return dest;
}

function mutate(dir: string, file: string, from: string, to: string): void {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  expect(text.split(from).length - 1, `probe anchor must be unique in ${file}`).toBe(1);
  writeFileSync(path, text.replace(from, to));
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runArgs(args: readonly string[], env: NodeJS.ProcessEnv = {}): RunResult {
  const proc = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
    // it()'s timeout cannot interrupt a synchronous spawn, so the spawn needs its own.
    timeout: SPAWN_TIMEOUT_MS,
  });
  expect(proc.error, 'the checker must be spawnable').toBeUndefined();
  return proc;
}

function runCheck(providersDir: string, env: NodeJS.ProcessEnv = {}): RunResult {
  return runArgs([`--providers-dir=${providersDir}`], env);
}

const FIVE_PARAM_UPDATE = `  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<ResourceUpdateResult> {`;

const SIX_PARAM_UPDATE = `  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {`;

const SYNTHETIC_OMITTER = 'SyntheticOmitterProvider';
const SYNTHETIC_FILE = 'zzz-synthetic-omitter-provider.ts';
const SYNTHETIC_IMPORT_ANCHOR = '// synthetic-imports\n';
const IMPORT_UPDATE_CONTEXT = "import type { UpdateContext } from '../../types/resource.js';\n";

function withSyntheticOmitter(dir: string): string {
  writeFileSync(
    join(dir, SYNTHETIC_FILE),
    `${SYNTHETIC_IMPORT_ANCHOR}export class ${SYNTHETIC_OMITTER} implements ResourceProvider {
  async create(a: string): Promise<void> {}
${FIVE_PARAM_UPDATE}
    return {};
  }
  async delete(a: string): Promise<void> {}
}
`
  );
  return dir;
}

const report = buildReport(PROVIDERS_DIR);

describe('provider UpdateContext fence — the real tree', () => {
  it('the checker classifies its input (coverage floors)', () => {
    expect(report.files.length).toBeGreaterThanOrEqual(FLOORS.files);
    expect(report.classes.length).toBeGreaterThanOrEqual(FLOORS.providerClasses);
    expect(report.declaring.length).toBeGreaterThanOrEqual(FLOORS.declaring);
    expect(report.classes.length).toBe(report.declaring.length + report.omitting.length);
  });

  it('refuses nothing — every provider shape in the tree is modelled', () => {
    expect(report.refusals).toEqual([]);
  });

  it('the recorded omitting set is exactly what the tree holds', () => {
    expect(findViolations(report, OMITS_UPDATE_CONTEXT).map((f) => f.message)).toEqual([]);
    expect([...report.omitting].sort()).toEqual([...OMITS_UPDATE_CONTEXT].sort());
  });

  it('the allow-list is sorted and free of duplicates', () => {
    expect([...OMITS_UPDATE_CONTEXT]).toEqual([...OMITS_UPDATE_CONTEXT].sort());
    expect(new Set(OMITS_UPDATE_CONTEXT).size).toBe(OMITS_UPDATE_CONTEXT.length);
  });

  it('pins the providers that DECLARE the parameter, by name', () => {
    expect([...report.declaring].sort()).toEqual([
      'ACMCertificateProvider',
      'ASGProvider',
      'AgentCoreBrowserProvider',
      'AgentCoreCodeInterpreterProvider',
      'AgentCoreEvaluatorProvider',
      'AgentCoreRuntimeProvider',
      'ApiGatewayProvider',
      'ApiGatewayV2Provider',
      'AppConfigEnvironmentProvider',
      'AppSyncProvider',
      'BudgetsBudgetProvider',
      'CloudFrontDistributionProvider',
      'CloudFrontOACProvider',
      'CloudFrontOAIProvider',
      'CloudTrailProvider',
      'CloudWatchAlarmProvider',
      'CloudWatchAnomalyDetectorProvider',
      'CodeBuildProvider',
      'CodeCommitRepositoryProvider',
      'CognitoUserPoolProvider',
      'ConnectInstanceProvider',
      'CustomResourceProvider',
      'DLMLifecyclePolicyProvider',
      'DocDBProvider',
      'DocDBSubnetGroupProvider',
      'DynamoDBGlobalTableProvider',
      'DynamoDBTableProvider',
      'EC2Provider',
      'EC2TransitGatewayMeteringPolicyProvider',
      'EC2VPCEndpointProvider',
      'EC2VPNGatewayRoutePropagationProvider',
      'ECRProvider',
      'ECSProvider',
      'EFSProvider',
      'ELBv2ListenerCertificateProvider',
      'ELBv2Provider',
      'EMRClusterProvider',
      'EMRInstanceFleetConfigProvider',
      'EMRInstanceGroupConfigProvider',
      'ElastiCacheProvider',
      'EmulatorLambdaAliasProvider',
      'EmulatorLambdaVersionProvider',
      'EmulatorListenerRuleProvider',
      'EmulatorRDSParameterGroupProvider',
      'EmulatorSecretResourcePolicyProvider',
      'EmulatorSecretRotationScheduleProvider',
      'EmulatorSecretTargetAttachmentProvider',
      'EventBridgeArchiveProvider',
      'EventBridgeBusProvider',
      'EventBridgeRuleProvider',
      'FSxFileSystemProvider',
      'FirehoseProvider',
      'FraudDetectorDetectorProvider',
      'GameLiftGameServerGroupProvider',
      'GlueConnectionProvider',
      'GlueCrawlerProvider',
      'GlueJobProvider',
      'GlueProvider',
      'GlueSecurityConfigurationProvider',
      'GlueTriggerProvider',
      'GlueWorkflowProvider',
      'IAMAccessKeyProvider',
      'IAMInstanceProfileProvider',
      'IAMManagedPolicyProvider',
      'IAMPolicyProvider',
      'IAMRoleProvider',
      'IAMUserGroupProvider',
      'KMSProvider',
      'KinesisStreamConsumerProvider',
      'KinesisStreamProvider',
      'LakeFormationDataLakeSettingsProvider',
      'LambdaEventInvokeConfigProvider',
      'LambdaEventSourceMappingProvider',
      'LambdaFunctionProvider',
      'LambdaLayerVersionProvider',
      'LambdaMicrovmImageProvider',
      'LambdaNetworkConnectorProvider',
      'LambdaPermissionProvider',
      'LambdaUrlProvider',
      'LambdaWebFunctionEndpointProvider',
      'LambdaWebFunctionRevisionProvider',
      'LightsailAlarmProvider',
      'LogsDeliveryDestinationProvider',
      'LogsDeliveryProvider',
      'LogsDeliverySourceProvider',
      'LogsLogGroupProvider',
      'NeptuneProvider',
      'NestedStackProvider',
      'PipesPipeProvider',
      'RDSDBProxyEndpointProvider',
      'RDSDBProxyProvider',
      'RDSDBProxyTargetGroupProvider',
      'RDSProvider',
      'Route53Provider',
      'S3BucketPolicyProvider',
      'S3BucketProvider',
      'S3DirectoryBucketProvider',
      'S3TablesProvider',
      'S3VectorsProvider',
      'SNSSubscriptionProvider',
      'SNSTopicPolicyProvider',
      'SNSTopicProvider',
      'SQSQueuePolicyProvider',
      'SQSQueueProvider',
      'SSMDocumentProvider',
      'SSMParameterProvider',
      'SchedulerScheduleProvider',
      'SecretsManagerSecretProvider',
      'ServiceDiscoveryProvider',
      'StepFunctionsProvider',
      'WAFv2WebACLProvider',
      'WaitConditionHandleProvider',
      'WaitConditionProvider',
    ]);
  });

  it('the two non-async update() providers are classified, not skipped', () => {
    const byName = new Map(report.classes.map((c) => [c.name, c.verdict]));
    expect(byName.get('ServiceDiscoveryProvider')).toBe('declares');
    expect(byName.get('EFSProvider')).toBe('declares');
  });
});

describe('provider UpdateContext fence — the runtime witness', () => {
  const registered = new Map<string, ResourceProvider>();
  const recorder = {
    register(_type: string, provider: ResourceProvider): void {
      registered.set(provider.constructor.name, provider);
    },
  } as unknown as ProviderRegistry;
  loadProviderRegistries(recorder, recorder);

  const staticVerdicts = new Map(report.classes.map((c) => [c.name, c.verdict]));

  it('registers a plausible number of distinct provider classes', () => {
    expect(registered.size).toBeGreaterThanOrEqual(
      FLOORS.providerClasses - UNREGISTERED_PROVIDER_CLASSES.length
    );
  });

  it('every registered provider is one the source scan found', () => {
    const missing = [...registered.keys()].filter((name) => !staticVerdicts.has(name));
    expect(
      missing,
      'a provider the deploy engine can route update() to is invisible to the source scan — it is defined outside src/provisioning/providers/, or inherits update() from a base class'
    ).toEqual([]);
  });

  it('every provider class the scan found is registered, or pinned as unregistered', () => {
    const unregistered = report.classes
      .map((c) => c.name)
      .filter((name) => !registered.has(name))
      .sort();
    expect(unregistered).toEqual([...UNREGISTERED_PROVIDER_CLASSES].sort());
  });

  it('the runtime arity agrees with the source verdict for every provider', () => {
    const disagreements: string[] = [];
    for (const [name, provider] of registered) {
      const runtime = provider.update.length >= 6 ? 'declares' : 'omits';
      // No `&&` guard: a missing static verdict must count as a disagreement, or a scan collapse
      // passes vacuously.
      const asStatic = staticVerdicts.get(name) ?? 'MISSING FROM THE SOURCE SCAN';
      if (runtime !== asStatic) {
        disagreements.push(
          `${name}: source says ${asStatic}, update.length is ${provider.update.length}`
        );
      }
    }
    expect(disagreements).toEqual([]);
  });

  it("every provider's declared parameter count matches its verdict", () => {
    for (const cls of report.classes) {
      expect(cls.updateParams, `${cls.name} (${cls.file})`).toBe(
        cls.verdict === 'declares' ? 6 : 5
      );
    }
  });

  it('a 7-parameter update() is refused, never classified with arity 7', () => {
    const dir = copyProvidersTree();
    writeFileSync(
      join(dir, 'zzz-seven-param.ts'),
      `import type { UpdateContext } from '../../types/resource.js';
export class SevenParamProvider {
  async create(a: string): Promise<void> {}
  async update(
    a: string, b: string, c: string, d: object, e: object,
    context: UpdateContext,
    extra: string
  ): Promise<void> {}
  async delete(a: string): Promise<void> {}
}
`
    );
    const scratch = buildReport(dir);
    expect(scratch.classes.map((c) => c.name)).not.toContain('SevenParamProvider');
    expect(scratch.refusals.map((r) => r.name)).toContain('SevenParamProvider');
    for (const cls of scratch.classes) {
      expect(cls.updateParams, `${cls.name} (${cls.file})`).toBe(
        cls.verdict === 'declares' ? 6 : 5
      );
    }
  });

  it('the runtime omitting set matches the recorded worklist', () => {
    const omitting = [...registered.entries()]
      .filter(([, provider]) => provider.update.length < 6)
      .map(([name]) => name)
      .sort();
    expect(omitting).toEqual([...OMITS_UPDATE_CONTEXT].sort());
  });
});

describe('provider UpdateContext fence — the checker still discriminates', () => {
  it('every self-probe case reaches its expected verdict', () => {
    expect(runSelfProbes(PROVIDERS_DIR)).toEqual([]);
  });

  it('the self-probe corpus covers every verdict INCLUDING the failing ones', () => {
    const expectations = new Set(SELF_PROBE_CASES.map((c) => c.expect));
    expect([...expectations].sort()).toEqual(['declares', 'ignored', 'omits', 'refused']);
    // Exact count on purpose: a slack floor lets cases vanish. Raise it when adding one.
    expect(SELF_PROBE_CASES.length).toBe(38);
    const unreasoned = SELF_PROBE_CASES.filter(
      (c) => c.expect === 'refused' && (c.expectReason ?? '') === ''
    ).map((c) => c.label);
    expect(unreasoned).toEqual([]);
  });

  it('the corpus covers every hole review PROVED was fail-open', () => {
    const labels = SELF_PROBE_CASES.map((c) => c.label);
    for (const needle of [
      'REST 6th parameter',
      'class EXPRESSION',
      'declaring ONLY update',
      'mytypes/resource.js',
      'NON-function property',
      'STRING-LITERAL member names',
      'COMPUTED member name over a string literal',
      'unresolvable COMPUTED member name',
      'STATIC update is not credited',
      'SUBCLASS short of the triple',
      'DEFAULTED update parameter',
      'STATIC helper beside a real instance update',
      'declaring NONE of the three is ignored',
      'CONTROL: a static factory',
      'CONTROL: a `get create()` accessor',
      'CONTROL: an options bag',
      'CONTROL: `class LruCache extends Map`',
      'CONTROL: a factory subclass declaring only `create`',
      'subclass naming `update` in an unreadable shape IS refused',
    ]) {
      expect(labels.filter((l) => l.includes(needle)).length, needle).toBe(1);
    }
  });

  it('the SPAWNED binary consults the self-probe before reading the tree', () => {
    const result = runCheck(PROVIDERS_DIR, { CDKD_SELF_PROBE_FORCE_FAIL: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('self-probe FAILED');
    expect(result.stderr).toContain('the real-tree result below is meaningless');
  }, SPAWN_TIMEOUT_MS);

  it('refuses a mistyped flag rather than reading it as a pass', () => {
    for (const arg of ['--porviders-dir=/tmp', '--providers-dir=']) {
      const proc = runArgs([arg]);
      expect(proc.status, `\`${arg}\` must be refused`).toBe(2);
      expect(proc.stdout).toBe('');
    }
  }, SPAWN_TIMEOUT_MS);

  it('the unmutated copy is green (the probes below start from a pass)', () => {
    const result = runCheck(copyProvidersTree());
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  }, SPAWN_TIMEOUT_MS);

  it('a NEW provider written without the parameter fails, naming it', () => {
    const dir = copyProvidersTree();
    writeFileSync(
      join(dir, 'zzz-new-provider.ts'),
      `export class BrandNewProvider {
  async create(a: string): Promise<void> {}
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<void> {}
  async delete(a: string): Promise<void> {}
}
`
    );
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[new-omitting]');
    expect(result.stderr).toContain('BrandNewProvider');
    expect(result.stderr).toContain('Declare the parameter');
  }, SPAWN_TIMEOUT_MS);

  it('a DECLARING provider that loses the parameter fails, naming it', () => {
    const dir = copyProvidersTree();
    // S3BucketProvider's update() is not `async`, so the anchors drop that keyword.
    const sync = (text: string): string => text.replace('async update(', 'update(');
    mutate(dir, 's3-bucket-provider.ts', sync(SIX_PARAM_UPDATE), sync(FIVE_PARAM_UPDATE));
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[new-omitting]');
    expect(result.stderr).toContain('S3BucketProvider');
  }, SPAWN_TIMEOUT_MS);

  it('the synthetic subject is green when allow-listed (the arms below start from a pass)', () => {
    const dir = withSyntheticOmitter(copyProvidersTree());
    const scratch = buildReport(dir);
    expect(scratch.omitting).toEqual([SYNTHETIC_OMITTER]);
    expect(findViolations(scratch, [SYNTHETIC_OMITTER])).toEqual([]);
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[new-omitting]');
    expect(result.stderr).toContain(SYNTHETIC_OMITTER);
  }, SPAWN_TIMEOUT_MS);

  it('an OMITTING provider that gains the parameter fails with the good news', () => {
    const dir = withSyntheticOmitter(copyProvidersTree());
    mutate(dir, SYNTHETIC_FILE, FIVE_PARAM_UPDATE, SIX_PARAM_UPDATE);
    mutate(dir, SYNTHETIC_FILE, SYNTHETIC_IMPORT_ANCHOR, IMPORT_UPDATE_CONTEXT);
    const findings = findViolations(buildReport(dir), [SYNTHETIC_OMITTER]);
    expect(findings.map((f) => f.kind)).toEqual(['newly-declaring']);
    expect(findings[0].message).toContain('good news');
    expect(findings[0].message).toContain(SYNTHETIC_OMITTER);
  });

  it('a RENAMED provider leaves a stale allow-list entry and fails', () => {
    const dir = withSyntheticOmitter(copyProvidersTree());
    mutate(
      dir,
      SYNTHETIC_FILE,
      `export class ${SYNTHETIC_OMITTER} implements ResourceProvider {`,
      'export class SyntheticRenamedProvider implements ResourceProvider {'
    );
    const findings = findViolations(buildReport(dir), [SYNTHETIC_OMITTER]);
    expect(findings.map((f) => f.kind).sort()).toEqual(['new-omitting', 'stale-entry']);
    const stale = findings.find((f) => f.kind === 'stale-entry');
    expect(stale?.message).toContain(SYNTHETIC_OMITTER);
    const fresh = findings.find((f) => f.kind === 'new-omitting');
    expect(fresh?.message).toContain('SyntheticRenamedProvider');
  });

  it('a 6th parameter typed `unknown` is REFUSED, not counted as declaring', () => {
    const dir = withSyntheticOmitter(copyProvidersTree());
    mutate(
      dir,
      SYNTHETIC_FILE,
      FIVE_PARAM_UPDATE,
      `  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: unknown
  ): Promise<ResourceUpdateResult> {`
    );
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[refusal]');
    expect(result.stderr).toContain(SYNTHETIC_OMITTER);
    expect(result.stderr).toContain('not `UpdateContext`');
    const findings = findViolations(buildReport(dir), [SYNTHETIC_OMITTER]);
    expect(findings.map((f) => f.kind)).toEqual(['refusal']);
    expect(findings.map((f) => f.message).join('\n')).not.toContain('no longer exist');
  }, SPAWN_TIMEOUT_MS);

  it('a provider in a `.mts` file is SCANNED, not skipped', () => {
    const dir = copyProvidersTree();
    writeFileSync(
      join(dir, 'zzz-x-provider.mts'),
      `export class MtsOnlyProvider {
  async create(a: string): Promise<void> {}
  async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
  async delete(a: string): Promise<void> {}
}
`
    );
    const scratch = buildReport(dir);
    expect(scratch.files).toContain('zzz-x-provider.mts');
    expect(scratch.classes.map((c) => c.name)).toContain('MtsOnlyProvider');
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MtsOnlyProvider');
  }, SPAWN_TIMEOUT_MS);

  it('a provider hidden in a SUBDIRECTORY is refused, not scanned past', () => {
    const dir = copyProvidersTree();
    mkdirSync(join(dir, 'nested'));
    writeFileSync(
      join(dir, 'nested', 'hidden-provider.ts'),
      `export class HiddenProvider {
  async create(a: string): Promise<void> {}
  async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
  async delete(a: string): Promise<void> {}
}
`
    );
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[refusal]');
    expect(result.stderr).toContain('nested/');
    expect(result.stderr).toContain('not recursive');
  }, SPAWN_TIMEOUT_MS);

  it('a provider in a MODULE split sibling directory is scanned, not skipped (#5835)', () => {
    const dir = copyProvidersTree();
    writeFileSync(
      join(dir, 'deletion-protection-compensation', 'nested-hidden-provider.ts'),
      `export class ModuleSiblingHiddenProvider {
  async create(a: string): Promise<void> {}
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<void> {}
  async delete(a: string): Promise<void> {}
}
`
    );
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[new-omitting]');
    expect(result.stderr).toContain('ModuleSiblingHiddenProvider');
  }, SPAWN_TIMEOUT_MS);

  it('two provider classes sharing a name fail — the list cannot address either', () => {
    const dir = copyProvidersTree();
    mutate(
      dir,
      'wait-condition-handle-provider.ts',
      'export class WaitConditionHandleProvider implements ResourceProvider {',
      'export class KMSProvider implements ResourceProvider {'
    );
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[duplicate-name]');
    expect(result.stderr).toContain('KMSProvider');
  }, SPAWN_TIMEOUT_MS);

  it('an emptied provider tree fails on the floors instead of passing vacuously', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-2613-empty-'));
    scratchDirs.push(dir);
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[floor]');
    expect(result.stderr).toContain('not seeing the provider tree');
    const findings = findViolations(buildReport(dir), [SYNTHETIC_OMITTER]);
    expect(findings.map((f) => f.kind)).toContain('stale-entry');
  }, SPAWN_TIMEOUT_MS);
});
