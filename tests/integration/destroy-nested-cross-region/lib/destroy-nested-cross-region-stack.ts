import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';

export const STACK_NAME = 'CdkdDestroyNestedXregionExample';
export const STACK_REGION = 'us-west-2';
/** Explicit name so verify.sh can create a same-named sentinel stream in the CLI's region. */
export const CHILD_STREAM_NAME = `${STACK_NAME}-child-stream`;
export const PARENT_API_NAME = `${STACK_NAME}-api`;

class ChildNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // The logical id `Child` makes the child's state key `<parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
    new kinesis.Stream(this, 'Stream', {
      streamName: CHILD_STREAM_NAME,
      shardCount: 1,
      streamMode: kinesis.StreamMode.PROVISIONED,
      encryption: kinesis.StreamEncryption.UNENCRYPTED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}

/**
 * Keep the parent's REST API: cdkd routes it through Cloud Control, whose client must use the
 * stack's region.
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::Kinesis::Stream
 */
export class CdkdDestroyNestedXregionExample extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new apigateway.CfnRestApi(this, 'Api', { name: PARENT_API_NAME });
    new ChildNestedStack(this, 'Child');
  }
}
