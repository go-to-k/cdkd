import * as cdk from 'aws-cdk-lib';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import { Construct } from 'constructs';

/**
 * A Keyspaces table: its update runs about 25 s in Cloud Control, long enough to interrupt.
 *
 * covers: AWS::Cassandra::Keyspace
 * covers: AWS::Cassandra::Table
 */
export class CcForceQuitUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const ttl = process.env['FIXTURE_VERSION'] === 'v2' ? 7200 : 3600;

    const keyspace = new cassandra.CfnKeyspace(this, 'Keyspace', {
      keyspaceName: 'cdkd_cc_force_quit_update',
    });
    const table = new cassandra.CfnTable(this, 'Table', {
      keyspaceName: keyspace.ref,
      tableName: 'items',
      partitionKeyColumns: [{ columnName: 'id', columnType: 'text' }],
      defaultTimeToLive: ttl,
    });
    table.addDependency(keyspace);
  }
}
