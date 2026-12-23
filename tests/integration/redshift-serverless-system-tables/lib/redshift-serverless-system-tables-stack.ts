import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as redshiftserverless from 'aws-cdk-lib/aws-redshiftserverless';
import type { Construct } from 'constructs';

const PHASES: Record<string, { tables?: string[]; logExports: string[] }> = {
  on: { tables: ['sys_query_history'], logExports: ['userlog'] },
  // Another property changes while the integration stays, then one of its own members.
  logs: { tables: ['sys_query_history'], logExports: ['userlog', 'connectionlog'] },
  tables: { tables: ['sys_query_history', 'sys_query_detail'], logExports: ['userlog', 'connectionlog'] },
  // The removal, beside a change Cloud Control applies.
  off: { logExports: ['userlog'] },
};

/** covers: AWS::RedshiftServerless::Namespace */
export class RedshiftServerlessSystemTablesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = PHASES[process.env.CDKD_TEST_PHASE ?? 'on'];
    if (phase === undefined) throw new Error(`unknown phase ${process.env.CDKD_TEST_PHASE}`);

    // AWS refuses the same key sent again once the tables exist, so every later phase tests that.
    const key = new kms.Key(this, 'Key', {
      description: 'cdkd-integ-system-tables',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: ['systemtables.redshift.amazonaws.com', 'maintenance.s3tables.amazonaws.com'].map(
          (service) => new iam.ServicePrincipal(service)
        ),
        actions: ['kms:GenerateDataKey', 'kms:Decrypt', 'kms:DescribeKey'],
        resources: ['*'],
      })
    );

    // No workgroup, so the namespace costs nothing.
    const namespace = new redshiftserverless.CfnNamespace(this, 'Namespace', {
      namespaceName: 'cdkd-integ-system-tables',
      logExports: phase.logExports,
    });
    // aws-cdk-lib does not model the property yet.
    if (phase.tables !== undefined) {
      namespace.addPropertyOverride('SystemTableIntegration', {
        SystemTables: phase.tables,
        // A shared scope would put other warehouses' tables in what verify.sh deletes.
        Granularity: 'namespace',
        KmsKeyId: key.keyArn,
      });
    }
  }
}
