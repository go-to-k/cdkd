/**
 * go-to-k/cdkd#8038 (the third case of #8016 / #8036's class): CloudFormation
 * reads a boolean string in any case, and a state record an older cdkd wrote
 * keeps the template's spelling (`'True'`). A reader comparing a value with
 * `'true'` / `'false'` misses it; `coerceCfnBoolean` / `isTruthyCfnBoolean`
 * read any case.
 *
 * A RATCHET, not a verdict on each line: every exact-case comparison with a
 * boolean string literal in `src/` (an environment variable aside), counted
 * per file. A new one fails here until it either reads through
 * `coerceCfnBoolean` or is a value that really is lowercase (an AWS response
 * attribute such as SQS `FifoQueue`, a CDK tag), and the count is raised in
 * the same review. Removing one lowers its count.
 *
 * Shapes counted, on one line: `=== 'true'` (either side, `!==` too),
 * `case 'true':`, `.includes('true')`, a literal list holding one
 * (`['true', 'false'].includes(...)`, `new Set(['true', ...])`). Not seen:
 * a comparison split over lines, a literal held in a constant first, or a
 * regular expression.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(process.cwd(), 'src');
const COMPARE = new RegExp(
  [
    String.raw`(===|!==)\s*'(true|false)'`,
    String.raw`'(true|false)'\s*(===|!==)`,
    String.raw`case\s+'(true|false)'\s*:`,
    String.raw`\.includes\(\s*'(true|false)'`,
    String.raw`\[[^\]]*'(true|false)'[^\]]*\]\.includes\(`,
    String.raw`new Set\(\s*\[[^\]]*'(true|false)'`,
  ].join('|'),
  'g'
);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (name.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** Per file: the exact-case boolean-literal comparisons it holds. */
const KNOWN: Readonly<Record<string, number>> = Object.fromEntries([
  ['analyzer/diff-calculator/elasticache-online-resharding.ts', 1],
  ['analyzer/diff-calculator/version-upgrade-policy.ts', 1],
  ['analyzer/replacement-rules/batch-compute-environment.ts', 1],
  ['analyzer/replacement-rules/rds-immutability.ts', 2],
  ['analyzer/security-changes/format.ts', 2],
  ['cli/commands/drift/baseline-keys.ts', 1],
  ['cli/commands/export/bucket-notification-release.ts', 1],
  ['cli/commands/import-deployed-parameters.ts', 1],
  ['cli/config-loader.ts', 2],
  ['deployment/deploy-engine/signal-receiver.ts', 3],
  ['deployment/deploy-engine/update-in-place/update-failure-remedy.ts', 1],
  ['deployment/deploy-engine/update/helpers.ts', 2],
  ['deployment/intrinsic-resolver/getatt-stale-shape.ts', 1],
  ['deployment/noecho-declared.ts', 1],
  ['deployment/template-rules.ts', 2],
  ['provisioning/apigwv2-body-import-patch.ts', 2],
  ['provisioning/cc-protection-properties.ts', 2],
  ['provisioning/cloud-control/eks-auto-mode-toggle.ts', 1],
  ['provisioning/cloud-control/eni-secondary-addresses.ts', 2],
  ['provisioning/cloud-control/lakeformation-role-switch.ts', 1],
  ['provisioning/cloud-control/write-only-delete-parameters.ts', 1],
  ['provisioning/cloud-control/write-only-delete-parameters/force-deletes.ts', 1],
  ['provisioning/cloud-control/write-only-delete-parameters/network-firewall.ts', 1],
  ['provisioning/cloud-control/write-only-delete-parameters/rds-automated-backups.ts', 1],
  ['provisioning/config-shape.ts', 2],
  // The `aws-cdk:auto-delete-*` tag: CDK's handler matches `'true'` exactly.
  ['provisioning/data-delete-intent.ts', 1],
  ['provisioning/dynamodb-ttl.ts', 1],
  ['provisioning/emulator-secure-transport.ts', 1],
  ['provisioning/providers/asg/instance-refresh.ts', 4],
  ['provisioning/providers/asg/update-policy.ts', 2],
  ['provisioning/providers/cloudfront-distribution/convert.ts', 1],
  ['provisioning/providers/connect-instance-provider.ts', 1],
  ['provisioning/providers/elbv2/load-balancer-update.ts', 1],
  ['provisioning/providers/elbv2/load-balancer.ts', 1],
  ['provisioning/providers/emr-cluster/shared.ts', 1],
  ['provisioning/providers/kms/shared.ts', 1],
  ['provisioning/providers/lambda-permission-provider.ts', 1],
  ['provisioning/providers/neptune/cluster-create.ts', 1],
  ['provisioning/providers/rds/cluster-restore.ts', 1],
  ['provisioning/providers/rds/drift.ts', 3],
  ['provisioning/providers/rds/instance-create.ts', 1],
  ['provisioning/providers/rds/instance-members.ts', 4],
  ['provisioning/providers/rds/instance-moved-attributes.ts', 3],
  ['provisioning/providers/rds/instance-restore.ts', 1],
  ['provisioning/providers/rds/instance-update.ts', 4],
  ['provisioning/providers/rds/master-credentials.ts', 2],
  ['provisioning/providers/rds/read-replica.ts', 1],
  ['provisioning/providers/route53/record-set.ts', 1],
  ['provisioning/providers/s3-bucket/shared.ts', 1],
  ['provisioning/providers/sns-subscription-provider.ts', 2],
  ['provisioning/providers/sns-subscription/topic-membership.ts', 1],
  ['provisioning/providers/sns-topic/read-state.ts', 2],
  ['provisioning/providers/sqs-queue-provider.ts', 2],
  ['provisioning/resource-name/fallback-rules.ts', 1],
  ['provisioning/restore-source-guard.ts', 2],
  ['provisioning/schema-scalar-coerce.ts', 1],
  // An environment flag read lowercased, not a CFn value.
  ['utils/docker-cmd/sensitive-env.ts', 1],
]);

describe('exact-case boolean string comparisons are a ratchet (go-to-k/cdkd#8038)', () => {
  it('no file gains one unreviewed, and a removed one lowers its count', () => {
    const found: Record<string, number> = {};
    for (const path of sourceFiles(ROOT)) {
      const file = relative(ROOT, path);
      let count = 0;
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes('process.env')) continue;
        count += line.match(COMPARE)?.length ?? 0;
      }
      if (count > 0) found[file] = count;
    }
    // Floor: the scan still sees the reader this ratchet exists for.
    expect(found['provisioning/data-delete-intent.ts']).toBe(1);
    expect(found).toEqual(KNOWN);
  });
});
