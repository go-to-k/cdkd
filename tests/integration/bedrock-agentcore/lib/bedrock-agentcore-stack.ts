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
 * Bedrock AgentCore Runtime example stack
 *
 * Demonstrates:
 * - AgentCore Runtime with code asset (S3 source)
 * - AgentCore Runtime with Docker asset (ECR source)
 * - Runtime endpoints
 * - CfnOutputs for Runtime ARNs
 *
 * Note: AgentCore may not be available in all regions.
 *
 * `agentcore.Runtime` (alpha L2) synthesizes AWS::BedrockAgentCore::Runtime.
 *
 * Issue #1160 removal phase: Phase 1 gives the code runtime a Description,
 * a JWT AuthorizerConfiguration (against the fixture's Cognito user pool),
 * ProtocolConfiguration MCP, a LifecycleConfiguration and
 * EnvironmentVariables. With CDKD_TEST_REMOVAL=true all five are REMOVED
 * from the template (the L2's default ProtocolConfiguration / empty
 * LifecycleConfiguration are deleted too, so the keys are absent). A
 * CloudFormation A/B (us-east-1) cleared each one, the lifecycle back to the
 * service defaults 900 / 28800; cdkd's full-replace UpdateAgentRuntime does
 * the same.
 *
 * Issue #5433: Phase 1 also routes the JWT authorizer through a managed VPC
 * Lattice private endpoint whose `ManagedVpcResource.Tags` carry keys a
 * first-letter case flip would change (`Env`, `Cost-Center`) or the readback
 * flip would (`lowerKey`); verify.sh reads them back from AWS and through
 * `cdkd drift`. AgentCore Identity validates the discovery URL from INSIDE
 * the VPC (through the Lattice resource gateway), so the gateway's subnets
 * need egress to the public Cognito endpoint: one NAT gateway (an isolated
 * VPC fails the create with "Failed to validate discovery url"). The VPC
 * stays in both phases so the removal phase only drops the endpoint with the
 * authorizer.
 *
 * Issue #2762: Phase 1 also gives the code runtime a top-level Tags map (keys
 * a case flip would change), a RequestHeaderConfiguration allowlist and a
 * SessionStorage FilesystemConfigurations entry; the removal phase drops all
 * three (Tags through UntagResource, the other two by the full replace).
 * With CDKD_TEST_EMPTY_REQUEST_HEADERS=true the allowlist's struct is
 * `{}`, which cdkd must refuse as CloudFormation does (issue #7921).
 * PlatformVersion and CapacityProviderConfiguration stay unset: a V2 runtime
 * is no-wait-agentcore-runtime-v2's, the second needs a capacity provider.
 *
 * Issue #7967: CopyTagsRuntime declares no top-level Tags and a
 * PrivateEndpointOverrides ManagedVpcResource with Tags; its runtime must
 * end the create holding no user tag (see the construct below).
 *
 * Issue #7969: CopyTagsGateway is the Cloud Control-routed twin, a gateway
 * with no top-level Tags whose JWT authorizer's PrivateEndpoint
 * ManagedVpcResource carries Tags; it must also end the create holding no
 * user tag.
 *
 * covers: AWS::BedrockAgentCore::Runtime, AWS::BedrockAgentCore::Gateway
 */
export class BedrockAgentcoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Option 1: Code Asset (S3 source) - packages code and uploads to S3
    const codeArtifact = agentcore.AgentRuntimeArtifact.fromCodeAsset({
      path: path.join(__dirname, '..', 'agent-code'),
      runtime: agentcore.AgentCoreRuntime.PYTHON_3_12,
      entrypoint: ['main.py'],
    });

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    // The JWT authorizer's discovery URL must resolve, so it points at a
    // user pool of this stack. The pool outlives the authorizer's removal.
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
    // Issue #5433: user-keyed tag map under the authorizer's private endpoint.
    // verify.sh pins the AZs by AZ ID (CDKD_AUTH_AZS, comma-separated names):
    // AZ names map to different AZ IDs per account, and AgentCore / VPC
    // Lattice serve only some AZ IDs.
    const authAzs = process.env.CDKD_AUTH_AZS?.split(',').filter((az) => az !== '');
    const authVpc = new ec2.Vpc(this, 'AuthVpc', {
      ...(authAzs && authAzs.length > 0 ? { availabilityZones: authAzs } : { maxAzs: 2 }),
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });
    // Both phases: destroy deletes the runtime (and its managed endpoint)
    // before the subnets / VPC.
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
      // Issue #2762: the SDK provider sends these instead of routing the
      // runtime to Cloud Control.
      const cfn = codeRuntime.node.defaultChild as cdk.CfnResource;
      cfn.addPropertyOverride('Tags', { Env: 'cdkd-integ', lowerKey: 'v2762' });
      // Issue #7921: verify.sh's Phase 1b empties the allowlist's struct,
      // which AgentCore and CloudFormation refuse; cdkd must refuse it too.
      // The L1 setter, not an override: CDK prunes a `{}` override, which
      // would drop RequestHeaderConfiguration instead.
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
      // The L2 always renders these two; delete them so the keys are REMOVED.
      const cfnCodeRuntime = codeRuntime.node.defaultChild as cdk.CfnResource;
      cfnCodeRuntime.addPropertyDeletionOverride('ProtocolConfiguration');
      cfnCodeRuntime.addPropertyDeletionOverride('LifecycleConfiguration');
    }

    // Issue #7967: a runtime with NO top-level Tags whose authorizer routes its
    // IdP's domain through a PrivateEndpointOverrides managed VPC resource
    // carrying Tags. CreateAgentRuntime sent no top-level tags copies those
    // nested tags onto the runtime itself; CloudFormation's runtime holds
    // none (its request always carries aws:cloudformation:* tags), and
    // verify.sh asserts cdkd's holds none either. The override domain is the
    // Cognito host the discovery URL names (publicly resolvable), reached
    // through the auth VPC's NAT as CodeRuntime's private endpoint is. Same
    // in both phases, so the removal never touches it.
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

    // Issue #7969: the gateway twin of CopyTagsRuntime. AWS::BedrockAgentCore::Gateway
    // has no SDK provider, so Cloud Control creates it, and Cloud Control's
    // CreateGateway carries no tags when the template has no top-level Tags:
    // AWS copies the nested ManagedVpcResource.Tags onto the gateway, where
    // CloudFormation's (whose request carries aws:cloudformation:* tags) holds
    // none (measured us-east-1). verify.sh asserts cdkd's holds none either.
    // The discovery URL's Cognito host resolves publicly and is reached
    // through the auth VPC's NAT, as for the runtimes. Same in both phases.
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

    // Option 2: Docker Asset (ECR source) - builds and pushes Docker image
    const dockerArtifact = agentcore.AgentRuntimeArtifact.fromAsset(
      path.join(__dirname, '..', 'docker')
    );

    const dockerRuntime = new agentcore.Runtime(this, 'DockerRuntime', {
      runtimeName: 'cdkd_test_docker_runtime',
      agentRuntimeArtifact: dockerArtifact,
    });

    // Outputs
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
