import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * AWS fetches revision code as the Lambda service, which the asset bucket grants nothing; hence
 * verify.sh's own bucket.
 * covers: AWS::Lambda::WebFunction
 * covers: AWS::Lambda::WebFunctionRevision
 * covers: AWS::Lambda::WebFunctionEndpoint
 * covers: AWS::IAM::Role
 */
export class LocalStartWebFunctionFromStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const required = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} must be set (verify.sh uploads the code)`);
      return value;
    };
    const run = process.env.CDKD_WEBFN_RUN ?? 'r0';
    const prefix = `cdkd-integ-webfn-lsf-${run}`;

    const code = new s3assets.Asset(this, 'Code', { path: path.join(here, '..', 'web') });

    const role = new iam.Role(this, 'ExecutionRole', {
      roleName: `${prefix}-${this.region}`,
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('lambda.amazonaws.com'),
        new iam.AccountRootPrincipal()
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const fn = new lambda.CfnWebFunction(this, 'WebFunction', { functionName: `${prefix}-fn` });
    const revision = new lambda.CfnWebFunctionRevision(this, 'Revision', {
      functionName: fn.ref,
      buildConfig: {
        codeConfig: {
          s3Object: {
            bucket: required('CODE_BUCKET'),
            key: code.s3ObjectKey,
            versionId: required('CODE_VERSION'),
          },
        },
        runtimeConfig: { runtime: 'nodejs24.x' },
      },
      serviceConfig: {
        executionRoleArn: role.roleArn,
        environmentVariables: { ROLE_NAME: role.roleName },
      },
    });
    new lambda.CfnWebFunctionEndpoint(this, 'Endpoint', {
      functionName: fn.ref,
      endpointName: 'prod',
      endpointType: 'HomeRegion',
      authType: 'ApplicationManaged',
      revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
    });

    new cdk.CfnOutput(this, 'CodeKey', { value: code.s3ObjectKey });
  }
}
