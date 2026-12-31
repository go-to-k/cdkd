import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Drift on resources that others of the stack read or need: a parameter value taken with
 * `Fn::GetAtt` (#9846), a stage beside its deployment (#9845), and a trail whose bucket policy
 * drifted too (#9847).
 *
 * covers: AWS::SSM::Parameter, AWS::ApiGateway::Stage, AWS::CloudTrail::Trail
 */
export class DriftDependentReadersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const source = new ssm.StringParameter(this, 'Source', { stringValue: 'one' });
    const reader = new ssm.StringParameter(this, 'Reader', {
      stringValue: source.stringValue,
      description: process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1',
    });
    new cdk.CfnOutput(this, 'SourceValue', { value: source.stringValue });
    (reader.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Reader');
    (source.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Source');

    // Named after the value, so a new value would replace it.
    const naming = new ssm.StringParameter(this, 'Naming', { stringValue: 'one' });
    const named = new ssm.StringParameter(this, 'Named', {
      parameterName: `/${this.stackName}/${naming.stringValue}`,
      stringValue: 'kept',
      simpleName: false,
    });
    (naming.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Naming');
    (named.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Named');

    const api = new apigateway.RestApi(this, 'Api', { cloudWatchRole: false });
    api.root.addMethod(
      'GET',
      new apigateway.MockIntegration({
        integrationResponses: [{ statusCode: '200' }],
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
      }),
      { methodResponses: [{ statusCode: '200' }] }
    );
    (api.deploymentStage.node.defaultChild as apigateway.CfnStage).overrideLogicalId('Stage');

    const bucket = new s3.Bucket(this, 'Logs', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const name = `${this.stackName}-trail`;
    const service = new iam.ServicePrincipal('cloudtrail.amazonaws.com');
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({ principals: [service], actions: ['s3:GetBucketAcl'], resources: [bucket.bucketArn] })
    );
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [service],
        actions: ['s3:PutObject'],
        resources: [bucket.arnForObjects(`AWSLogs/${this.account}/*`)],
        conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control' } },
      })
    );
    const trail = new cloudtrail.CfnTrail(this, 'Trail', {
      trailName: name,
      s3BucketName: bucket.bucketName,
      isLogging: false,
      enableLogFileValidation: true,
    });
    // `cdkd drift` walks logical ids in order, so this one comes before the policy it needs.
    trail.overrideLogicalId('ATrail');
    trail.node.addDependency(bucket.policy!);
    (bucket.policy!.node.defaultChild as s3.CfnBucketPolicy).overrideLogicalId('LogsPolicy');
    (bucket.node.defaultChild as s3.CfnBucket).overrideLogicalId('Logs');
  }
}
