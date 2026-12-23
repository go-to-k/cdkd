import * as cdk from 'aws-cdk-lib';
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

    // No workgroup, so the namespace costs nothing.
    const namespace = new redshiftserverless.CfnNamespace(this, 'Namespace', {
      namespaceName: 'cdkd-integ-system-tables',
      logExports: phase.logExports,
    });
    // aws-cdk-lib does not model the property yet.
    if (phase.tables !== undefined) {
      namespace.addPropertyOverride('SystemTableIntegration', { SystemTables: phase.tables });
    }
  }
}
