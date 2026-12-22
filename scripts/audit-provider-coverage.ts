import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DescribeTypeCommand,
  ListTypesCommand,
  type DeprecatedStatus,
  type ProvisioningType,
  type Visibility,
} from '@aws-sdk/client-cloudformation';
import pLimit from 'p-limit';
// Node's type stripping does not rewrite `.js` to `.ts`, so `src/` imports here must use `.ts`.
import { getAwsClients } from '../src/utils/aws-clients.ts';
import { NEVER_PROVISIONED } from './cc-update-population.ts';
import { CC_REFUSES_EVERY_REQUEST } from '../src/provisioning/cc-refused-types.ts';

const SCHEMA_VERSION = 1;

// DescribeType has a low quota; a shorter retry tail produced spurious Tier 3 classifications.
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 16000, 16000] as const;

export type CoverageTier = 'tier1-sdk-provider' | 'tier2-cc-api-fallback' | 'tier3-unsupported';

export interface CoverageReport {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly undetermined?: readonly string[];
  readonly summary: {
    readonly tier1Count: number;
    readonly tier2Count: number;
    readonly tier3Count: number;
    readonly totalCount: number;
  };
  readonly tier1: readonly string[];
  readonly tier2: readonly string[];
  readonly tier3: readonly string[];
  readonly tier1NonProvisionable?: readonly string[];
}

export function parseRegisteredTypes(source: string): Set<string> {
  const result = new Set<string>();
  const pattern = /registry\.register\(\s*['"](AWS::[A-Za-z0-9:]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const typeName = match[1];
    if (typeName !== undefined) {
      result.add(typeName);
    }
  }
  return result;
}

export function classifyProvisioningType(
  provisioningType: ProvisioningType | string | undefined
): CoverageTier {
  if (provisioningType === 'FULLY_MUTABLE' || provisioningType === 'IMMUTABLE') {
    return 'tier2-cc-api-fallback';
  }
  return 'tier3-unsupported';
}

export interface CfnClientLike {
  send(command: ListTypesCommand): Promise<{
    TypeSummaries?: Array<{ TypeName?: string }>;
    NextToken?: string;
  }>;
  send(command: DescribeTypeCommand): Promise<{
    ProvisioningType?: ProvisioningType | string;
  }>;
}

export async function* paginateListTypes(
  client: CfnClientLike,
  provisioningType?: ProvisioningType,
  /**
   * Back-to-back walks exceed the ListTypes rate limit, and the SDK's own three attempts do not
   * outlast it.
   */
  retry: DescribeTypeRetryOptions = {}
): AsyncGenerator<string> {
  let nextToken: string | undefined;
  do {
    const resp = await sendListTypesWithRetry(client, retry, () =>
      new ListTypesCommand({
        Type: 'RESOURCE',
        ...(provisioningType !== undefined && { ProvisioningType: provisioningType }),
        Visibility: 'PUBLIC' satisfies Visibility,
        Filters: { Category: 'AWS_TYPES' },
        DeprecatedStatus: 'LIVE' satisfies DeprecatedStatus,
        MaxResults: 100,
        ...(nextToken !== undefined && { NextToken: nextToken }),
      })
    );
    const summaries = resp.TypeSummaries ?? [];
    for (const summary of summaries) {
      if (summary.TypeName) {
        yield summary.TypeName;
      }
    }
    nextToken = resp.NextToken;
  } while (nextToken);
}

/**
 * The per-ProvisioningType walks partition the unfiltered listing, so the map's keys are the full
 * set of types the report covers.
 */
export async function listProvisioningTypes(
  client: CfnClientLike,
  retry: DescribeTypeRetryOptions = {}
): Promise<Map<string, ProvisioningType>> {
  const byType = new Map<string, ProvisioningType>();
  for (const provisioningType of ['FULLY_MUTABLE', 'IMMUTABLE', 'NON_PROVISIONABLE'] as const) {
    for await (const typeName of paginateListTypes(client, provisioningType, retry)) {
      byType.set(typeName, provisioningType);
    }
  }
  return byType;
}

function isThrottlingError(err: unknown): boolean {
  if (err instanceof Error) {
    const name = err.name;
    return name === 'Throttling' || name === 'ThrottlingException';
  }
  return false;
}

function isTransientTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const name = err.name;
  if (name === 'TimeoutError' || name === 'RequestTimeout' || name === 'AbortError') {
    return true;
  }
  const code = (err as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)
  ) {
    return true;
  }
  // A socket hang-up has no useful name or `code`. Keep the match narrow: bare `network`/`timeout`
  // also match permanent AWS errors.
  return /socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/.test(
    err.message
  );
}

