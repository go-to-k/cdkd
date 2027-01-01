/**
 * go-to-k/cdkd#8728: an inner wait sized from the slow-type table or the Cloud
 * Control poll cap must take the user's explicit `--resource-timeout`, or a
 * value the user raised lifts only the outer deadline and the wait still stops
 * at its own cap (a Verified Access endpoint and a Microsoft AD directory
 * stopped at 900 s).
 *
 * Two halves: every such wait reads its cap through `innerWaitCapMs` (a scan
 * of `src/`, with each other reader named and reasoned), and `innerWaitCapMs`
 * answers at least the explicit value for every type the table lists and for
 * a type it does not.
 */
import { describe, it, expect, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  SLOW_CC_OPERATION_TYPES,
  innerWaitCapMs,
  slowCcOperationTimeoutMs,
  type ResourceOperation,
} from '../../../src/provisioning/slow-cc-operation-timeouts.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const HOUR_MS = 60 * 60 * 1000;
const OPERATIONS: ResourceOperation[] = ['CREATE', 'UPDATE', 'DELETE'];
const TYPES = [...SLOW_CC_OPERATION_TYPES, 'AWS::S3::Bucket', 'AWS::SQS::Queue'];

/**
 * The floor sources an inner wait must not read bare. A reader on a line
 * without `innerWaitCapMs(` must be listed below with its reason.
 */
