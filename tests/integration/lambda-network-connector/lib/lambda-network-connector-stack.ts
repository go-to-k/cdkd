import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * A ServiceManaged connector needs EC2 Elastic IP actions on the operator role. AWS refuses
 * changing AssociatedComputeResourceTypes.
 * covers: AWS::Lambda::NetworkConnector
 */
export class LambdaNetworkConnectorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const required = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} must be set (verify.sh looks it up)`);
      return value;
    };

    const operatorRole = new iam.Role(this, 'OperatorRole', {
      roleName: `cdkd-integ-nc-operator-${this.region}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        eni: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['ec2:CreateNetworkInterface'],
              resources: [
                'arn:aws:ec2:*:*:network-interface/*',
                'arn:aws:ec2:*:*:subnet/*',
                'arn:aws:ec2:*:*:security-group/*',
              ],
            }),
            new iam.PolicyStatement({
              actions: ['ec2:CreateTags'],
              resources: ['arn:aws:ec2:*:*:network-interface/*'],
              conditions: {
                StringEquals: {
                  'ec2:ManagedResourceOperator': 'network-connectors.lambda.amazonaws.com',
                },
              },
            }),
            new iam.PolicyStatement({
              actions: [
                'ec2:AllocateAddress',
                'ec2:AssociateAddress',
                'ec2:DisassociateAddress',
                'ec2:ReleaseAddress',
                'ec2:DescribeAddresses',
                'ec2:CreateTags',
              ],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    // ROLE_ONLY=1 deploys just the role, so its permissions can propagate before the connector is
    // created.
    if (process.env['ROLE_ONLY'] === '1') return;

    const connector = new lambda.CfnNetworkConnector(this, 'Connector', {
      name: required('CONNECTOR_NAME'),
      operatorRole: operatorRole.roleArn,
      configuration: {
        vpcEgressConfiguration: {
          subnetIds: required('SUBNET_IDS').split(','),
          securityGroupIds: [required('SECURITY_GROUP_ID')],
          networkProtocol: 'IPv4',
          // The API accepts at most one type.
          associatedComputeResourceTypes: ['WebFunction'],
        },
      },
      tags: [{ key: process.env['TAG_KEY'] ?? 'cdkd-integ', value: process.env['TAG_VALUE'] ?? 'v1' }],
    });
    // The connector's ENIs are created with the operator role's permissions.
    connector.node.addDependency(operatorRole);
    const elasticIpType = process.env['ELASTIC_IP_TYPE'];
    if (elasticIpType) {
      connector.addPropertyOverride('Configuration.VpcEgressConfiguration.ElasticIpConfiguration', {
        Type: elasticIpType,
      });
    }

    new cdk.CfnOutput(this, 'ConnectorArn', { value: connector.attrArn });
    new cdk.CfnOutput(this, 'LatestVersionArn', { value: connector.attrLatestVersionArn });
  }
}
