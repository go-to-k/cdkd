import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as efs from 'aws-cdk-lib/aws-efs';

/**   covers: AWS::EFS::FileSystem */
export class EfsImmutableReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE === 'true' ? 'generalPurpose' : 'maxIO';
    const fs = new efs.CfnFileSystem(this, 'Fs', {
      performanceMode: mode,
      fileSystemTags: [{ key: 'Name', value: `${cdk.Stack.of(this).stackName}-fs` }],
    });
    fs.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'FsId', { value: fs.ref });
    new cdk.CfnOutput(this, 'Mode', { value: mode });
  }
}
