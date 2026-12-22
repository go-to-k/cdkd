import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';

/**
 * Consecutive deploys must declare different values: a NO_CHANGE resource is never provisioned, so
 * cannot flip.
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
  'urls-removed': 'b',
};

/**
 * Resources under test must stay unreferenced, so --recreate-via-cc-api replaces only them.
 * covers: AWS::EC2::VPC, AWS::EC2::InternetGateway, AWS::EC2::NetworkAcl,
 * AWS::IAM::User, AWS::IAM::Group, AWS::IAM::InstanceProfile,
 * AWS::StepFunctions::StateMachine, AWS::Lambda::Url, AWS::Cognito::UserPool,
 * AWS::CloudFront::OriginAccessControl, AWS::KMS::Alias
 */
export class CcToSdkRerouteCommonTypes2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phaseName = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phaseName] ?? 'a';
    const phase = `phase-${value}`;
    const phaseTags = [{ key: 'cdkd-phase', value: phase }];
    const fixed = (resource: cdk.CfnResource, logicalId: string): void => {
      resource.overrideLogicalId(logicalId);
    };

    fixed(new ec2.CfnVPC(this, 'SubjectVpc', { cidrBlock: '10.43.0.0/24', tags: phaseTags }), 'RerouteVpc');
    fixed(new ec2.CfnInternetGateway(this, 'InternetGateway', { tags: phaseTags }), 'RerouteInternetGateway');

    const hostVpc = new ec2.CfnVPC(this, 'HostVpc', { cidrBlock: '10.44.0.0/24' });
    fixed(new ec2.CfnNetworkAcl(this, 'NetworkAcl', { vpcId: hostVpc.ref, tags: phaseTags }), 'RerouteNetworkAcl');

    const userPassword = new secretsmanager.Secret(this, 'UserPassword', {
      generateSecretString: { passwordLength: 32 },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const user = new iam.CfnUser(this, 'User', {
      tags: phaseTags,
      loginProfile: { password: userPassword.secretValue.unsafeUnwrap(), passwordResetRequired: true },
    });
    user.addPropertyOverride('LoginProfile.MaxSigninSessionDuration', 7200);
    fixed(user, 'RerouteUser');
    fixed(new iam.CfnGroup(this, 'Group', { path: `/${phase}/` }), 'RerouteGroup');

    const ec2Trust = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    };
    const roleA = new iam.CfnRole(this, 'ProfileRoleA', { assumeRolePolicyDocument: ec2Trust });
    const roleB = new iam.CfnRole(this, 'ProfileRoleB', { assumeRolePolicyDocument: ec2Trust });
    fixed(
      new iam.CfnInstanceProfile(this, 'InstanceProfile', { roles: [value === 'a' ? roleA.ref : roleB.ref] }),
      'RerouteInstanceProfile'
    );

    const statesRole = new iam.CfnRole(this, 'StatesRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: 'states.amazonaws.com' }, Action: 'sts:AssumeRole' }],
      },
    });
    fixed(
      new sfn.CfnStateMachine(this, 'StateMachine', {
        roleArn: statesRole.attrArn,
        definitionString: JSON.stringify({
          StartAt: 'Done',
          States: { Done: { Type: 'Pass', Result: phase, End: true } },
        }),
      }),
      'RerouteStateMachine'
    );

    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
    });
    const live = new lambda.Alias(this, 'Live', { aliasName: 'live', version: handler.currentVersion });
    if (phaseName !== 'urls-removed') {
      // AWS refuses a Cors block without AllowOrigins.
      const cors = { allowOrigins: ['https://example.com'], maxAge: value === 'a' ? 100 : 200 };
      fixed(
        new lambda.CfnUrl(this, 'FunctionUrl', { targetFunctionArn: handler.functionArn, authType: 'AWS_IAM', cors }),
        'RerouteFunctionUrl'
      );
      const qualifiedUrl = new lambda.CfnUrl(this, 'QualifiedFunctionUrl', {
        targetFunctionArn: handler.functionArn,
        qualifier: live.aliasName,
        authType: 'AWS_IAM',
        cors,
      });
      qualifiedUrl.node.addDependency(live);
      fixed(qualifiedUrl, 'RerouteQualifiedFunctionUrl');
    }

    const userPool = new cognito.CfnUserPool(this, 'UserPool', { userPoolTags: { 'cdkd-phase': phase } });
    userPool.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    fixed(userPool, 'RerouteUserPool');

    fixed(
      new cloudfront.CfnOriginAccessControl(this, 'OriginAccessControl', {
        originAccessControlConfig: {
          name: `${this.stackName}-oac`,
          description: phase,
          originAccessControlOriginType: 's3',
          signingBehavior: 'always',
          signingProtocol: 'sigv4',
        },
      }),
      'RerouteOriginAccessControl'
    );

    const keyPolicy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: `arn:${this.partition}:iam::${this.account}:root` },
          Action: 'kms:*',
          Resource: '*',
        },
      ],
    };
    const keyA = new kms.CfnKey(this, 'AliasKeyA', { pendingWindowInDays: 7, keyPolicy });
    const keyB = new kms.CfnKey(this, 'AliasKeyB', { pendingWindowInDays: 7, keyPolicy });
    keyA.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    keyB.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    fixed(
      new kms.CfnAlias(this, 'Alias', {
        aliasName: `alias/${this.stackName}`,
        targetKeyId: value === 'a' ? keyA.ref : keyB.ref,
      }),
      'RerouteAlias'
    );

    new cdk.CfnOutput(this, 'HostVpcId', { value: hostVpc.ref });
    new cdk.CfnOutput(this, 'ProfileRoleAName', { value: roleA.ref });
    new cdk.CfnOutput(this, 'ProfileRoleBName', { value: roleB.ref });
    new cdk.CfnOutput(this, 'StatesRoleName', { value: statesRole.ref });
    new cdk.CfnOutput(this, 'HandlerName', { value: handler.functionName });
    new cdk.CfnOutput(this, 'AliasKeyAId', { value: keyA.ref });
    new cdk.CfnOutput(this, 'AliasKeyBId', { value: keyB.ref });
  }
}
