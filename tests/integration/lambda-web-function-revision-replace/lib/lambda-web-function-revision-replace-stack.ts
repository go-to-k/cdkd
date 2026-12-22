import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Lambda::WebFunction
 * covers: AWS::Lambda::WebFunctionRevision
 * covers: AWS::Lambda::WebFunctionEndpoint
 * covers: AWS::SSM::Parameter
 */
export class LambdaWebFunctionRevisionReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const required = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} must be set (verify.sh uploads the code)`);
      return value;
    };

    const role = new iam.Role(this, 'ExecutionRole', {
      roleName: `cdkd-integ-webfn-${this.region}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const fn = new lambda.CfnWebFunction(this, 'WebFunction', {
      functionName: 'cdkd-integ-webfn-replace',
    });

    const revision = new lambda.CfnWebFunctionRevision(this, 'Revision', {
      functionName: fn.ref,
      buildConfig: {
        codeConfig: {
          s3Object: {
            bucket: required('CODE_BUCKET'),
            key: required('CODE_KEY'),
            versionId: required('CODE_VERSION'),
          },
        },
        runtimeConfig: { runtime: 'nodejs24.x' },
      },
      serviceConfig: { executionRoleArn: role.roleArn },
    });

    const endpoint = new lambda.CfnWebFunctionEndpoint(this, 'Endpoint', {
      functionName: fn.ref,
      endpointName: process.env['ENDPOINT_NAME'] ?? 'prod',
      endpointType: 'HomeRegion',
      authType: 'ApplicationManaged',
      revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
    });

    const secondaryRegion = process.env['SECONDARY_REGION'] ?? 'us-west-2';
    const regionalEndpoint = new lambda.CfnWebFunctionEndpoint(this, 'RegionalEndpoint', {
      functionName: fn.ref,
      endpointName: process.env['REGIONAL_ENDPOINT_NAME'] ?? 'regional',
      endpointType: 'PerRegion',
      regions: [this.region, secondaryRegion],
      authType: 'ApplicationManaged',
      revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
      scalingConfig: { maxEnvironments: 4 },
    });
    new ssm.CfnParameter(this, 'RegionalDomainParameter', {
      name: '/cdkd-integ/webfn-replace/regional-domain',
      type: 'String',
      value: cdk.Fn.getAtt(regionalEndpoint.logicalId, `RegionalEndpoints.${secondaryRegion}.DomainName`).toString(),
    });
    // Fn::Sub turns the number into the string SSM requires; a bare GetAtt sends a number.
    new ssm.CfnParameter(this, 'RegionalMaxEnvironmentsParameter', {
      name: '/cdkd-integ/webfn-replace/regional-max-environments',
      type: 'String',
      value: cdk.Fn.sub(
        `\${RegionalEndpoint.RegionalEndpoints.${secondaryRegion}.ScalingConfig.MaxEnvironments}`
      ),
    });

    new cdk.CfnOutput(this, 'RevisionId', { value: revision.attrRevisionId });
    new cdk.CfnOutput(this, 'DomainName', { value: endpoint.attrDomainName });
  }
}