export function isRetryableDescribeTypeError(err: unknown): boolean {
  return isThrottlingError(err) || isTransientTransportError(err);
}

export type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface DescribeTypeRetryOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: Sleep;
}

async function sendListTypesWithRetry(
  client: CfnClientLike,
  options: DescribeTypeRetryOptions,
  make: () => ListTypesCommand
): Promise<{ TypeSummaries?: Array<{ TypeName?: string }>; NextToken?: string }> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.send(make());
    } catch (err) {
      if (!isRetryableDescribeTypeError(err) || attempt >= delays.length) throw err;
      await sleep(delays[attempt] ?? 1000);
    }
  }
}

export async function describeTypeWithRetry(
  client: CfnClientLike,
  typeName: string,
  options: DescribeTypeRetryOptions = {}
): Promise<string | undefined> {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  let attempt = 0;
  while (true) {
    try {
      const resp = await client.send(
        new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: typeName })
      );
      return resp.ProvisioningType;
    } catch (err) {
      if (isRetryableDescribeTypeError(err) && attempt < delays.length) {
        const delayMs = delays[attempt] ?? 1000;
        await sleep(delayMs);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

export interface PartitionOptions {
  readonly concurrency?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: Sleep;
  readonly onProgress?: (
    done: number,
    total: number,
    typeName: string,
    tier: CoverageTier | undefined
  ) => void;
  readonly onError?: (typeName: string, err: unknown) => CoverageTier | undefined;
  readonly knownProvisioningTypes?: ReadonlyMap<string, ProvisioningType | string>;
}

export async function partitionCoverage(
  client: CfnClientLike,
  registeredTypes: Set<string>,
  allTypes: Iterable<string>,
  options: PartitionOptions = {}
): Promise<CoverageReport> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const limit = pLimit(concurrency);
  // Never guess a tier for a failed lookup: Tier 3 is codegen'd into a pre-flight refusal.
  const undetermined: string[] = [];
  const onError =
    options.onError ??
    ((typeName: string, err: unknown): CoverageTier | undefined => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[audit] DescribeType could not be resolved for ${typeName}: ${msg}`);
      return undefined;
    });

  // ListTypes can return the same type twice across pages, so dedupe here.
  const tier1: string[] = [];
  const tier1NonProvisionable: string[] = [];
  const nonTier1: string[] = [];
  const seen = new Set<string>();
  for (const typeName of allTypes) {
    if (seen.has(typeName)) {
      continue;
    }
    seen.add(typeName);
    // NEVER_PROVISIONED types belong to no tier, or readers would take them as routed through
    // Cloud Control.
    if (NEVER_PROVISIONED.has(typeName)) continue;
    if (registeredTypes.has(typeName)) {
      tier1.push(typeName);
      if (options.knownProvisioningTypes?.get(typeName) === 'NON_PROVISIONABLE') {
        tier1NonProvisionable.push(typeName);
      }
    } else {
      nonTier1.push(typeName);
    }
  }

  const tier2: string[] = [];
  const tier3: string[] = [];
  let done = 0;
  await Promise.all(
    nonTier1.map((typeName) =>
      limit(async () => {
        let tier: CoverageTier;
        if (CC_REFUSES_EVERY_REQUEST.has(typeName)) {
          tier3.push(typeName);
          done++;
          options.onProgress?.(done, nonTier1.length, typeName, 'tier3-unsupported');
          return;
        }
        try {
          const provisioningType =
            options.knownProvisioningTypes?.get(typeName) ??
            (await describeTypeWithRetry(client, typeName, {
              ...(options.retryDelaysMs && { retryDelaysMs: options.retryDelaysMs }),
              ...(options.sleep && { sleep: options.sleep }),
            }));
          tier = classifyProvisioningType(provisioningType);
        } catch (err) {
          const handled = onError(typeName, err);
          if (handled === undefined) {
            // Recorded here, not in the default handler, so a custom `onError` returning
            // `undefined` still records the type.
            undetermined.push(typeName);
            done++;
            options.onProgress?.(done, nonTier1.length, typeName, undefined);
            return;
          }
          tier = handled;
        }
        if (tier === 'tier2-cc-api-fallback') {
          tier2.push(typeName);
        } else {
          tier3.push(typeName);
        }
        done++;
        options.onProgress?.(done, nonTier1.length, typeName, tier);
      })
    )
  );

  tier1.sort();
  tier2.sort();
  tier3.sort();

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    summary: {
      tier1Count: tier1.length,
      tier2Count: tier2.length,
      tier3Count: tier3.length,
      totalCount: tier1.length + tier2.length + tier3.length,
    },
    tier1,
    tier2,
    tier3,
    ...(options.knownProvisioningTypes !== undefined && {
      tier1NonProvisionable: [...tier1NonProvisionable].sort(),
    }),
    ...(undetermined.length > 0 && { undetermined: [...undetermined].sort() }),
  };
}

export function renderMarkdown(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Provider coverage report"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Provider Coverage Report');
  lines.push('');
  lines.push(
    'Auto-generated by `scripts/audit-provider-coverage.ts`. Do not edit by hand; ' +
      're-run the script to regenerate.'
  );
  lines.push('');
  lines.push(`- Generated: \`${report.generatedAt}\``);
  lines.push(`- Schema version: ${report.schemaVersion}`);
  lines.push(`- Total CFn resource types audited: **${report.summary.totalCount}**`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Tier | Provisioning path | Count |');
  lines.push('|------|-------------------|-------|');
  lines.push(`| **Tier 1** | SDK Provider (preferred) | ${report.summary.tier1Count} |`);
  lines.push(`| **Tier 2** | Cloud Control API fallback | ${report.summary.tier2Count} |`);
  lines.push(`| **Tier 3** | Not provisionable by cdkd today | ${report.summary.tier3Count} |`);
  lines.push('');
  lines.push('## Tier 1 — SDK Provider registered');
  lines.push('');
  lines.push(
    'Direct SDK calls via `src/provisioning/register-providers.ts`. Fastest, ' +
      'drift-aware, and shape-stable on reads. This is the canonical path; new ' +
      'high-traffic types should land here.'
  );
  lines.push('');
  for (const type of report.tier1) {
    lines.push(`- \`${type}\``);
  }
  lines.push('');
  lines.push('## Tier 2 — Cloud Control API fallback');
  lines.push('');
  lines.push(
    'No dedicated SDK Provider, but `ProvisioningType` is `FULLY_MUTABLE` or ' +
      '`IMMUTABLE`. cdkd routes these through the generic Cloud Control API today ' +
      '— deployable, but slower (async polling) and shape-divergent on reads ' +
      '(see `CC_API_FALLBACK_DENY_LIST` for known drift offenders). Frequency-' +
      'weighted picks from this list are the next candidates for dedicated providers.'
  );
  lines.push('');
  for (const type of report.tier2) {
    lines.push(`- \`${type}\``);
  }
  lines.push('');
  lines.push('## Tier 3 — Not provisionable by cdkd today');
  lines.push('');
  lines.push(
    '`ProvisioningType` is `NON_PROVISIONABLE`, or Cloud Control refuses every ' +
      'request for the type although it has handlers (measured; ' +
      '`src/provisioning/cc-refused-types.ts`). (A type whose `DescribeType` ' +
      'could not be resolved is NOT here — it is recorded under `undetermined` ' +
      'and the regeneration refuses to write the report at all, because a guess ' +
      'in this tier becomes a committed pre-flight refusal.) ' +
      'Cloud Control API cannot create / update / delete these types; cdkd ' +
      'cannot support them at all without a dedicated SDK Provider. Most entries ' +
      'here are inherently read-only or registry-only types (`AWS::*::*Type`, ' +
      'data-only resources, etc.) and are NOT realistic targets for a provider.'
  );
  lines.push('');
  for (const type of report.tier3) {
    lines.push(`- \`${type}\``);
  }
  lines.push('');
  return lines.join('\n');
}

export function assertReportIsComplete(report: CoverageReport): void {
  const unresolved = report.undetermined ?? [];
  if (unresolved.length === 0) {
    return;
  }
  throw new Error(
    `[audit] ${unresolved.length} type(s) could not be classified, so the report was NOT ` +
      `written (a guess here becomes a committed pre-flight refusal):\n` +
      unresolved.map((t) => `  ${t}`).join('\n') +
      `\nRe-run \`vp run audit:coverage:regenerate\`.`
  );
}

export function atomicWriteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore: keep the original error
    }
    throw err;
  }
}

