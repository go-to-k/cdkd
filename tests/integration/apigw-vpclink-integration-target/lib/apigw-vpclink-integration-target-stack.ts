import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';

/**
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGatewayV2::VpcLink
 */
export class ApigwVpclinkIntegrationTargetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const rename = process.env.CDKD_TEST_RENAME_VPC_LINK === 'true';
    const testRun = process.env.CDKD_TEST_RUN;
    if (testRun) {
      cdk.Tags.of(this).add('Purpose', 'cdkd-apigw-vpclink-integ');
      cdk.Tags.of(this).add('TestRun', testRun);
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });

    const sg = new ec2.SecurityGroup(this, 'Sg', { vpc, description: 'cdkd #5391 VPC link to ALB' });
    sg.addIngressRule(sg, ec2.Port.tcp(80), 'VPC link to the load balancers');

    // Fixed names let verify.sh recover both load balancers from an interrupted run.
    const albFor = (name: string, lbName: string, body: string): elbv2.ApplicationLoadBalancer => {
      const alb = new elbv2.ApplicationLoadBalancer(this, name, {
        loadBalancerName: lbName,
        vpc,
        internetFacing: false,
        securityGroup: sg,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      });
      alb.addListener(`${name}Listener`, {
        port: 80,
        open: false,
        defaultAction: elbv2.ListenerAction.fixedResponse(200, {
          contentType: 'text/plain',
          messageBody: body,
        }),
      });
      return alb;
    };
    const albA = albFor('AlbA', 'cdkd-5391-alb-a', 'from-alb-a');
    const albB = albFor('AlbB', 'cdkd-5391-alb-b', 'from-alb-b');

    const vpcLink = new apigatewayv2.CfnVpcLink(this, 'VpcLink', {
      name: rename ? 'cdkd-5391-vpclink-renamed' : 'cdkd-5391-vpclink',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
      securityGroupIds: [sg.securityGroupId],
    });

    const api = new apigateway.CfnRestApi(this, 'Api', {
      name: 'cdkd-5391-vpclink-api',
      endpointConfiguration: { types: ['REGIONAL'] },
    });

    const method = new apigateway.CfnMethod(this, 'Method', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'NONE',
      integration: {
        type: 'HTTP_PROXY',
        integrationHttpMethod: 'GET',
        connectionType: 'VPC_LINK',
        connectionId: vpcLink.ref,
        uri: 'http://cdkd-5391.example.com/',
      },
    });
    // An override avoids depending on an aws-cdk-lib version whose L1 has `integrationTarget`.
    method.addPropertyOverride(
      'Integration.IntegrationTarget',
      (update ? albB : albA).loadBalancerArn
    );
    for (const alb of [albA, albB]) {
      for (const listener of alb.listeners) method.node.addDependency(listener);
    }

    const deployment = new apigateway.CfnDeployment(this, update ? 'DeploymentB' : 'DeploymentA', {
      restApiId: api.ref,
    });
    deployment.addDependency(method);

    new apigateway.CfnStage(this, 'Stage', {
      restApiId: api.ref,
      deploymentId: deployment.ref,
      stageName: 'prod',
    });

    new cdk.CfnOutput(this, 'ApiId', { value: api.ref });
    new cdk.CfnOutput(this, 'RootResourceId', { value: api.attrRootResourceId });
    new cdk.CfnOutput(this, 'AlbAArn', { value: albA.loadBalancerArn });
    new cdk.CfnOutput(this, 'AlbBArn', { value: albB.loadBalancerArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'VpcLinkId', { value: vpcLink.attrVpcLinkId });
  }
}
