/**
 * A read that swallows a failed AWS call must report the keys it lost (`noteUnreadKeys`), or drift
 * takes an unread key for an unset one. Scans every catch of a read function: it rethrows, reports,
 * wraps no AWS call, or is reviewed below.
 */
import { globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
// `typescript-v6` aliases typescript@6: TS7 ships its stable compiler API only under a subpath.
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';

const ROOT = resolve(__dirname, '../../..', 'src/provisioning');
const READ_FUNCTION = /[Rr]ead|fetch|describe|attach|[Bb]ackup|without[A-Z]|[Ll]ive|overlay/;
/** Outside an `if`: a conditional rethrow still swallows the other arm. */
const RETHROWS = /^(throw\b|rethrow|return (await )?[\w.]*memberReadFailure|return Promise\.reject)/;
/** The arm that swallows only what AWS answers for a thing that is not there. */
const NOT_THERE = /[Nn]ot_?[Ff]ound|NoSuch|DoesNotExist|NOT_FOUND|NotExist|settingAbsent/;
const REPORTS = /noteUnread|[nN]otRead\b|glueTagsNotRead/;

/** `<file> <function>` -> how many swallowing catches it holds, and why they lose no compared key. */
const REVIEWED: Readonly<Record<string, readonly [number, string]>> = {
  'cloud-control/declared-read-only.ts createWithoutReadOnly': [
    1,
    'a create, not a read',
  ],
  'cloud-control/read-model-reconcile.ts readModelReconcilingSend': [
    4,
    'a write; propagates the refusal',
  ],
  'cloud-control/read.ts readCcResourceModelOutcome': [
    1,
    'returns the failure to its caller',
  ],
  'never-read-paths.ts neverReadPathsOf': [
    1,
    'makes no AWS call; an unknown path only withholds more',
  ],
  'providers/agentcore-evaluator-provider.ts readBackEvaluator': [
    1,
    'attributes after a write, not drift',
  ],
  'providers/cloudfront-distribution/read-state.ts readCurrentState': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/cloudtrail/read-state.ts readCurrentState': [
    1,
    'swallows a trail that is gone or has no insights',
  ],
  'providers/cloudtrail/read-state.ts readLiveForRecord': [
    1,
    'the update path; warns',
  ],
  'providers/docdb/cluster-update.ts liveGlobalClusterMatches': [
    1,
    'the update path',
  ],
  'providers/dynamodb-globaltable/read.ts readCurrentState': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/dynamodb-table/read-current-state.ts readKinesisStreamSpecification': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/dynamodb-table/read-current-state.ts readOnce': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/dynamodb-table/read-current-state.ts readPointInTimeRecovery': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/dynamodb-table/read-current-state.ts readStreamMembers': [
    2,
    'swallows a missing stream; a drift read throws the rest',
  ],
  'providers/dynamodb-table/read-current-state.ts readTableContributorInsights': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/dynamodb-table/read-current-state.ts readTableResourcePolicy': [
    1,
    'a transient failure after its own write keeps the declared policy; throws the rest',
  ],
  'providers/dynamodb-table/read-current-state.ts readTimeToLive': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/ec2-vpn-gateway-route-propagation-provider.ts attachmentMayArrive': [
    1,
    'an update precondition, not drift',
  ],
  'providers/ec2/read-instance-state.ts readInstanceDetails': [
    1,
    'swallows an instance type without credit specifications',
  ],
  'providers/ec2/read-state.ts readSgIngressByIdentity': [
    1,
    'the rule turns unknown, not unset',
  ],
  'providers/ecr/read-state.ts readPolicyMember': [
    1,
    'marks the member with memberReadFailure',
  ],
  'providers/efs/read-state.ts readFileSystem': [
    3,
    'swallows a policy that is not set or not offered; marks the rest with memberReadFailure',
  ],
  'providers/elasticache/read-state.ts attachTags': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/elbv2-listener-rule-emulator-provider.ts read': [
    1,
    'parses properties, no AWS call',
  ],
  'providers/iam-access-key/held-read.ts readUserId': [
    1,
    'an identity check, not drift',
  ],
  'providers/kms/read-state.ts readCurrentStateKey': [
    2,
    'marks the member with memberReadFailure',
  ],
  'providers/lambda-function/read-state.ts readCurrentState': [
    1,
    'swallows a missing setting only; the extra class is a missing code signing config',
  ],
  'providers/lambda-microvm-image-read.ts describeAliasKeyArn': [
    1,
    'falls back to the recorded id; warns',
  ],
  'providers/lightsail-alarm-provider.ts readAttributesAfterWrite': [
    1,
    'attributes after a write; warns',
  ],
  'providers/logs-loggroup/read-state.ts readCurrentState': [
    2,
    'marks the member with memberReadFailure; a class without the setting',
  ],
  'providers/neptune/read-state.ts attachTags': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/rds-dbproxy-endpoint-provider.ts readCurrentState': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/rds-dbproxy-targetgroup/read-state.ts readCurrentState': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/rds/calls.ts attachTags': [
    1,
    'swallows a not-found answer only',
  ],
  'providers/rds/instance-revert-wait.ts waitForRevertReadback': [
    1,
    'only ends the wait after a revert; the check after the revert reads and compares again',
  ],
  'providers/route53/read-state.ts readHostedZone': [
    2,
    'swallows a not-found answer only',
  ],
  'providers/s3-bucket/read-state-lists.ts isLiveObjectLocked': [
    1,
    'the update path',
  ],
  'providers/s3-bucket/read-state-lists.ts readAbacStatus': [
    1,
    'a drift read is strict, which throws',
  ],
  'providers/s3-tables/read-state.ts readTableMaintenance': [
    1,
    'swallows a missing configuration only',
  ],
  'providers/sns-topic-policy-provider.ts readPolicyForWidening': [
    1,
    'the update path',
  ],
  'providers/sqs-queue-policy-provider.ts readPolicyForWidening': [
    1,
    'the update path',
  ],
  'providers/ssm-parameter/read-state.ts readCurrentState': [
    1,
    'swallows a parameter that is gone',
  ],
  'providers/wafv2/read-state.ts readCurrentState': [
    1,
    'swallows an item that is gone',
  ],
  'read-only-properties.ts getSnapshotReadOnlySchemaPaths': [
    1,
    'a bundled snapshot, no AWS call',
  ],
  'read-only-properties.ts readOnlySchemaPaths': [
    1,
    'a schema lookup, not a resource read',
  ],
};

