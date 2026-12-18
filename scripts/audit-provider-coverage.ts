/**
 * Provider coverage audit (closes go-to-k/cdkd#390).
 *
 * Enumerates every public AWS CloudFormation resource type and partitions
 * them into three tiers based on how cdkd would provision the type today:
 *
 *   Tier 1 — SDK Provider registered in `src/provisioning/register-providers.ts`.
 *            Direct synchronous API calls; preferred path.
 *   Tier 2 — No SDK Provider, but `ProvisioningType` is `FULLY_MUTABLE` or
 *            `IMMUTABLE`. cdkd would route this through Cloud Control API
 *            today — deployable, but slower and shape-divergent on reads.
 *   Tier 3 — `ProvisioningType` is `NON_PROVISIONABLE`, or Cloud Control
 *            refuses every request for the type (`CC_REFUSES_EVERY_REQUEST`,
 *            measured). CC API cannot create / update / delete this type at
 *            all; a dedicated SDK Provider would be required for cdkd to
 *            support it.
 *
 * Outputs (atomic write via `.tmp` + rename):
 *   docs/_generated/provider-coverage.json — machine-readable cache.
 *   docs/_generated/provider-coverage.md   — human-readable review.
 *
 * Usage:
 *   node scripts/audit-provider-coverage.ts          # offline: print summary from cache
 *   node scripts/audit-provider-coverage.ts --regenerate  # call AWS; rewrite cache
 *
 * Regeneration walks ~1500 public CFn types via `cloudformation:ListTypes`,
 * then issues a `cloudformation:DescribeType` per non-Tier-1 type. AWS
 * throttles `DescribeType` aggressively; budget 10-30 minutes for a cold
 * run at 3 concurrent calls with exponential backoff on
 * `ThrottlingException`. Cached output is the source of truth for offline
 * consumers (the default mode).
 */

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
// NOTE: Node 24 native TS strip resolves imports literally — it does NOT
// rewrite `.js` to `.ts` the way TypeScript's `rewriteRelativeImportExtensions`
// does at emit time. Importing un-built `src/**` via `.js` would fail with
// `ERR_MODULE_NOT_FOUND` because the script runs directly via `node
// scripts/audit-provider-coverage.ts`, not through a bundler. Using `.ts`
// here keeps both the runtime and `tsconfig.test.json`'s type-check happy.
import { getAwsClients } from '../src/utils/aws-clients.ts';
import { NEVER_PROVISIONED } from './cc-update-population.ts';
import { CC_REFUSES_EVERY_REQUEST } from '../src/provisioning/cc-refused-types.ts';

const SCHEMA_VERSION = 1;

// Throttling defaults. AWS CFn DescribeType has a low per-account quota
// (anecdotally a few TPS sustained); 3 concurrent calls + a fairly long
// retry budget is calibrated against real runs that saw spurious Tier 3
// classifications when the per-type retry tail was shorter. The total
// per-call budget (~63s of sleep) is well below the per-resource
// `--resource-timeout` philosophy applied elsewhere in the repo, and the
// audit is offline-cached so the cost is amortised across many CI/PR
// runs.
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 16000, 16000] as const;

/** Three-tier classification result for a single CFn resource type. */
export type CoverageTier = 'tier1-sdk-provider' | 'tier2-cc-api-fallback' | 'tier3-unsupported';

/** Machine-readable output shape. Bumped via SCHEMA_VERSION on breaking changes. */
export interface CoverageReport {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  /**
   * Types whose `DescribeType` never resolved. Kept OUT of every tier — a
   * guess here becomes a committed pre-flight refusal — and non-empty is a
   * regeneration failure, not a result.
   */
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
  /**
   * The Tier 1 types AWS reports `NON_PROVISIONABLE`: an SDK provider is
   * registered, but Cloud Control has no handlers for them. The measured side
   * of `SDK_PROVIDER_NON_PROVISIONABLE_TYPES`, which
   * `sdk-provider-non-provisionable-measured.test.ts` binds to this list, so a
   * refresh that finds AWS gave one of them handlers fails instead of keeping
   * its Cloud Control route closed. Present only when the partition was given
   * `knownProvisioningTypes` (every `--regenerate` run).
   */
  readonly tier1NonProvisionable?: readonly string[];
}

