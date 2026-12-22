import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Keep FailingBucket without autoDeleteObjects so its delete fails non-empty; UnrelatedOne must
 * sit on the last deletion level.
 * covers: AWS::S3::Bucket
 * covers: AWS::SSM::Parameter
 */
export class DestroyFailedDeleteKeepsDependenciesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const prefix = `/cdkd-integ/${id}`;
    const param = (logicalId: string, name: string): ssm.StringParameter => {
      const p = new ssm.StringParameter(this, logicalId, {
        parameterName: `${prefix}/${name}`,
        stringValue: name,
      });
      (p.node.defaultChild as cdk.CfnResource).overrideLogicalId(logicalId);
      return p;
    };

    const deeper = param('DeeperParam', 'deeper');
    const dep = param('DepParam', 'dep');
    dep.node.addDependency(deeper);

    const bucket = new s3.Bucket(this, 'FailingBucket', {
      bucketName: `cdkd-5670-failing-${this.account}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (bucket.node.defaultChild as cdk.CfnResource).overrideLogicalId('FailingBucket');
    bucket.node.addDependency(dep);

    const unrelatedOne = param('UnrelatedOne', 'unrelated-one');
    const unrelatedTwo = param('UnrelatedTwo', 'unrelated-two');
    unrelatedTwo.node.addDependency(unrelatedOne);
  }
}
