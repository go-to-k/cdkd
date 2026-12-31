// go-to-k/cdkd#9866 (class of #7707, #9093): RDS can read `available` and still refuse a call that
// needs a settled instance or cluster, so each such call must be sent through
// `modifyDbInstanceWhenAvailable`, which waits and sends it again.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';

const PROVIDERS = 'src/provisioning/providers';
const NEEDS_SETTLED =
  /^(?:(?:Modify|Reboot|Failover|AddRoleTo|RemoveRoleFrom)DB(?:Instance|Cluster)|(?:Promote|Switchover)ReadReplica(?:DBCluster)?)Command$/;
const HELPERS = new Set(['modifyDbInstanceWhenAvailable', 'whenAvailable']);

interface Call {
  site: string;
  covered: boolean;
}

function callsIn(file: string, text: string): Call[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const calls: Call[] = [];
  const visit = (node: ts.Node, covered: boolean): void => {
    let inside = covered;
    if (ts.isCallExpression(node) && HELPERS.has(node.expression.getText(source))) inside = true;
    if (ts.isNewExpression(node) && NEEDS_SETTLED.test(node.expression.getText(source))) {
      calls.push({ site: `${file} ${node.expression.getText(source)}`, covered });
    }
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(source, false);
  return calls;
}

const files = ['rds', 'neptune', 'docdb'].flatMap((family) => [
  ...readdirSync(join(PROVIDERS, family), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `${family}/${name}`),
  `${family}-provider.ts`,
]);
const calls = files.flatMap((file) => callsIn(file, readFileSync(join(PROVIDERS, file), 'utf8')));

describe('calls that need a settled database', () => {
  it('finds the calls of all three families', () => {
    const covered = calls.filter((call) => call.covered);
    for (const family of ['rds', 'neptune', 'docdb']) {
      expect(covered.some((call) => call.site.startsWith(`${family}/`)), family).toBe(true);
    }
    expect(covered.map((call) => call.site)).toContain('rds/waits.ts RebootDBInstanceCommand');
  });

  // Reviewed: subnet and parameter groups have no such state, and the cleanup of a failed create
  // goes on to the delete whatever the protection switch answers.
  it('sends each through the helper that waits and sends again', () => {
    expect(calls.filter((call) => !call.covered).map((call) => call.site)).toEqual([
      'rds/cluster-create.ts ModifyDBClusterCommand',
    ]);
  });

  it('sees a call sent on its own', () => {
    expect(
      callsIn('x.ts', 'await c.send(new RebootDBInstanceCommand({ DBInstanceIdentifier: id }));')
    ).toEqual([{ site: 'x.ts RebootDBInstanceCommand', covered: false }]);
  });
});
