import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** Long parameter values: a change to all of them prints far more than the 64 KB a pipe holds. */
export class DiffOutputPipeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const version = process.env.CDKD_TEST_UPDATE === 'true' ? 'new' : 'old';
    for (let i = 0; i < 40; i++) {
      new ssm.StringParameter(this, `Text${i}`, {
        parameterName: `/cdkd-10019/${process.env.CDKD_INTEG_RUN_ID ?? 'local'}/${i}`,
        stringValue: `${version}-${i}-`.repeat(400),
      });
    }
  }
}