export function loadCachedReport(path: string): CoverageReport {
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as CoverageReport;
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `cached report schema version ${parsed.schemaVersion} does not match ` +
        `expected ${SCHEMA_VERSION}; re-run with --regenerate`
    );
  }
  return parsed;
}

export function renderSummaryToStdout(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Total CFn resource types: ${report.summary.totalCount}`);
  lines.push(`  Tier 1 (SDK Provider):       ${report.summary.tier1Count}`);
  lines.push(`  Tier 2 (CC API fallback):    ${report.summary.tier2Count}`);
  lines.push(`  Tier 3 (no support):         ${report.summary.tier3Count}`);
  return lines.join('\n');
}

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..');
const REGISTER_PROVIDERS_PATH = resolve(REPO_ROOT, 'src/provisioning/register-providers.ts');
const OUTPUT_JSON = resolve(REPO_ROOT, 'docs/_generated/provider-coverage.json');
const OUTPUT_MARKDOWN = resolve(REPO_ROOT, 'docs/_generated/provider-coverage.md');

async function regenerate(): Promise<void> {
  const source = readFileSync(REGISTER_PROVIDERS_PATH, 'utf8');
  const registered = parseRegisteredTypes(source);
  console.error(`[audit] parsed ${registered.size} registered SDK Providers`);

  // Use getAwsClients(), not a bare CloudFormationClient, to share cdkd's region and credential
  // resolution; destroy() in finally lets the script exit promptly.
  const client = getAwsClients().cloudFormation;
  try {
    console.error('[audit] listing public AWS CFn resource types by provisioning type...');
    const knownProvisioningTypes = await listProvisioningTypes(client);
    const allTypes = [...knownProvisioningTypes.keys()];
    console.error(`[audit] ListTypes complete: ${allTypes.length} total types`);

    const report = await partitionCoverage(client, registered, allTypes, {
      knownProvisioningTypes,
      onProgress: (done, total) => {
        if (done % 25 === 0 || done === total) {
          console.error(`[audit] DescribeType: ${done}/${total}`);
        }
      },
    });

    assertReportIsComplete(report);

    atomicWriteFile(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n');
    atomicWriteFile(OUTPUT_MARKDOWN, renderMarkdown(report));
    console.error('[audit] wrote:');
    console.error(`  ${OUTPUT_JSON}`);
    console.error(`  ${OUTPUT_MARKDOWN}`);
    console.error(renderSummaryToStdout(report));
  } finally {
    client.destroy();
  }
}

export interface CliIO {
  readonly log: (msg: string) => void;
  readonly error: (msg: string) => void;
  setExitCode(code: number): void;
}

const consoleIO: CliIO = {
  log: (msg) => console.log(msg),
  error: (msg) => console.error(msg),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export function summarizeCachedReport(
  io: CliIO = consoleIO,
  jsonPath: string = OUTPUT_JSON
): void {
  let report: CoverageReport;
  try {
    report = loadCachedReport(jsonPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.error(`[audit] cannot read cached report: ${msg}`);
    io.error(`[audit] run \`node scripts/audit-provider-coverage.ts --regenerate\` first`);
    io.setExitCode(1);
    return;
  }
  io.log(renderSummaryToStdout(report));
}

