import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

export const FUNCTIONS = ((): number => {
  const raw = process.env.WIDE_WEBFN_COUNT ?? '12';
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    throw new Error(`WIDE_WEBFN_COUNT must be an integer from 1 to 50 (got '${raw}')`);
  }
  return n;
})();

/**
 * Names carry CDKD_WIDE_RUN so a re-create in one run never meets a name AWS still holds.
 * covers: AWS::Lambda::WebFunction
 * covers: AWS::Lambda::WebFunctionRevision
 * covers: AWS::Lambda::WebFunctionEndpoint
 * covers: AWS::IAM::Role
 */
export class WideWebFunctionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const required = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} must be set (verify.sh uploads the code)`);
      return value;
    };
    const run = process.env.CDKD_WIDE_RUN ?? 'r0';
    const prefix = `cdkd-integ-webfn-wide-${run}`;

    const role = new iam.Role(this, 'ExecutionRole', {
      roleName: `${prefix}-${this.region}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const s3Object = {
      bucket: required('CODE_BUCKET'),
      key: required('CODE_KEY'),
      versionId: required('CODE_VERSION'),
    };

    for (let i = 0; i < FUNCTIONS; i++) {
      const fn = new lambda.CfnWebFunction(this, `WebFunction${i}`, {
        functionName: `${prefix}-${i}`,
      });
      const revision = new lambda.CfnWebFunctionRevision(this, `Revision${i}`, {
        functionName: fn.ref,
        buildConfig: {
          codeConfig: { s3Object },
          runtimeConfig: { runtime: 'nodejs24.x' },
        },
        serviceConfig: { executionRoleArn: role.roleArn },
      });
      new lambda.CfnWebFunctionEndpoint(this, `Endpoint${i}`, {
        functionName: fn.ref,
        endpointName: 'prod',
        endpointType: 'HomeRegion',
        authType: 'ApplicationManaged',
        revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
      });
    }
  }
}
