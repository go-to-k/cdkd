import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as bedrockagentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as agentcore from '@aws-cdk/aws-bedrock-agentcore-alpha';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The NAT gateway is required: AgentCore validates the discovery URL from inside the VPC, so an
 * isolated VPC fails the create.
 * covers: AWS::BedrockAgentCore::Runtime, AWS::BedrockAgentCore::Gateway
 */
export class BedrockAgentcoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const codeArtifact = agentcore.AgentRuntimeArtifact.fromCodeAsset({
      path: path.join(__dirname, '..', 'agent-code'),
      runtime: agentcore.AgentCoreRuntime.PYTHON_3_12,
      entrypoint: ['main.py'],
    });

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const authPool = new cognito.UserPool(this, 'AuthPool', {
      userPoolName: 'cdkd-integ-bedrock-agentcore-pool',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const codeRuntime = new agentcore.Runtime(this, 'CodeRuntime', {
      runtimeName: 'cdkd_test_code_runtime',
      agentRuntimeArtifact: codeArtifact,
      ...(isRemoval
        ? {}
        : {
            description: 'cdkd integ code runtime',
            authorizerConfiguration: agentcore.RuntimeAuthorizerConfiguration.usingJWT(
              `https://cognito-idp.${this.region}.amazonaws.com/${authPool.userPoolId}/.well-known/openid-configuration`,
              ['cdkd-integ-client']
            ),
            protocolConfiguration: agentcore.ProtocolType.MCP,
            lifecycleConfiguration: {
              idleRuntimeSessionTimeout: cdk.Duration.seconds(600),
              maxLifetime: cdk.Duration.seconds(3600),
            },
            environmentVariables: { CDKD_INTEG: 'bedrock-agentcore' },
          }),
    });
    // AgentCore / VPC Lattice serve only some AZ IDs, and AZ names map to IDs per account:
    // verify.sh pins them via CDKD_AUTH_AZS.
    const authAzs = process.env.CDKD_AUTH_AZS?.split(',').filter((az) => az !== '');
    const authVpc = new ec2.Vpc(this, 'AuthVpc', {
      ...(authAzs && authAzs.length > 0 ? { availabilityZones: authAzs } : { maxAzs: 2 }),
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });
    // Destroy must delete the runtime (and its managed endpoint) before the subnets and VPC.
    codeRuntime.node.addDependency(authVpc);
    if (!isRemoval) {
      (codeRuntime.node.defaultChild as cdk.CfnResource).addPropertyOverride(
        'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint',
        {
          ManagedVpcResource: {
            VpcIdentifier: authVpc.vpcId,
            SubnetIds: authVpc.privateSubnets.map((s) => s.subnetId),
            EndpointIpAddressType: 'IPV4',
            Tags: { Env: 'cdkd-integ', 'Cost-Center': '5433', lowerKey: 'v' },
          },
        }
      );
    }
    if (!isRemoval) {
      const cfn = codeRuntime.node.defaultChild as cdk.CfnResource;
      cfn.addPropertyOverride('Tags', { Env: 'cdkd-integ', lowerKey: 'v2762' });
      // Use the L1 setter: CDK prunes a `{}` override, which would drop RequestHeaderConfiguration
      // entirely.
      if (process.env.CDKD_TEST_EMPTY_REQUEST_HEADERS === 'true') {
        (codeRuntime.node.defaultChild as bedrockagentcore.CfnRuntime).requestHeaderConfiguration =
          {};
      } else {
        cfn.addPropertyOverride('RequestHeaderConfiguration', {
          RequestHeaderAllowlist: ['X-Amzn-Bedrock-AgentCore-Runtime-Custom-Cdkd'],
        });
      }
      cfn.addPropertyOverride('FilesystemConfigurations', [
        { SessionStorage: { MountPath: '/mnt/cdkd' } },
      ]);
    }
    if (isRemoval) {
      const cfnCodeRuntime = codeRuntime.node.defaultChild as cdk.CfnResource;
      cfnCodeRuntime.addPropertyDeletionOverride('ProtocolConfiguration');
      cfnCodeRuntime.addPropertyDeletionOverride('LifecycleConfiguration');
    }

    // Must have no top-level Tags: the test checks that the nested ManagedVpcResource.Tags do not
    // end up on the runtime.
    const copyTagsRuntime = new agentcore.Runtime(this, 'CopyTagsRuntime', {
      runtimeName: 'cdkd_test_copy_tags_runtime',
      agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromCodeAsset({
        path: path.join(__dirname, '..', 'agent-code'),
        runtime: agentcore.AgentCoreRuntime.PYTHON_3_12,
        entrypoint: ['main.py'],
      }),
      authorizerConfiguration: agentcore.RuntimeAuthorizerConfiguration.usingJWT(
        `https://cognito-idp.${this.region}.amazonaws.com/${authPool.userPoolId}/.well-known/openid-configuration`,
        ['cdkd-integ-client']
      ),
    });
    copyTagsRuntime.node.addDependency(authVpc);
    (copyTagsRuntime.node.defaultChild as cdk.CfnResource).addPropertyOverride(
      'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides',
      [
        {
          Domain: `cognito-idp.${this.region}.amazonaws.com`,
          PrivateEndpoint: {
            ManagedVpcResource: {
              VpcIdentifier: authVpc.vpcId,
              SubnetIds: authVpc.privateSubnets.map((s) => s.subnetId),
              EndpointIpAddressType: 'IPV4',
              Tags: { 'cdkd-7967': 'copied' },
            },
          },
        },
      ]
    );

    // Must have no top-level Tags: the test checks that the nested ManagedVpcResource.Tags do not
    // end up on the gateway.
    const copyTagsGatewayRole = new iam.Role(this, 'CopyTagsGatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
    });
    const copyTagsGateway = new bedrockagentcore.CfnGateway(this, 'CopyTagsGateway', {
      name: 'cdkd-test-copy-tags-gateway',
      authorizerType: 'CUSTOM_JWT',
      protocolType: 'MCP',
      roleArn: copyTagsGatewayRole.roleArn,
    });
    copyTagsGateway.node.addDependency(authVpc);
    copyTagsGateway.addPropertyOverride('AuthorizerConfiguration', {
      CustomJWTAuthorizer: {
        DiscoveryUrl: `https://cognito-idp.${this.region}.amazonaws.com/${authPool.userPoolId}/.well-known/openid-configuration`,
        AllowedClients: ['cdkd-integ-client'],
        PrivateEndpoint: {
          ManagedVpcResource: {
            VpcIdentifier: authVpc.vpcId,
            SubnetIds: authVpc.privateSubnets.map((s) => s.subnetId),
            EndpointIpAddressType: 'IPV4',
            Tags: { 'cdkd-7969': 'copied' },
          },
        },
      },
    });

    const dockerArtifact = agentcore.AgentRuntimeArtifact.fromAsset(
      path.join(__dirname, '..', 'docker')
    );

    const dockerRuntime = new agentcore.Runtime(this, 'DockerRuntime', {
      runtimeName: 'cdkd_test_docker_runtime',
      agentRuntimeArtifact: dockerArtifact,
    });

    new cdk.CfnOutput(this, 'CodeRuntimeArn', {
      value: codeRuntime.agentRuntimeArn,
      description: 'AgentCore Code Runtime ARN',
    });

    new cdk.CfnOutput(this, 'DockerRuntimeArn', {
      value: dockerRuntime.agentRuntimeArn,
      description: 'AgentCore Docker Runtime ARN',
    });
  }
}