/**
 * Static parse of `src/provisioning/register-providers.ts`.
 *
 * Returns the set of CFn resource type names passed to `registry.register(...)`
 * calls. Static parse is preferred over running `registerAllProviders()`,
 * which loads every provider module and its AWS SDK client — unnecessary and
 * brittle in this audit context.
 */
export function parseRegisteredTypes(source: string): Set<string> {
  const result = new Set<string>();
  // Match `registry.register('AWS::...', ...)` — both single and double quotes.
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

/**
 * Map a CFn `ProvisioningType` to the corresponding non-Tier-1 coverage tier.
 *
 * AWS returns one of `FULLY_MUTABLE` / `IMMUTABLE` / `NON_PROVISIONABLE`.
 * Anything cdkd would route through Cloud Control API is Tier 2;
 * `NON_PROVISIONABLE` (handlers list missing or sentinel value) is Tier 3.
 * Unknown values default to Tier 3 — safer to flag a type as needing a
 * dedicated provider than to silently classify it as deployable.
 */
export function classifyProvisioningType(
  provisioningType: ProvisioningType | string | undefined
): CoverageTier {
  if (provisioningType === 'FULLY_MUTABLE' || provisioningType === 'IMMUTABLE') {
    return 'tier2-cc-api-fallback';
  }
  return 'tier3-unsupported';
}

/** Public surface of a CloudFormation client used by this script. */
export interface CfnClientLike {
  send(command: ListTypesCommand): Promise<{
    TypeSummaries?: Array<{ TypeName?: string }>;
    NextToken?: string;
  }>;
  send(command: DescribeTypeCommand): Promise<{
    ProvisioningType?: ProvisioningType | string;
  }>;
}

/**
 * Enumerate every PUBLIC AWS-owned CFn resource type.
 *
 * `Filters.Category = 'AWS_TYPES'` excludes third-party `Visibility=PUBLIC`
 * registry extensions — out of scope per the issue, and the long tail
 * would balloon the audit runtime past usefulness.
 */
export async function* paginateListTypes(
  client: CfnClientLike,
  provisioningType?: ProvisioningType,
  /**
   * Retry each page on throttling and transport errors, as `DescribeType`
   * does (go-to-k/cdkd#5214 follow-up): back-to-back walks exceed the
   * account's `ListTypes` rate, and the SDK's own three attempts do not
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
 * Every listed type's `ProvisioningType`, from one `ListTypes` walk per value
 * (go-to-k/cdkd#5214): `ListTypes` filters on it, so the three walks classify
 * every type in ~25 calls instead of one `DescribeType` per type. The three
 * walks partition the unfiltered listing (measured), so the map's keys ARE
 * the universe the report covers.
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

/**
 * Match AWS SDK throttling errors. AWS returns one of two error names
 * for over-quota DescribeType calls — match both to keep the retry loop
 * future-proof if the SDK ever standardizes.
 */
function isThrottlingError(err: unknown): boolean {
  if (err instanceof Error) {
    const name = err.name;
    return name === 'Throttling' || name === 'ThrottlingException';
  }
  return false;
}

/**
 * Transient TRANSPORT failures, which are retryable for the same reason a
 * throttle is: the answer would differ on a later attempt.
 *
 * Split from {@link isThrottlingError} rather than merged into it because the
 * two are asked different questions elsewhere, and because the name matters
 * here: a socket hang-up arrives as a plain `Error` whose NAME is `Error`, so
 * only the message identifies it. Measured 2026-09-04 (issue #2571): a single
 * `socket hang up` on `AWS::OpenSearchService::Domain` during a 1737-type walk
 * was classified `NON_PROVISIONABLE` and would have shipped into
 * `unsupported-types.generated.ts`, making cdkd REFUSE to deploy an OpenSearch
 * domain at pre-flight. A transient blip must not become a permanent refusal.
 */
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
  // The message arm exists for errors that carry NEITHER a useful name nor a
  // `code` — a socket hang-up is the measured one. It is deliberately narrow:
  // bare `network` / `timeout` substrings matched AWS's own PERMANENT text
  // ("Type with name 'AWS::EC2::NetworkInterface' (RESOURCE) cannot be found",
  // and the `not authorized ... type/resource/AWS-NetworkFirewall-Firewall`
  // denial), which would burn the whole 63-second backoff on each of the 48
  // audited types whose name contains `Network` before landing where they
  // started. The `errno`-shaped tokens stay because they appear verbatim in
  // Node's message when `code` is absent.
  // The TOP frame only. A `cause` walk was drafted here and WITHDRAWN: it was
  // added on a review nit rather than on a measured failure — the observed
  // fault (issue [#2571]) is a bare `socket hang up` with no `cause` — and the
  // draft recursed without a depth bound or a `visited` set, so it retried a
  // permanent error wrapped two deep and threw `RangeError` on a two-element
  // cycle, from inside `describeTypeWithRetry`'s catch, discarding a
  // half-hour walk. If a wrapped shape ever shows up in a real audit log, add
  // it with a depth argument and a case that pins the depth.
  return /socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/.test(
    err.message
  );
}

/** Retryable: the answer could differ on a later attempt. */
export function isRetryableDescribeTypeError(err: unknown): boolean {
  return isThrottlingError(err) || isTransientTransportError(err);
}

/**
 * Sleep for `ms` milliseconds. Replaceable by tests to skip real delays.
 */
export type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface DescribeTypeRetryOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: Sleep;
}

