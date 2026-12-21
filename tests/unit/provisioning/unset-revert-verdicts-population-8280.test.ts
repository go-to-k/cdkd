/**
 * go-to-k/cdkd#8280: every (route, type, key) pair `cdkd drift` can report as
 * unset at capture has a revert verdict, or is named in the shrink-only
 * not-yet-measured baseline (`scripts/unset-revert-unmeasured-baseline.txt`),
 * where it keeps the refusal. Generated over the whole population, so a new
 * schema key or a new SDK provider key cannot slip through:
 *
 * - Cloud Control route: every registry type's settable top-level keys (not
 *   read-only, not write-only: those never reach the revert);
 * - SDK route: every registered SDK reader's `getDriftReadbackKeys`.
 *
 * A measured verdict removes its pair from the baseline (a pair in both
 * fails), and the baseline names nothing outside the population. Verdicts are
 * evaluated for a record declaring nothing: a rule that resets a key only for
 * some templates (a PromQL alarm's metric members) keeps the pair listed, the
 * fail-safe direction.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { unsetRevertVerdictOf } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import {
  UNSET_REVERT_VERDICTS,
  type UnsetRevertRoute,
} from '../../../src/provisioning/unset-revert-verdicts.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const ROOT = resolve(__dirname, '../../..');
const BASELINE_FILE = 'scripts/unset-revert-unmeasured-baseline.txt';
/** The baseline's pair count: shrink-only. */
// #8286: the four ODB backup resets need an Oracle Database@AWS subscription.
// #8318: +7 pairs a schema refresh added (IAM Role on Cloud Control, RAM Permission, SSO TrustedTokenIssuer).
// #8389: -8 DocDB cluster keys the refreshed schema made write-only (cc-api), -1 its SDK
// ManageMasterUserPassword (no longer a read-back key), +1 OrganizationConfigRule Tags
// (needs AWS Organizations, which this account has no access to).
// #8460: +4 cc-api keys a schema refresh added beside unmeasured siblings (DLM
// LifecyclePolicy CrossRegionCopyConfiguration and create-only PolicyClass, RDS
// DBCluster EnableInternetAccessGateway and EnableVPCNetworking).
// #8540: +16 IAM WorkloadIdentityProvider / WorkloadIdentityTemplate pairs (us-east-1
// answers TypeNotFound) and +1 ELBv2 TargetGroup QuicCidEncryption (read-only members only).
// #8543: -2 cc-api DocDB cluster Port and Tags, measured to reset on removal when
// the cluster's Cloud Control route opened.
// #8545: -3 ECS Cluster / Service / TaskDefinition Tags (measured untag).
// #8552: -4 ECS Service LoadBalancers / ServiceRegistries / PlacementConstraints /
// PlacementStrategies (measured: `[]` clears each).
// #8559: -2 cc-api Cloud Map Service Description and HealthCheckConfig, measured
// to reset on removal.
// #8568: -1 sdk S3 Bucket ObjectLockConfiguration (measured irreversible).
// #8601: +11 cc-api pairs a schema refresh added beside unmeasured siblings: the new
// ResilienceHubV2 TestTemplate (8; us-east-1 answers TypeNotFound), MWAA Environment
// IdentityCenterConfiguration and Teams, VpcLattice Service MaxRequestDurationSeconds.
// #8040 batch 10: -183 cc-api pairs measured to reset on removal.
// #8643: -2 cc-api Glue Job MaxCapacity / AllocatedCapacity, measured to reset
// with their read-back group.
// #8747: +1 cc-api MediaLive Channel JpegXsInputSpecification, a schema refresh added it
// beside unmeasured siblings (Cloud Control refuses CREATE for the type).
// #8040 batch 11: -163 cc-api pairs measured to reset on removal.
// #8040 batch 12: -124 resets, +2 MediaPackage V2 HLS resets withdrawn.
// #8040 batch 13: -225 cc-api pairs measured to reset on removal.
// #8797: -2 Lightsail cc-api pairs (Hardware, PrivateRegistryAccess) measured.
// #8820: +1 cc-api CodeDeploy DeploymentGroup DeploymentQueue, a schema refresh added it
// beside unmeasured siblings.
// #8798: -2 cc-api Omics Workflow / WorkflowVersion Tags, measured to reset on removal.
// #8801: -2 cc-api Storage Gateway file share KMSKey, measured to reset with its read-back group.
const BASELINE_PAIRS = 11491;
/** The `sha256` of the baseline's sorted pairs: any change to the list edits it. */
const BASELINE_DIGEST = '02383c36fbbaac05ab939ee2aca9b3cae7686f21d3bc03117058556fea6f1a6e';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