const FLOOR_SOURCES = /\bslowCcOperationTimeoutMs\(|\bMAX_WAIT_TIME_MS\b|\bRDS_DELETE_WAIT_MS\b/;

const OTHER_READERS: Readonly<Record<string, string>> = {
  'src/provisioning/slow-cc-operation-timeouts.ts': 'defines the floor and innerWaitCapMs',
  'src/provisioning/cloud-control-provider.ts': 'declares MAX_WAIT_TIME_MS',
  'src/provisioning/providers/rds/shared.ts': 'defines RDS_DELETE_WAIT_MS from the floor',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('inner waits sized from the slow-type floor (#8728)', () => {
  it('read the cap through innerWaitCapMs or ccPollCapMs, or are a named reader', () => {
    const bare: string[] = [];
    const readers = new Set<string>();
    for (const path of sourceFiles(join(ROOT, 'src'))) {
      const file = relative(ROOT, path);
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
          if (!FLOOR_SOURCES.test(code) || /innerWaitCapMs\(|ccPollCapMs\(|sdkWaitCapMs\(/.test(code)) return;
          // An import, or one name of a multi-line import list.
          if (code.startsWith('import ') || /^[A-Za-z_]\w*,?$/.test(code)) return;
          if (OTHER_READERS[file] !== undefined) readers.add(file);
          else bare.push(`${file}:${i + 1}: ${code}`);
        });
    }
    expect(bare).toEqual([]);
    // A listed reader that no longer reads bare leaves the list.
    expect([...readers].sort()).toEqual(Object.keys(OTHER_READERS).sort());
  });
});

/**
 * go-to-k/cdkd#8731: every fixed wait cap under `src/provisioning/` — a
 * `maxWaitTime` / `maxWaitMs` / `maxWaitSeconds` given a literal or a
 * constant, or a `*_WAIT_MS`-style constant read outside its definition — goes
 * through a helper that honours an explicit `--resource-timeout`
 * (`sdkWaitCapMs`, `sdkWaitPolls`, `halfTimeoutWaitCapMs`, `innerWaitCapMs`),
 * reads the registry or the enclosing deadline itself, or is classified here
 * with its reason and its count of such lines. A new cap, or one more line in
 * a classified file, fails until it is honoured or classified; a classified
 * file that drops a line fails until its count follows.
 */
const CAP = new RegExp(
  [
    // A `maxWait*` given a literal, a constant or a field.
    String.raw`\bmaxWait(?:Time|Ms|Seconds)\b\??\s*[:=]\s*(?:\d|[A-Z][A-Z0-9_]*\b|this\.)`,
    // A field holding a wait cap, read.
    String.raw`\bthis\.(?:maxWait\w*|\w*(?:MaxWait|WaitTimeout|RetryBudget)\w*)\b`,
    // A poll count given a literal or a constant.
    String.raw`\bmax(?:Attempts|Polls)\b\??\s*[:=]\s*(?:\d|[A-Z][A-Z0-9_]*\b)`,
    // A deadline from a literal.
    String.raw`\bDate\.now\(\) \+ \d`,
    // A cap constant read outside its definition.
    String.raw`\b[A-Z][A-Z0-9_]*_(?:MAX_WAIT_MS|WAIT_MS|WAIT_CAP_MS|WAIT_SECONDS|MAX_POLLS|WAIT_ATTEMPTS|POLL_MAX_ATTEMPTS|SETTLE_POLLS|TIMEOUT_MS|BUDGET_MS|BUDGET_SECONDS)\b`,
  ].join('|')
);
const HONOURS =
  /sdkWaitCapMs\(|sdkWaiterSeconds\(|sdkWaitPolls\(|halfTimeoutWaitCapMs\(|innerWaitCapMs\(|withinEnclosingDeadlineMs\(|enclosingDeadlineRemainingMs\(|resolvedResourceTimeoutMs\(|resolvedPerTypeResourceTimeoutMs\(/;
/** A helper call up to its first closing parenthesis. */
const HELPER_CALL =
  /(?:sdkWaitCapMs|sdkWaiterSeconds|sdkWaitPolls|halfTimeoutWaitCapMs|innerWaitCapMs|withinEnclosingDeadlineMs)\([^)]*\)/g;
/** A constant's own definition (its reads are what count). */
const CONSTANT_DEFINITION =
  /^(export )?(const|(private |public |protected )?(static )?readonly) [A-Z][A-Z0-9_]* ?[=:]/;

/**
 * Counted per file: a classified line swapped for a new bare cap in the same
 * file passes, a line holding a helper call is honoured whole, and a cap held
 * in a lower-case local or parameter (`maxWaitTime: lbWait`) is not seen.
 */
const CLASSIFIED: Readonly<Record<string, readonly [number, string]>> = {
  'src/provisioning/cloud-control/canary-remnant.ts': [6, "one answer's own timeout, and the bounded cleanup of a failed create, which runs on past the deadline"],
  'src/provisioning/cloud-control/create.ts': [1, "the timeout of one delete request of that cleanup"],
  'src/provisioning/cloud-control/delete-companions.ts': [3, 'one companion read, bounded by its own timeout (not a wait on the operation)'],
  'src/provisioning/cloud-control/replication-instance-resend.ts': [1, "tells the end of the handler's own wait from an answer; the loop itself ends at ccPollCapMs"],
  'src/provisioning/esm-role-interface-wait.ts': [1, 'passes the remaining budget its caller sized with halfTimeoutWaitCapMs'],
  'src/provisioning/final-snapshot/ebs.ts': [1, "the final snapshot taken before a delete, bounded on its own; not the resource's own operation"],
  'src/provisioning/final-snapshot/in-flight-delete.ts': [1, "the final snapshot taken before a delete, bounded on its own; not the resource's own operation"],
  'src/provisioning/final-snapshot/pre-delete.ts': [2, "the final snapshot taken before a delete, bounded on its own; not the resource's own operation"],
  'src/provisioning/ipam-pool-cidr-release.ts': [1, 'the release wait object; its budget is ipamPoolCidrReleaseBudgetMs (halfTimeoutWaitCapMs)'],
  'src/provisioning/providers/agentcore-runtime/wait.ts': [1, 'the soft wait before a delete, kept at its own cap so the delete runs inside the deadline'],
  'src/provisioning/providers/apigateway/core.ts': [1, 'an SDK client retry setting, not a wait'],
  'src/provisioning/providers/asg-provider.ts': [2, 'the target-group set converging after an update (30 s), and its message'],
  'src/provisioning/providers/cognito-provider.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/cognito/mfa-apply.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/custom-resource-provider.ts': [3, "custom resource: the backing Lambda's waiters, recycle budgets and sync response timeout; the async response wait takes the request type's --resource-timeout (#8742)"],
  'src/provisioning/providers/custom-resource/dispatch.ts': [3, "custom resource: the backing Lambda's waiters, recycle budgets and sync response timeout; the async response wait takes the request type's --resource-timeout (#8742)"],
  'src/provisioning/providers/custom-resource/lambda-waiter.ts': [1, "custom resource: the backing Lambda's waiters, recycle budgets and sync response timeout; the async response wait takes the request type's --resource-timeout (#8742)"],
  'src/provisioning/providers/custom-resource/recycle.ts': [5, "custom resource: the backing Lambda's waiters, recycle budgets and sync response timeout; the async response wait takes the request type's --resource-timeout (#8742)"],
  'src/provisioning/providers/custom-resource/response.ts': [2, "custom resource: the backing Lambda's waiters, recycle budgets and sync response timeout; the async response wait takes the request type's --resource-timeout (#8742)"],
  'src/provisioning/providers/db-instance-modify-retry.ts': [1, 'a busy-instance modify retry; callers pass their own cap'],
  'src/provisioning/providers/deletion-protection-compensation/final-snapshot-wait.ts': [1, 'the protection flip / final snapshot settle, bounded by the remaining deadline'],
  'src/provisioning/providers/docdb/cluster-delete.ts': [3, 'the --remove-protection flip retry (bounded by the remaining deadline) and the global-cluster busy retry'],
  'src/provisioning/providers/docdb/cluster-update.ts': [2, 'the settle waits after a modify returned; a major upgrade waits with sdkWaitCapMs'],
  'src/provisioning/providers/docdb/shared.ts': [2, "already max(cap, the enclosing deadline's remaining time)"],
  'src/provisioning/providers/docdb/wait.ts': [1, 'the 300 s settle wait after a modify'],
  'src/provisioning/providers/dynamodb-delete-budget.ts': [2, "the delete allowance's floor and its raise under an explicit --resource-timeout (#8742)"],
  'src/provisioning/providers/dynamodb-globaltable/capacity.ts': [1, 'passes or defaults a cap that beginDeleteWait / sdkWaitPolls / halfTimeoutWaitCapMs raise at its wait under an explicit --resource-timeout (#8742)'],
  'src/provisioning/providers/dynamodb-globaltable/clients.ts': [1, "the delete's minimum outer deadline (getMinResourceTimeoutMs)"],
  'src/provisioning/providers/dynamodb-globaltable/create-support.ts': [1, 'the vector-index busy re-arm count, which waitForIndexesActive raises through beginDeleteWait (#8742)'],
  'src/provisioning/providers/dynamodb-globaltable/delete.ts': [1, 'the vector-index busy re-arm count, which waitForIndexesActive raises through beginDeleteWait (#8742)'],
  'src/provisioning/providers/dynamodb-globaltable/replica-ops.ts': [2, 'passes or defaults a cap that beginDeleteWait / sdkWaitPolls / halfTimeoutWaitCapMs raise at its wait under an explicit --resource-timeout (#8742)'],
  'src/provisioning/providers/dynamodb-globaltable/replica-settings.ts': [1, "a settle poll or busy retry after the operation returned, not the table's own operation"],
  'src/provisioning/providers/dynamodb-globaltable/waits.ts': [3, 'passes or defaults a cap that beginDeleteWait / sdkWaitPolls / halfTimeoutWaitCapMs raise at its wait under an explicit --resource-timeout (#8742)'],
  'src/provisioning/providers/dynamodb-settle-waits.ts': [4, "a settle poll or busy retry after the operation returned, not the table's own operation"],
  'src/provisioning/providers/dynamodb-table-provider.ts': [1, "the delete's minimum outer deadline (getMinResourceTimeoutMs)"],
  'src/provisioning/providers/dynamodb-table/kinesis.ts': [3, "a settle poll or busy retry after the operation returned, not the table's own operation"],
  'src/provisioning/providers/dynamodb-table/table-helpers.ts': [2, 'passes or defaults a cap that beginDeleteWait / sdkWaitPolls / halfTimeoutWaitCapMs raise at its wait under an explicit --resource-timeout (#8742)'],
  'src/provisioning/providers/dynamodb-table/table-settings.ts': [1, "a settle poll or busy retry after the operation returned, not the table's own operation"],
  'src/provisioning/providers/dynamodb-table/update-billing.ts': [4, 'passes or defaults a cap that beginDeleteWait / sdkWaitPolls / halfTimeoutWaitCapMs raise at its wait under an explicit --resource-timeout (#8742)'],
  'src/provisioning/providers/dynamodb-table/waits.ts': [4, 'a poll count the table ACTIVE wait raises (sdkWaitPolls / beginDeleteWait, #8742), and the Kinesis destination settle polls after the update returned'],
  'src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.ts': [1, 'waits for another resource (the gateway attachment), not its own operation'],
  'src/provisioning/providers/ec2/common.ts': [1, 'the IPAM release wait object; its caller wraps it in halfTimeoutWaitCapMs'],
  'src/provisioning/providers/ec2/instance-create.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/ec2/instance-lifecycle.ts': [2, 'a small bounded retry and the volume-attachment wait of another resource'],
  'src/provisioning/providers/ec2/instance-settle-wait.ts': [1, 'a settle poll after the operation returned; callers pass their own count'],
  'src/provisioning/providers/ec2/instance-ssm.ts': [1, 'waits for another resource (the instance role) to propagate'],
  'src/provisioning/providers/ec2/nat-gateway.ts': [1, 'an error message naming the settle budget'],
  'src/provisioning/providers/ec2/security-group.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/ec2/subnet-attributes.ts': [2, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/ec2/vpc.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/ecs/cluster-attachments.ts': [1, 'a settle poll after the operation returned; callers pass their own count'],
  'src/provisioning/providers/efs/core.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/efs/settle-waits.ts': [1, 'a settle poll after the operation returned; callers pass their own count'],
  'src/provisioning/providers/emr-cluster-provider.ts': [2, 'the constructor default and the outer deadline it lifts (getMinResourceTimeoutMs); its waits read it through sdkWaitCapMs, and the scaling-policy budget is sized from it'],
  'src/provisioning/providers/emr-instance-fleet-config-provider.ts': [2, 'the constructor default and the outer deadline it lifts (getMinResourceTimeoutMs); its waits read it through sdkWaitCapMs, and the scaling-policy budget is sized from it'],
  'src/provisioning/providers/emr-instance-group-config-provider.ts': [4, 'the constructor default and the outer deadline it lifts (getMinResourceTimeoutMs); its waits read it through sdkWaitCapMs, and the scaling-policy budget is sized from it'],
  'src/provisioning/providers/emr-instance-group-config/scaling-policy-wait.ts': [2, "the scaling-policy settle budget, sized from the caller's cap"],
  'src/provisioning/providers/fsx-filesystem-provider.ts': [2, 'the constructor default and the outer deadline it lifts (getMinResourceTimeoutMs); its waits read it through sdkWaitCapMs'],
  'src/provisioning/providers/iam-create-client.ts': [1, 'an SDK client retry setting, not a wait'],
  'src/provisioning/providers/iam-role/delete.ts': [1, 'name-hold stability polls before a delete, not the operation itself'],
  'src/provisioning/providers/iam-user-group/group.ts': [1, 'name-hold stability polls before a delete, not the operation itself'],
  'src/provisioning/providers/lakeformation-data-lake-settings-provider.ts': [1, 'a small bounded retry of a read-merge-write, not a wait on the operation'],
  'src/provisioning/providers/lambda-eventsource/delete.ts': [1, 'the no-flag branch of a budget sized from half the explicit value'],
  'src/provisioning/providers/lambda-eventsource/settle-wait.ts': [1, 'a settle poll after the operation returned; callers pass their own count'],
  'src/provisioning/providers/lambda-function/update.ts': [1, 'the soft wait before a delete, kept at its own cap so the delete runs inside the deadline'],
  'src/provisioning/providers/lightsail-alarm-provider.ts': [1, 'an SDK client retry setting, not a wait'],
  'src/provisioning/providers/neptune/cluster-delete.ts': [2, 'the --remove-protection flip retry while the database is busy, bounded by the remaining deadline'],
  'src/provisioning/providers/neptune/instance.ts': [2, 'the --remove-protection flip retry while the database is busy, bounded by the remaining deadline'],
  'src/provisioning/providers/neptune/shared.ts': [2, "already max(cap, the enclosing deadline's remaining time)"],
  'src/provisioning/providers/neptune/waits.ts': [1, 'the default 300 s settle wait after a modify; a major upgrade passes sdkWaitCapMs'],
  'src/provisioning/providers/pipes/create.ts': [1, 'the cleanup of a failed create (60 s)'],
  'src/provisioning/providers/rds/cluster-delete.ts': [2, 'the --remove-protection flip retry while the database is busy, bounded by the remaining deadline'],
  'src/provisioning/providers/rds/cluster-update.ts': [1, 'the unbounded cap of the engine-upgrade wait, through sdkWaitCapMs'],
  'src/provisioning/providers/rds/instance-delete.ts': [2, 'the --remove-protection flip retry while the database is busy, bounded by the remaining deadline'],
  'src/provisioning/providers/route53/hosted-zone-delete.ts': [1, "the environment override's parse; the wait reads it through sdkWaitCapMs (#8742)"],
  'src/provisioning/providers/s3-bucket/adopt.ts': [1, 'one identity read, bounded by its own timeout'],
  'src/provisioning/providers/s3-bucket/apply-core.ts': [1, 'the metadata-table sub-step budget, not the bucket operation'],
  'src/provisioning/providers/s3-bucket/survivor-identity.ts': [1, 'a bounded identity listing, not a wait on the operation'],
  'src/provisioning/providers/s3-bucket/update-delete.ts': [2, 'a bounded identity listing and a small retry, not a wait on the operation'],
  'src/provisioning/providers/s3-directory-bucket/delete.ts': [1, 'a small bounded retry of one call, not a wait on the operation'],
  'src/provisioning/providers/s3-tables/table-bucket.ts': [1, 'name-hold stability polls before a delete, not the operation itself'],
  'src/provisioning/providers/s3-vectors-provider.ts': [1, 'name-hold stability polls before a delete, not the operation itself'],
  'src/provisioning/providers/servicediscovery/service.ts': [1, 'draining registered instances before a delete, a sub-step budget'],
};

function unhonouredCapLines(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const path of sourceFiles(join(ROOT, 'src', 'provisioning'))) {
    const file = relative(ROOT, path);
    // A value the formatter moved to the next line is read with its key.
    // So is a helper call the formatter spread over several lines.
    const text = readFileSync(path, 'utf8')
      .replace(/([:=])\n\s*/g, '$1 ')
      .replace(HELPER_CALL, (call) => call.replace(/\n\s*/g, ' '));
    for (const line of text.split('\n')) {
      const code = line.trim();
      if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) continue;
      if (code.startsWith('import ') || /^[A-Za-z_]\w*,?$/.test(code)) continue;
      if (CONSTANT_DEFINITION.test(code)) continue;
      if (CAP.test(code) && !HONOURS.test(code)) counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  return counts;
}

describe('fixed wait caps honour --resource-timeout or are classified (#8731)', () => {
  it('matches the classified counts exactly', () => {
    const found = Object.fromEntries([...unhonouredCapLines()].sort(([a], [b]) => a.localeCompare(b)));
    const classified = Object.fromEntries(
      Object.entries(CLASSIFIED)
        .map(([file, [count]]) => [file, count] as const)
        .sort(([a], [b]) => a.localeCompare(b))
    );
    expect(found).toEqual(classified);
  });
});

describe('innerWaitCapMs (#8728)', () => {
  afterEach(() => clearResolvedResourceTimeouts());

  it('keeps the own cap and the floor when the user set nothing', () => {
    for (const type of TYPES) {
      for (const op of OPERATIONS) {
        expect(innerWaitCapMs(type, op, 900_000)).toBe(
          Math.max(900_000, slowCcOperationTimeoutMs(type, op))
        );
      }
    }
  });

  it('rises to an explicit per-type value above it, for every listed type and operation', () => {
    for (const type of TYPES) {
      setResolvedResourceTimeouts({ perTypeMs: { [type]: 5 * HOUR_MS } });
      for (const op of OPERATIONS) expect(innerWaitCapMs(type, op, 900_000)).toBe(5 * HOUR_MS);
    }
  });

  it('rises to an explicit bare value above it', () => {
    setResolvedResourceTimeouts({ globalMs: 4 * HOUR_MS });
    for (const type of TYPES) {
      for (const op of OPERATIONS) expect(innerWaitCapMs(type, op, 900_000)).toBe(4 * HOUR_MS);
    }
  });

  it('never falls below its own cap for a smaller explicit value (the outer deadline fires first)', () => {
    setResolvedResourceTimeouts({ globalMs: 60_000, perTypeMs: { 'AWS::S3::Bucket': 60_000 } });
    for (const type of TYPES) {
      for (const op of OPERATIONS) {
        expect(innerWaitCapMs(type, op, 900_000)).toBe(
          Math.max(900_000, slowCcOperationTimeoutMs(type, op))
        );
      }
    }
  });

  it('gives the two types that outlived the poll cap a 60-minute create floor', () => {
    for (const type of ['AWS::EC2::VerifiedAccessEndpoint', 'AWS::DirectoryService::MicrosoftAD']) {
      expect(slowCcOperationTimeoutMs(type, 'CREATE')).toBe(HOUR_MS);
    }
  });
});