export function checkCachedAgainstSource(
  cachedTier1: readonly string[],
  registeredFromSource: Set<string>
): { ok: boolean; missingFromCache: string[]; extraInCache: string[] } {
  const cacheSet = new Set(cachedTier1);
  const missingFromCache: string[] = [];
  const extraInCache: string[] = [];
  for (const t of registeredFromSource) {
    if (!cacheSet.has(t)) missingFromCache.push(t);
  }
  for (const t of cacheSet) {
    if (!registeredFromSource.has(t)) extraInCache.push(t);
  }
  missingFromCache.sort();
  extraInCache.sort();
  return { ok: missingFromCache.length === 0 && extraInCache.length === 0, missingFromCache, extraInCache };
}

export function misTieredCcRefusedTypes(
  report: Pick<CoverageReport, 'tier2'>,
  refused: Iterable<string> = CC_REFUSES_EVERY_REQUEST.keys()
): string[] {
  const tier2 = new Set(report.tier2);
  return [...refused].filter((t) => tier2.has(t)).sort();
}

export function runCheck(
  io: CliIO = consoleIO,
  jsonPath: string = OUTPUT_JSON,
  sourcePath: string = REGISTER_PROVIDERS_PATH,
  markdownPath: string = OUTPUT_MARKDOWN
): void {
  let report: CoverageReport;
  try {
    report = loadCachedReport(jsonPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.error(`[audit] cannot read cached report: ${msg}`);
    io.error(`[audit] run \`node scripts/audit-provider-coverage.ts --regenerate\` first`);
    io.setExitCode(1);
    return;
  }
  const unresolved = report.undetermined ?? [];
  if (unresolved.length > 0) {
    io.error(
      `[audit] the cached report lists ${unresolved.length} type(s) it could not classify:`
    );
    for (const t of unresolved) {
      io.error(`  ${t}`);
    }
    io.error('[audit] re-run `vp run audit:coverage:regenerate`');
    io.setExitCode(1);
  }
  let markdown: string | undefined;
  try {
    markdown = readFileSync(markdownPath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.error(`[audit] cannot read ${markdownPath}: ${msg}`);
    io.setExitCode(1);
  }
  if (markdown !== undefined && markdown !== renderMarkdown(report)) {
    io.error(
      `[audit] ${markdownPath} does not match what renderMarkdown produces from the ` +
        'committed JSON — the generator was edited without re-rendering its output, or ' +
        'the file was hand-edited.'
    );
    io.error('[audit] re-run `vp run audit:coverage:regenerate`, or re-render offline');
    io.setExitCode(1);
  }
  const misTiered = misTieredCcRefusedTypes(report);
  if (misTiered.length > 0) {
    io.error('[audit] Cloud Control refuses every request for these types, yet the report tiers them 2:');
    for (const t of misTiered) io.error(`  - ${t}`);
    io.error('[audit] re-run `vp run audit:coverage:regenerate`');
    io.setExitCode(1);
  }
  const source = readFileSync(sourcePath, 'utf8');
  const registered = parseRegisteredTypes(source);
  const result = checkCachedAgainstSource(report.tier1, registered);
  if (
    result.ok &&
    unresolved.length === 0 &&
    misTiered.length === 0 &&
    markdown === renderMarkdown(report)
  ) {
    io.log(
      `Cached Tier 1 (${report.tier1.length} types) matches register-providers.ts (${registered.size} types).`
    );
    return;
  }
  if (result.missingFromCache.length > 0) {
    io.error('[audit] register-providers.ts registers types NOT in the cached Tier 1:');
    for (const t of result.missingFromCache) io.error(`  - ${t}`);
  }
  if (result.extraInCache.length > 0) {
    io.error('[audit] cached Tier 1 contains types NOT in register-providers.ts:');
    for (const t of result.extraInCache) io.error(`  - ${t}`);
  }
  if (!result.ok) {
    io.error('[audit] regenerate the audit to resolve:');
    io.error('         node scripts/audit-provider-coverage.ts --regenerate');
  }
  io.setExitCode(1);
}

export type CliMode =
  | { kind: 'help' }
  | { kind: 'summary' }
  | { kind: 'regenerate' }
  | { kind: 'check' }
  | { kind: 'error'; message: string };

export function parseCliArgs(args: readonly string[]): CliMode {
  if (args.includes('--help') || args.includes('-h')) return { kind: 'help' };
  const wantRegenerate = args.includes('--regenerate');
  const wantCheck = args.includes('--check');
  if (wantRegenerate && wantCheck) {
    return {
      kind: 'error',
      message: '--regenerate and --check are mutually exclusive; pass at most one',
    };
  }
  if (wantRegenerate) return { kind: 'regenerate' };
  if (wantCheck) return { kind: 'check' };
  return { kind: 'summary' };
}

const HELP_TEXT = [
  'Usage: node scripts/audit-provider-coverage.ts [--regenerate | --check]',
  '',
  '  (no flags)     Read the cached report and print a summary.',
  '  --regenerate   Call AWS to enumerate every public CFn resource type,',
  '                 cross-check against cdkd-registered SDK Providers, and',
  '                 rewrite docs/_generated/provider-coverage.{json,md}.',
  '                 Requires AWS credentials with cloudformation:ListTypes',
  '                 and cloudformation:DescribeType. ~10-30 minutes cold.',
  '  --check        Verify the cached Tier 1 list matches the current',
  '                 src/provisioning/register-providers.ts. Exits 1 on',
  '                 drift; intended for CI gates / pre-commit hooks.',
  '                 Offline (no AWS calls).',
].join('\n');

async function main(): Promise<void> {
  const mode = parseCliArgs(process.argv.slice(2));
  switch (mode.kind) {
    case 'help':
      console.log(HELP_TEXT);
      return;
    case 'error':
      console.error(`[audit] ${mode.message}`);
      console.error(HELP_TEXT);
      process.exitCode = 1;
      return;
    case 'regenerate':
      await regenerate();
      return;
    case 'check':
      runCheck();
      return;
    case 'summary':
      summarizeCachedReport();
      return;
  }
}

export function isMainModule(argv1: string | undefined, scriptPath: string): boolean {
  if (!argv1) return false;
  return resolve(argv1) === scriptPath;
}

if (isMainModule(process.argv[1], __filename)) {
  main().catch((err) => {
    console.error('[audit] fatal:', err);
    process.exit(1);
  });
}