/**
 * `client.send(make())`, retried on a throttling or transport error with the
 * {@link DEFAULT_RETRY_DELAYS_MS} backoff, as {@link describeTypeWithRetry}
 * does. `make` builds a fresh command per attempt.
 */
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

/**
 * Wrap `DescribeType` with exponential backoff on the failures a later attempt
 * could answer differently — throttles AND transient transport errors (see
 * {@link isRetryableDescribeTypeError}).
 *
 * Returns the raw `ProvisioningType` string (or `undefined` if AWS responded
 * without one — treated as Tier 3 upstream). A failure that is not retryable,
 * or one whose retry budget is exhausted, propagates
 * to the caller, which records the type as undetermined rather than guessing a
 * tier for it.
 */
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
        // Guard above ensures delays[attempt] is defined for a non-empty
        // number[]; the `?? 1000` fallback covers the `retryDelaysMs: []`
        // case where attempt < 0 is impossible but TS still narrows
        // delays[attempt] to `number | undefined` under
        // noUncheckedIndexedAccess.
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
  /**
   * Optional progress reporter. Called after each DescribeType result
   * (success or unrecoverable failure). Used by the CLI to render a
   * compact progress line; tests can leave this unset.
   */
  readonly onProgress?: (
    done: number,
    total: number,
    typeName: string,
    /** `undefined` when the type could not be classified at all. */
    tier: CoverageTier | undefined
  ) => void;
  /**
   * Optional per-type error handler. The DEFAULT logs to stderr and returns
   * `undefined`, which records the type under `undetermined` and keeps it out
   * of every tier — a failed lookup is not evidence that a type is
   * NON_PROVISIONABLE, and Tier 3 is codegen'd into a pre-flight refusal
   * (issue [#2571]). Returning a tier from a custom handler still works;
   * returning `undefined` records the type. Throws bubble up and abort the
   * whole audit.
   */
  readonly onError?: (typeName: string, err: unknown) => CoverageTier | undefined;
  /**
   * Provisioning types already known (from {@link listProvisioningTypes}); a
   * type found here is classified without a `DescribeType` call.
   */
  readonly knownProvisioningTypes?: ReadonlyMap<string, ProvisioningType | string>;
}

/**
 * Cross-check every CFn type against the registered SDK Provider set
 * and classify into the three tiers. Returns a finalised `CoverageReport`
 * with the type lists sorted alphabetically for diff-friendly output.
 */