function enclosingFunction(node: ts.Node): string {
  for (let p = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText();
    if (ts.isVariableDeclaration(p) && p.initializer && ts.isArrowFunction(p.initializer)) {
      return p.name.getText();
    }
  }
  return '';
}

/** The handler and the guarded code of a `catch` clause, `.catch(h)` or `.then(ok, h)`. */
function handlerOf(node: ts.Node): { handler: ts.Node; guarded: string } | undefined {
  if (ts.isCatchClause(node)) return { handler: node.block, guarded: node.parent.tryBlock.getText() };
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const method = node.expression.name.text;
  const handler = method === 'catch' ? node.arguments[0] : method === 'then' ? node.arguments[1] : undefined;
  return handler && { handler, guarded: node.expression.expression.getText() };
}

/** `if (!notThere) throw`, with nothing joined on, or an unconditional throw. */
function propagates(handler: ts.Node): boolean {
  const block = ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) ? handler.body : handler;
  if (!ts.isBlock(block)) return RETHROWS.test(block.getText());
  return block.statements.some((s) => {
    if (RETHROWS.test(s.getText())) return true;
    if (!ts.isIfStatement(s) || !/^\{?\s*throw\b/.test(s.thenStatement.getText())) return false;
    const test = s.expression.getText();
    return test.startsWith('!') && !/&&|\|\|/.test(test) && NOT_THERE.test(test);
  });
}

function scan(file: string, text: string): { swallowed: string[]; seen: number } {
  const swallowed: string[] = [];
  let seen = 0;
  const visit = (node: ts.Node): void => {
    const found = handlerOf(node);
    const name = found && enclosingFunction(node);
    if (found && name && READ_FUNCTION.test(name) && /\bawait\b|\.send\(|\(/.test(found.guarded)) {
      seen++;
      const body = found.handler.getText();
      const parsesOnly = /JSON\.parse|decodeURIComponent/.test(found.guarded) && !/\bawait\b/.test(found.guarded);
      if (!parsesOnly && !propagates(found.handler) && !REPORTS.test(body)) swallowed.push(`${file} ${name}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return { swallowed, seen };
}

const files = globSync('**/*.ts', { cwd: ROOT })
  .sort()
  .map((file) => [file, readFileSync(join(ROOT, file), 'utf8')] as const)
  .filter(([file, text]) => /read/i.test(file.split('/').at(-1)!) || /readCurrentState/i.test(text));

describe('a read reports the keys a failed AWS call lost (#9150)', () => {
  const results = files.map(([file, text]) => scan(file, text));

  it('scans the population (floors)', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(results.reduce((n, r) => n + r.seen, 0)).toBeGreaterThan(150);
    expect(files.filter(([, text]) => REPORTS.test(text)).length).toBeGreaterThanOrEqual(12);
  });

  it('every swallowed failure is reported or reviewed', () => {
    const swallowed: Record<string, number> = {};
    for (const row of results.flatMap((r) => r.swallowed)) swallowed[row] = (swallowed[row] ?? 0) + 1;
    const reviewed = Object.entries(REVIEWED).map(([row, [count]]) => [row, count]);
    expect(swallowed).toEqual(Object.fromEntries(reviewed));
  });

  it('sees an unreported swallow', () => {
    const read = (body: string) => `async function readTags() { try { await c.send(x); } catch (e) { ${body} } }`;
    expect(scan('a.ts', read('log.debug(e);')).swallowed).toEqual(['a.ts readTags']);
    expect(scan('a.ts', read("noteUnreadKeys(context, ['Tags']);")).swallowed).toEqual([]);
    expect(scan('a.ts', read('if (e.x) throw e; log.debug(e);')).swallowed).toEqual(['a.ts readTags']);
    expect(scan('a.ts', read('if (!isNotFound(e)) throw e;')).swallowed).toEqual([]);
    expect(scan('a.ts', 'const readX = () => c.send(x).catch(() => []);').swallowed).toEqual(['a.ts readX']);
  });
});
