import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as neptunegraph from 'aws-cdk-lib/aws-neptunegraph';
import * as smsvoice from 'aws-cdk-lib/aws-smsvoice';
import * as verifiedpermissions from 'aws-cdk-lib/aws-verifiedpermissions';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * ProtTable/ProtLogGroup start unprotected: --recreate-via-cc-api deletes the SDK copy. Fixed
 * names/tags let cleanup find leftovers.
 * covers: AWS::NeptuneGraph::Graph
 * covers: AWS::SMSVOICE::ProtectConfiguration
 * covers: AWS::VerifiedPermissions::PolicyStore
 * covers: AWS::RDS::GlobalCluster
 * covers: AWS::DocDB::GlobalCluster
 * covers: AWS::DynamoDB::Table
 * covers: AWS::Logs::LogGroup
 */
export class CcProtectionFlipStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new neptunegraph.CfnGraph(this, 'Graph', {
      graphName: 'cdkd-ccprot-graph',
      provisionedMemory: 16,
      deletionProtection: true,
      tags: [{ key: 'cdkd-integ', value: 'ccprot' }],
    });

    new smsvoice.CfnProtectConfiguration(this, 'ProtectConfig', {
      deletionProtectionEnabled: true,
      tags: [{ key: 'cdkd-integ', value: 'ccprot' }],
    });

    new verifiedpermissions.CfnPolicyStore(this, 'PolicyStore', {
      description: 'cdkd-integ-ccprot',
      validationSettings: { mode: 'OFF' },
      deletionProtection: { mode: 'ENABLED' },
    });

    new rds.CfnGlobalCluster(this, 'RdsGlobal', {
      globalClusterIdentifier: 'cdkd-ccprot-rds-global',
      engine: 'aurora-postgresql',
      deletionProtection: true,
    });

    new docdb.CfnGlobalCluster(this, 'DocdbGlobal', {
      globalClusterIdentifier: 'cdkd-ccprot-docdb-global',
      engine: 'docdb',
      deletionProtection: true,
    });

    const moved = process.env.CDKD_TEST_UPDATE === 'true';

    const table = new dynamodb.CfnTable(this, 'ProtTable', {
      tableName: 'cdkd-ccprot-table',
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      billingMode: 'PAY_PER_REQUEST',
      deletionProtectionEnabled: moved,
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const logGroup = new logs.CfnLogGroup(this, 'ProtLogGroup', {
      logGroupName: 'cdkd-ccprot-loggroup',
      retentionInDays: 1,
      deletionProtectionEnabled: moved,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
