import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** covers: AWS::CloudFormation::Stack */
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
        messageRetentionPeriod: 1,
      });
      failing.overrideLogicalId('Failing');
      failing.node.addDependency(child);
    }
  }
}
