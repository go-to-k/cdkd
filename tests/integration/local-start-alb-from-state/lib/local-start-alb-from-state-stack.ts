import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as elbv2Targets from 'aws-cdk-lib/aws-elasticloadbalancingv2-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

/**
 * desiredCount: 0 gets resolved Ref / GetAtt values into cdkd state without running containers in
 * AWS.
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::InternetGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 * covers: AWS::EC2::RouteTable
 * covers: AWS::EC2::Route
 * covers: AWS::EC2::SubnetRouteTableAssociation
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::ElasticLoadBalancingV2::Listener
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 * covers: AWS::ElasticLoadBalancingV2::ListenerRule
 * covers: AWS::ECS::Cluster
 * covers: AWS::ECS::TaskDefinition
 * covers: AWS::ECS::Service
 * covers: AWS::IAM::Role
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::Permission
 */
export class LocalStartAlbFromStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
      ],
    });

    const logGroup = new logs.LogGroup(this, 'TaskLogGroup', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_DAY,
    });

    const albSg = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc,
      allowAllOutbound: true,
      description: 'Allows :80 inbound to the ALB.',
    });
    albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP from anywhere');

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      loadBalancerName: 'cdkd-local-alb-from-state',
    });

    const webTg = new elbv2.ApplicationTargetGroup(this, 'WebTargetGroup', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targetGroupName: 'cdkd-local-alb-web-tg',
      healthCheck: { path: '/' },
    });
    const ordersTg = new elbv2.ApplicationTargetGroup(this, 'OrdersTargetGroup', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targetGroupName: 'cdkd-local-alb-orders-tg',
      healthCheck: { path: '/orders/' },
    });

    const listener = alb.addListener('Listener', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: elbv2.ListenerAction.forward([webTg]),
    });

    new elbv2.ApplicationListenerRule(this, 'OrdersRule', {
      listener,
      priority: 1,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/orders/*'])],
      action: elbv2.ListenerAction.forward([ordersTg]),
    });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-local-alb-from-state',
    });

    const executionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });

    const webTaskDef = new ecs.FargateTaskDefinition(this, 'WebTaskDef', {
      family: 'cdkd-local-alb-web',
      cpu: 256,
      memoryLimitMiB: 512,
      executionRole,
    });
    const ordersTaskDef = new ecs.FargateTaskDefinition(this, 'OrdersTaskDef', {
      family: 'cdkd-local-alb-orders',
      cpu: 256,
      memoryLimitMiB: 512,
      executionRole,
    });

    webTaskDef.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:1.36'),
      essential: true,
      entryPoint: ['/bin/sh', '-c'],
      command: [
        'mkdir -p /tmp/www && ' +
          'printf "service=web alb=%s\\n" "${ALB_DNS_NAME}" > /tmp/www/index.html && ' +
          'busybox httpd -f -p 80 -h /tmp/www',
      ],
      environment: { ALB_DNS_NAME: alb.loadBalancerDnsName },
      portMappings: [{ containerPort: 80, name: 'http' }],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'web' }),
    });
    ordersTaskDef.addContainer('orders', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:1.36'),
      essential: true,
      entryPoint: ['/bin/sh', '-c'],
      command: [
        'mkdir -p /tmp/www/orders && ' +
          'printf "service=orders alb=%s\\n" "${ALB_DNS_NAME}" > /tmp/www/orders/index.html && ' +
          'busybox httpd -f -p 80 -h /tmp/www',
      ],
      environment: { ALB_DNS_NAME: alb.loadBalancerDnsName },
      portMappings: [{ containerPort: 80, name: 'http' }],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'orders' }),
    });

    const serviceSg = new ec2.SecurityGroup(this, 'ServiceSg', {
      vpc,
      allowAllOutbound: true,
      description: 'Allows ALB SG inbound on container port.',
    });
    serviceSg.addIngressRule(albSg, ec2.Port.tcp(80), 'ALB to container port 80');

    const webService = new ecs.FargateService(this, 'WebService', {
      cluster,
      taskDefinition: webTaskDef,
      desiredCount: 0,
      // No `serviceName`: the `--image-override` key `WebService` (construct id) matches only a
      // service that sets none.
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [serviceSg],
    });
    const ordersService = new ecs.FargateService(this, 'OrdersService', {
      cluster,
      taskDefinition: ordersTaskDef,
      desiredCount: 0,
      serviceName: 'cdkd-local-alb-orders-svc',
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [serviceSg],
    });

    const fn = new lambda.Function(this, 'FnTarget', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, statusDescription: "200 OK", ' +
          'isBase64Encoded: false, headers: { "content-type": "text/plain" }, ' +
          'body: "service=fn alb=" + (process.env.ALB_DNS_NAME || "") + "\\n" });'
      ),
      environment: { ALB_DNS_NAME: alb.loadBalancerDnsName },
    });
    const fnTg = new elbv2.ApplicationTargetGroup(this, 'FnTargetGroup', {
      targetType: elbv2.TargetType.LAMBDA,
      targets: [new elbv2Targets.LambdaTarget(fn)],
    });
    new elbv2.ApplicationListenerRule(this, 'FnRule', {
      listener,
      priority: 2,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/fn/*'])],
      action: elbv2.ListenerAction.forward([fnTg]),
    });

    webService.attachToApplicationTargetGroup(webTg);
    ordersService.attachToApplicationTargetGroup(ordersTg);

    new cdk.CfnOutput(this, 'AlbDnsName', {
      value: alb.loadBalancerDnsName,
      description: 'Deployed ALB DNS name (substituted into the ALB_DNS_NAME env var).',
    });
    new cdk.CfnOutput(this, 'WebServiceName', {
      value: webService.serviceName,
      description: 'Deployed Web ECS Service name.',
    });
    new cdk.CfnOutput(this, 'OrdersServiceName', {
      value: ordersService.serviceName,
      description: 'Deployed Orders ECS Service name.',
    });
  }
}
