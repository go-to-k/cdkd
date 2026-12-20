import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';

/**
 * A Verified Access CIDR endpoint encrypted with a customer managed key and
 * carrying a policy (go-to-k/cdkd#8729). `CDKD_TEST_STEP`:
 *
 * - unset: `SseSpecification`, `PolicyDocument` and `PolicyEnabled` declared;
 * - `sse-dropped`: `SseSpecification` removed (AWS keeps the key, as under
 *   CloudFormation);
 * - `policy-dropped`: `PolicyDocument` and `PolicyEnabled` removed too.
 *   Cloud Control's request carried the read model's undeclared
 *   `SseSpecification`, and EC2 failed the update with "An internal error has
 *   occurred" (HTTP 500); CloudFormation completes it, the policy ending
 *   disabled and empty, the key kept.
 *
 * A TCP CIDR endpoint needs a user trust provider with native application
 * OIDC options attached to the instance. The OIDC endpoints are dummies:
 * nothing connects through the endpoint. The endpoint takes about 20 minutes
 * to create and to delete.
 *
 * covers: AWS::EC2::VerifiedAccessEndpoint, AWS::EC2::VerifiedAccessGroup,
 * AWS::EC2::VerifiedAccessInstance, AWS::EC2::VerifiedAccessTrustProvider,
 * AWS::KMS::Key, AWS::EC2::VPC, AWS::EC2::Subnet, AWS::EC2::SecurityGroup
 */
export class VerifiedAccessEndpointPolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const step = process.env.CDKD_TEST_STEP;
    const tags = [{ key: 'cdkd-integ', value: 'verified-access-endpoint-policy' }];

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.87.0.0/16', tags });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.87.1.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
      tags,
    });
    const sg = new ec2.CfnSecurityGroup(this, 'EndpointSg', {
      groupDescription: 'cdkd integ verified-access-endpoint-policy',
      vpcId: vpc.ref,
      tags,
    });
    const key = new kms.Key(this, 'SseKey', {
      alias: 'alias/cdkd-integ-va-endpoint-policy',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const idp = 'https://accounts.google.com';
    const trustProvider = new ec2.CfnVerifiedAccessTrustProvider(this, 'TrustProvider', {
      trustProviderType: 'user',
      userTrustProviderType: 'oidc',
      policyReferenceName: 'cdkdvaendpoint',
      nativeApplicationOidcOptions: {
        publicSigningKeyEndpoint: 'https://www.googleapis.com/oauth2/v3/certs',
        issuer: idp,
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        userInfoEndpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
        clientId: 'cdkd-integ-va-endpoint',
        clientSecret: 'cdkd-integ-dummy-client-secret',
        scope: 'openid',
      },
      tags,
    });
    const instance = new ec2.CfnVerifiedAccessInstance(this, 'Instance', {
      verifiedAccessTrustProviderIds: [trustProvider.ref],
      tags,
    });
    const group = new ec2.CfnVerifiedAccessGroup(this, 'Group', {
      verifiedAccessInstanceId: instance.ref,
      tags,
    });
    new ec2.CfnVerifiedAccessEndpoint(this, 'Endpoint', {
      verifiedAccessGroupId: group.ref,
      endpointType: 'cidr',
      attachmentType: 'vpc',
      securityGroupIds: [sg.ref],
      cidrOptions: {
        cidr: '10.87.1.0/24',
        protocol: 'tcp',
        subnetIds: [subnet.ref],
        portRanges: [{ fromPort: 80, toPort: 80 }],
      },
      ...(step === undefined
        ? { sseSpecification: { customerManagedKeyEnabled: true, kmsKeyArn: key.keyArn } }
        : {}),
      ...(step === 'policy-dropped'
        ? {}
        : { policyDocument: 'permit(principal,action,resource);', policyEnabled: true }),
      tags,
    });
  }
}
