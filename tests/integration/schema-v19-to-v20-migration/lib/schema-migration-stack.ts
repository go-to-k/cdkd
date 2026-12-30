import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::SSM::Parameter, AWS::DynamoDB::Table
 *
 * go-to-k/cdkd#9741: a rollback that re-creates a copy writes a token into its record (state v20).
 * CDKD_TEST_PHASE: `base` names Subject `<stack>-subject-a`; `fail` renames it to `-subject-b` (a
 * replacement whose old copy's delete is deferred), creates Extra, and Breaker's value fails its
 * pattern after both. `auto-base` / `auto-fail` hold only AutoTable, whose key changes in `auto-fail`
 * (re-created delete-first under the same name with --replace) before AutoBreaker fails.
 */
export class SchemaV19ToV20MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env['CDKD_TEST_PHASE'] ?? 'base';
    if (phase === 'auto-base' || phase === 'auto-fail') {
      this.autoArm(phase === 'auto-fail');
      return;
    }
    const fail = phase === 'fail';
    const subject = new ssm.CfnParameter(this, 'Subject', {
      name: `${this.stackName}-subject-${fail ? 'b' : 'a'}`,
      type: 'String',
      value: fail ? 'v2' : 'v1',
    });
    if (fail) {
      const extra = new ssm.CfnParameter(this, 'Extra', {
        name: `${this.stackName}-extra`,
        type: 'String',
        value: 'created',
      });
      const breaker = new ssm.CfnParameter(this, 'Breaker', {
        name: `${this.stackName}-breaker`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.addResourceDependency(subject);
      breaker.addResourceDependency(extra);
    }
  }

  private autoArm(fail: boolean): void {
    const key = fail ? 'b' : 'a';
    const table = new dynamodb.CfnTable(this, 'AutoTable', {
      tableName: `${this.stackName}-auto`,
      billingMode: 'PAY_PER_REQUEST',
      keySchema: [{ attributeName: key, keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: key, attributeType: 'S' }],
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (fail) {
      const breaker = new ssm.CfnParameter(this, 'AutoBreaker', {
        name: `${this.stackName}-auto-breaker`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.addResourceDependency(table);
    }
  }
}
