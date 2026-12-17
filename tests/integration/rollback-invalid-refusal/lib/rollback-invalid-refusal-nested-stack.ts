import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Fixture for issue #8488: the #8470 refusal inside a nested stack. The
 * child's table gets a new column in a failed deploy; the parent's rollback
 * reverts the nested row, Keyspaces refuses the child's column drop for good,
 * and the parent's rollback names a deploy of the top-level stack instead of
 * "re-run the rollback".
 *
 * covers: AWS::CloudFormation::Stack
 *
 *   - `Child` (nested): keyspace `Ks` and table `Tbl`, regular columns `name`
 *     and `score`.
 *   - `CDKD_TEST_UPDATE=fail`: Tbl gets column `tags`, and the parent's
 *     `Failing` queue (out of range) is created after the nested row.
 *   - `CDKD_TEST_UPDATE=forward`: the column, without the failing queue (the
 *     deploy forward the rollback names).
 */
class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, withTags: boolean) {
    super(scope, id);
    const ks = new cassandra.CfnKeyspace(this, 'Ks', { keyspaceName: 'cdkd_integ_rollback_invalid_n' });
    ks.overrideLogicalId('Ks');
    ks.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const tbl = new cassandra.CfnTable(this, 'Tbl', {
      keyspaceName: ks.ref,
      tableName: 'items',
      partitionKeyColumns: [{ columnName: 'id', columnType: 'text' }],
      regularColumns: [
        { columnName: 'name', columnType: 'text' },
        { columnName: 'score', columnType: 'int' },
        ...(withTags ? [{ columnName: 'tags', columnType: 'list<text>' }] : []),
      ],
      billingMode: { mode: 'ON_DEMAND' },
    });
    tbl.overrideLogicalId('Tbl');
    tbl.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    tbl.addDependency(ks);
  }
}

export class RollbackInvalidRefusalNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-invalid-refusal');

    const mode = process.env.CDKD_TEST_UPDATE;
    const child = new ChildStack(this, 'Child', mode === 'fail' || mode === 'forward');
    (child.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    if (mode === 'fail') {
      const failing = new sqs.CfnQueue(this, 'Failing', {
        // Out of range (60..1209600): SQS refuses the create.
        messageRetentionPeriod: 1,
      });
      failing.overrideLogicalId('Failing');
      // Created after the nested row's update.
      failing.node.addDependency(child);
    }
  }
}
