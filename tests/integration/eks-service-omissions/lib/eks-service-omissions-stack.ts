import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * covers: AWS::EKS::Cluster
 * covers: AWS::EKS::Nodegroup
 * covers: AWS::EKS::Addon
 *
 * Exercise write-only options on a private control plane with no worker
 * instances. The separate protection fixture needs a protected cluster
 * with no dependents at the time of its first, deliberately failed destroy.
 */
export class EksServiceOmissionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const omit = process.env.CDKD_TEST_UPDATE === 'true';
    const ca = process.env.CDKD_TEST_ACTIVE_CA;
    const oldVersion = process.env.CDKD_TEST_NODE_VERSION;
    const newVersion = process.env.CDKD_TEST_NEW_NODE_VERSION;
    // EKS refuses a version change beside any other node group change.
    const refused = process.env.CDKD_TEST_REFUSED_NODE_VERSION;
    const vpc = new cdk.CfnResource(this, 'Network', {
      type: 'AWS::EC2::VPC',
      properties: { CidrBlock: '10.0.0.0/16', EnableDnsSupport: true, EnableDnsHostnames: true },
    });
    const subnets = [0, 1].map((i) => new cdk.CfnResource(this, 'Subnet' + i, {
      type: 'AWS::EC2::Subnet',
      properties: {
        VpcId: vpc.ref,
        CidrBlock: '10.0.' + i + '.0/24',
        AvailabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
      },
    }).ref);
    const clusterRole = new iam.Role(this, 'ClusterRole', {
      assumedBy: new iam.ServicePrincipal('eks.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEKSClusterPolicy')],
    });
    const cluster = new cdk.CfnResource(this, 'Cluster', {
      type: 'AWS::EKS::Cluster',
      properties: {
        Name: id,
        RoleArn: clusterRole.roleArn,
        BootstrapSelfManagedAddons: false,
        ResourcesVpcConfig: {
          SubnetIds: subnets, EndpointPrivateAccess: true, EndpointPublicAccess: newVersion !== undefined,
        },
        AccessConfig: { AuthenticationMode: 'API' },
        ...(!omit && { Force: true, RollbackConfig: { TimeoutMinutes: 180 } }),
        ...(!omit && ca && { ActiveCertificateAuthorityId: ca }),
      },
    });
    const nodeRole = new iam.Role(this, 'NodeRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: ['AmazonEKSWorkerNodePolicy', 'AmazonEC2ContainerRegistryPullOnly']
        .map((policy) => iam.ManagedPolicy.fromAwsManagedPolicyName(policy)),
    });
    new cdk.CfnResource(this, 'Nodes', {
      type: 'AWS::EKS::Nodegroup',
      properties: {
        ClusterName: cluster.ref,
        NodegroupName: 'ProbeNodes',
        NodeRole: nodeRole.roleArn,
        Subnets: subnets,
        ScalingConfig: { DesiredSize: 0, MinSize: 0, MaxSize: 1 },
        ...(!omit && { ForceUpdateEnabled: true }),
      },
    });
    // Behind the cluster by one minor version until the version phase: one node group then declares
    // the upgrade, the other drops its Version.
    for (const [logicalId, name, version] of [
      ['UpgradedNodes', 'UpgradedNodes', newVersion ?? refused ?? oldVersion],
      ['UnpinnedNodes', 'UnpinnedNodes', newVersion ? undefined : oldVersion],
    ] as const) {
      new cdk.CfnResource(this, logicalId, {
        type: 'AWS::EKS::Nodegroup',
        properties: {
          ClusterName: cluster.ref,
          NodegroupName: name,
          NodeRole: nodeRole.roleArn,
          Subnets: subnets,
          ScalingConfig: { DesiredSize: 0, MinSize: 0, MaxSize: 1 },
          ...(version && { Version: version }),
          ...(refused && name === 'UpgradedNodes' && {
            Taints: [{ Key: 'probe', Value: 'x', Effect: 'NO_SCHEDULE' }],
            Labels: { probe: 'x' },
          }),
        },
      });
    }
    new cdk.CfnResource(this, 'Addon', {
      type: 'AWS::EKS::Addon',
      properties: {
        ClusterName: cluster.ref,
        AddonName: 'vpc-cni',
        ...(!omit && { ResolveConflicts: 'OVERWRITE' }),
      },
    });
  }
}
