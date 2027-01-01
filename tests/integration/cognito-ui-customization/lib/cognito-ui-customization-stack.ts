import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/**
 * Cognito refuses a client's UI customization once the pool-wide one exists, and nothing in this
 * template orders them.
 *
 * covers: AWS::Cognito::UserPoolUICustomizationAttachment
 */
export class CognitoUiCustomizationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const domain = pool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `cdkd-ui-custom-${this.account}` },
    });
    const color = process.env.CDKD_TEST_UPDATE === 'true' ? 'navy' : 'gray';
    const looks: [string, string, string][] = [
      ['LookAll', 'ALL', '.label-customizable { font-weight: 400; }'],
      ...['Web', 'Mobile'].map((name): [string, string, string] => [
        `Look${name}`,
        pool.addClient(name).userPoolClientId,
        `.banner-customizable { background-color: ${color}; }`,
      ]),
    ];
    for (const [lookId, clientId, css] of looks) {
      new cognito.CfnUserPoolUICustomizationAttachment(this, lookId, {
        userPoolId: pool.userPoolId,
        clientId,
        css,
      }).node.addDependency(domain);
    }
  }
}