function topLevel(snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) {
  return new Set((snapshot.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
}

/** `route type` -> keys, the whole population, with each SDK type's provider. */
function population(): Map<string, { keys: string[]; provider?: ResourceProvider }> {
  const out = new Map<string, { keys: string[]; provider?: ResourceProvider }>();
  for (const [type, keys] of TOP_LEVEL_PROPERTIES) {
    const readOnly = topLevel(READ_ONLY_PATHS_SNAPSHOT, type);
    const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type);
    const settable = [...new Set(keys)].filter((k) => !readOnly.has(k) && !writeOnly.has(k));
    if (settable.length > 0) out.set(`cc-api ${type}`, { keys: settable.sort() });
  }
  for (const type of registry.getRegisteredTypes()) {
    if (registry.getProviderType(type) !== 'sdk') continue;
    const provider = registry.getProvider(type);
    if (typeof provider.readCurrentState !== 'function') continue;
    const keys = [...new Set(provider.getDriftReadbackKeys?.(type) ?? [])].sort();
    if (keys.length > 0) out.set(`sdk ${type}`, { keys, provider });
  }
  return out;
}

/** `route type` -> the baseline's unmeasured keys. */
function baseline(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of readFileSync(join(ROOT, BASELINE_FILE), 'utf8').split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [route, type, ...keys] = line.trim().split(/\s+/);
    out.set(`${route} ${type}`, keys);
  }
  return out;
}

const POPULATION = population();
const BASELINE = baseline();

/** Each pair's verdict, or `undefined` for an unmeasured one. */
function verdictOf(row: string, key: string, provider: ResourceProvider | undefined) {
  const [route, type] = row.split(' ') as [UnsetRevertRoute, string];
  return unsetRevertVerdictOf(route, type, key, provider, {});
}

describe('the unset-key revert population (#8280)', () => {
  it('uses a measured Cloud Control reset only on that route (#8040)', () => {
    const type = 'AWS::CloudWatch::Alarm';
    const key = 'ActionConfiguration';
    expect(verdictOf(`cc-api ${type}`, key, undefined)).toMatchObject({
      verdict: 'reset-by-operation',
      evidence: '#8040',
    });
    expect(verdictOf(`sdk ${type}`, key, registry.getProvider(type))).toBeUndefined();
    expect(verdictOf('cc-api AWS::ApiGateway::RestApi', 'Name', undefined)).toBeUndefined();
  });

  it('covers both routes (floors)', () => {
    const cc = [...POPULATION.keys()].filter((k) => k.startsWith('cc-api ')).length;
    const sdk = [...POPULATION.keys()].filter((k) => k.startsWith('sdk ')).length;
    expect(cc).toBeGreaterThanOrEqual(1400);
    expect(sdk).toBeGreaterThanOrEqual(140);
  });

  it('every pair has a verdict or a baseline entry, never both', () => {
    const missing: string[] = [];
    const stale: string[] = [];
    for (const [row, { keys, provider }] of POPULATION) {
      const listed = new Set(BASELINE.get(row) ?? []);
      for (const key of keys) {
        const verdict = verdictOf(row, key, provider);
        if (verdict === undefined && !listed.has(key)) missing.push(`${row} ${key}`);
        if (verdict !== undefined && listed.has(key)) stale.push(`${row} ${key}`);
      }
    }
    expect(missing, 'unmeasured pairs: measure them or add them to the baseline').toEqual([]);
    expect(stale, 'measured pairs: drop them from the baseline').toEqual([]);
  });

  it('the baseline only shrinks (an exact count a measurement lowers)', () => {
    const total = [...BASELINE.values()].reduce((n, keys) => n + keys.length, 0);
    // Lower this with each measurement. Never raise it: a new population pair
    // is measured before it lands (or the raise is argued in review).
    expect(total).toBe(BASELINE_PAIRS);
    // And its membership: an equal-count swap (one key measured, another
    // added) changes the digest, so every change to the list is a visible edit
    // here. Recompute with the `sha256` of the sorted `route type key` lines.
    const pairs = [...BASELINE]
      .flatMap(([row, keys]) => keys.map((key) => `${row} ${key}`))
      .sort()
      .join('\n');
    expect(createHash('sha256').update(pairs).digest('hex')).toBe(BASELINE_DIGEST);
  });

  it('the baseline names nothing outside the population', () => {
    const outside: string[] = [];
    for (const [row, keys] of BASELINE) {
      const inRow = new Set(POPULATION.get(row)?.keys ?? []);
      for (const key of keys) if (!inRow.has(key)) outside.push(`${row} ${key}`);
    }
    expect(outside).toEqual([]);
  });

  it('every measured row is a population pair with a well-formed verdict', () => {
    for (const route of ['cc-api', 'sdk'] as const) {
      for (const [type, rows] of UNSET_REVERT_VERDICTS[route]) {
        for (const [key, verdict] of Object.entries(rows)) {
          expect(POPULATION.get(`${route} ${type}`)?.keys, `${route} ${type} ${key}`).toContain(key);
          expect(verdict.measuredOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          if (verdict.verdict === 'irreversible') expect(verdict.reason.length).toBeGreaterThan(20);
        }
      }
    }
  });
});
