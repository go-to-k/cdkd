import * as cdk from 'aws-cdk-lib';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7238. A mysql 8.0 option group declaring one setting of
 * `MARIADB_AUDIT_PLUGIN`. Cloud Control's read model lists every setting of
 * the option: three RDS refuses to be sent (`IsModifiable: false`, e.g.
 * `SERVER_AUDIT_LOGGING`), four with no value, and the modifiable
 * `SERVER_AUDIT_QUERY_LOG_LIMIT`. No DB instance uses the group.
 */
export class RdsOptionGroupRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new rds.OptionGroup(this, 'OG', {
      engine: rds.DatabaseInstanceEngine.mysql({ version: rds.MysqlEngineVersion.VER_8_0 }),
      description: 'cdkd integ rds-option-group-revert',
      configurations: [{ name: 'MARIADB_AUDIT_PLUGIN', settings: { SERVER_AUDIT_EVENTS: 'CONNECT' } }],
    });
  }
}