export async function partitionCoverage(
  client: CfnClientLike,
  registeredTypes: Set<string>,
  allTypes: Iterable<string>,
  options: PartitionOptions = {}
): Promise<CoverageReport> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const limit = pLimit(concurrency);
  // An UNDETERMINED type is recorded, never guessed. The previous default
  // classified any failure as Tier 3, and Tier 3 is not a neutral bucket: it
  // is codegen'd into `src/provisioning/unsupported-types.generated.ts` and
  // makes cdkd REFUSE the type at pre-flight. So a blip during the audit
  // became a permanent, committed refusal — measured on a single `socket hang
  // up` for `AWS::OpenSearchService::Domain` (issue #2571). Retrying transport
  // errors (see `isRetryableDescribeTypeError`) removes most of them; this
  // makes whatever survives LOUD instead of wrong.
  const undetermined: string[] = [];
  const onError =
    options.onError ??
    ((typeName: string, err: unknown): CoverageTier | undefined => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[audit] DescribeType could not be resolved for ${typeName}: ${msg}`);
      return undefined;
    });

  // DEDUPED at the boundary, because `allTypes` is not a set and every
  // consumer treats the tier lists as one. `paginateListTypes` yields whatever
  // `ListTypes` returns, and AWS returned `AWS::Logs::LogStream` twice across
  // pages (issue [#2571]: 1372 entries, 1371 distinct, with `tier2Count`
  // reporting the inflated 1372). Left alone the duplicate costs a wasted
  // `DescribeType`, publishes a tier count one too high, and reaches every
  // downstream reader twice -- `scripts/audit-stateful-candidates.ts` had to
  // dedupe at ITS boundary for exactly that reason. Fixing it here is what
  // lets that consumer-side guard become redundant rather than load-bearing.
  const tier1: string[] = [];
  const tier1NonProvisionable: string[] = [];
  const nonTier1: string[] = [];
  const seen = new Set<string>();
  for (const typeName of allTypes) {
    if (seen.has(typeName)) {
      continue;
    }
    seen.add(typeName);
    // A type cdkd never sends to any provider (`AWS::CDK::Metadata`) is in no tier: every
    // reader of the tiers would otherwise take it as routed through Cloud Control.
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
        // Cloud Control refuses every request for it whatever `ProvisioningType`
        // says (measured, `cc-refused-types.ts`): Tier 3, so pre-flight refuses it.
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
            // Undetermined: excluded from every tier rather than guessed into
            // one, and recorded HERE rather than inside the default handler —
            // a caller-supplied `onError` returning `undefined` would otherwise
            // drop the type from every tier with nothing written down, and
            // `regenerate`'s refusal would never fire for it.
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

/**
 * Render a human-readable Markdown report. Intentionally simple — the
 * JSON file is the machine source-of-truth and tooling should read that;
 * this view is for at-a-glance review in PRs and on GitHub.
 */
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

/**
 * Refuse to write a report carrying an undetermined type.
 *
 * The tier lists are consumed as FACTS — tier 3 is codegen'd into
 * `src/provisioning/unsupported-types.generated.ts`, where the pre-flight
 * REFUSES the type — so a partial walk must not become the committed answer.
 * The retry in {@link describeTypeWithRetry} already absorbs the transient
 * cases; what reaches here is either a permanent failure (a scoped IAM deny, a
 * region-restricted registry entry) or a run that should simply be repeated.
 *
 * Exported because it is the mechanism issue [#2571] exists for and
 * `regenerate` is unreachable without live AWS calls: extracting it is what
 * lets both polarities be pinned offline.
 *
 * Deliberately NO escape hatch. A `--allow-undetermined` flag was drafted and
 * withdrawn: `runCheck` refuses any committed report that lists one and runs
 * on every PR, so a report written through the hatch would leave `main`
 * permanently red — the flag could not reach green, and a switch whose only
 * outcome is a red build is worse than the refusal it bypasses. A type that is
 * PERMANENTLY unresolvable in an account needs a decision recorded in code, not
 * a flag on one operator's shell.
 */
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

/**
 * Atomic write: stage to `<path>.tmp`, fsync via rename. Prevents the
 * audit's output from being half-written if the process is killed
 * mid-write (the CFn API calls take long enough for ^C to be plausible).
 */
export function atomicWriteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    // Best-effort cleanup of the partial .tmp so a half-written file
    // doesn't sit next to the canonical path masquerading as something
    // legitimate. Cleanup failure (e.g. file never created because
    // writeFileSync failed on EACCES) is swallowed — the original error
    // is what the caller needs to see.
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/** Read the cached report from `docs/_generated/provider-coverage.json`. */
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

/**
 * Render a one-screen summary of a CoverageReport. Used by the default
 * (offline) CLI mode so users get an immediate view without scrolling
 * through hundreds of type names.
 */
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

  // Route through the project's `getAwsClients()` factory rather than
  // instantiating `new CloudFormationClient({})` directly, so the audit
  // picks up the same region resolution / credential chain / future
  // `--role-arn` env-var plumbing as the rest of cdkd. The `.destroy()`
  // in the finally block releases the HTTP keep-alive sockets so a
  // short-lived script exits promptly under Node 24 (the SDK's default
  // Agent otherwise holds the event loop open for a few seconds).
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
  /** Set when a check fails. The script's main process honours this via `process.exitCode`. */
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

/**
 * Cross-check the cached Tier 1 set against `register-providers.ts`.
 *
 * Fails (exit 1) when a contributor added a new provider without
 * regenerating the audit, or vice versa — the cached JSON would be
 * stale and the user-facing tier list would diverge from reality.
 * Offline by design: no AWS calls needed.
 */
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

/**
 * The {@link CC_REFUSES_EVERY_REQUEST} types the report lists in Tier 2.
 * Exported for unit testing.
 */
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
  // An UNDETERMINED type in the committed report is a CI failure in its own
  // right. `assertReportIsComplete` should have stopped it being written, so
  // reaching here means the report was hand-edited or produced by an older
  // build — and the tier lists are read as FACTS downstream, with tier 3
  // codegen'd into a pre-flight refusal. Checked BEFORE the tier-1 drift
  // compare because an unclassifiable type makes every other verdict in the
  // report provisional; both are reported, so a run does not have to be
  // repeated to see the second one.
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
    // fall through: a tier-1 drift found in the same run is reported too
  }
  // The committed MARKDOWN must be what `renderMarkdown` produces from the
  // committed JSON. Nothing checked that before, and the gap bit immediately:
  // this PR corrected a false sentence in `renderMarkdown` ("or DescribeType
  // failed") and shipped the artifact still carrying it, because editing the
  // generator does not touch its output. `renderMarkdown` is pure over the
  // JSON, so the check is offline and exact.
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
  // A type Cloud Control refuses outright (`cc-refused-types.ts`) is never Tier 2:
  // an older or hand-edited report that tiers it 2 would ship it to Cloud
  // Control and fail the deploy mid-way.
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
  // The regeneration remedy is for a tier-1 DRIFT only. A markdown mismatch is
  // fixable offline and an undetermined type needs a re-run for a different
  // reason; both arms above say so themselves, and printing this underneath
  // told the operator to spend 10-30 minutes and AWS credentials on neither.
  if (!result.ok) {
    io.error('[audit] regenerate the audit to resolve:');
    io.error('         node scripts/audit-provider-coverage.ts --regenerate');
  }
  io.setExitCode(1);
}

/**
 * Parse CLI args into a discriminated mode. Mutually-exclusive flags
 * (`--regenerate` + `--check`) are rejected at parse time rather than
 * silently picking one — pre-PR-#401-follow-up the precedence was
 * undocumented and `--check` was simply swallowed when both were set.
 *
 * Exported for unit testing.
 */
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

/**
 * Detect whether this module is the CLI entry point (vs imported from
 * a test). Exported for unit testing so the CLI dispatch can be
 * exercised without spawning a subprocess.
 */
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
