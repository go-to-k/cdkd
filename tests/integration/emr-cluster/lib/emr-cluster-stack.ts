import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as emr from 'aws-cdk-lib/aws-emr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** go-to-k/cdkd#5824: `SessionCluster`'s configured log group; `verify.sh` reads and sweeps it by this name. */
const SESSION_LOG_GROUP_NAME = '/cdkd-integ/emr-cluster/session';

/**
 * Minimal single-node EMR-on-EC2 fixture for the AWS::EMR::Cluster SDK
 * provider (issue #1043). The type was ProvisioningType: NON_PROVISIONABLE
 * when the provider landed (AWS has since given it Cloud Control handlers) —
 * this fixture is the end-to-end proof of the SDK provider. Built on the L1 `emr.CfnCluster` (aws-cdk-lib ships no
 * L2 for EMR clusters).
 *
 * covers: AWS::EMR::Cluster
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::InstanceProfile
 *
 * Smallest / cheapest legal shape: a single master node (1x m5.xlarge, no
 * core/task), `emr-7.9.0`, in a public subnet (no NAT). An
 * `AutoTerminationPolicy` idle-timeout of 1 hour (baseline) bounds the
 * worst-case cost if a destroy is ever skipped — long enough not to race the
 * normal deploy/verify/destroy window, short enough to cap an orphan.
 *
 * UPDATE phase (CDKD_TEST_UPDATE=true) exercises the LIMITED mutable surface:
 *   - StepConcurrencyLevel 1 -> 5 (ModifyCluster)
 *   - AutoTerminationPolicy IdleTimeout 3600 -> 7200 (PutAutoTerminationPolicy)
 *   - Tag value change + tag REMOVAL (AddTags / RemoveTags)
 * All near-instant API calls against the SAME running cluster — the ClusterId
 * must stay unchanged (no replacement).
 *
 * REMOVAL phase (CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true, issue #1160):
 *   - StepConcurrencyLevel is DROPPED from the template (live value 5, set by
 *     the UPDATE phase; AWS's default is 1). ModifyCluster keeps a field it is
 *     not sent and cdkd sends no reset, as CloudFormation leaves it (CFn A/B
 *     on #1160), so the value must stay 5 and the deploy must name the
 *     removal in a warning instead of dropping it silently.
 *   - A `removal` tag is ADDED in the same deploy, a companion change proving
 *     the update ran with the removal beside it.
 *
 * INSTANCES-REPLACE phase (CDKD_TEST_INSTANCES_REPLACE=true, issue #5418):
 *   - `Instances.AdditionalMasterSecurityGroups` gains a fixture-owned SG.
 *     CloudFormation replaces the cluster for that change, so cdkd must too:
 *     a new ClusterId, the old cluster terminated.
 *   - The replacement also carries a core instance group (1x m5.xlarge), so
 *     the IN-PLACE phase below has a group to resize.
 *
 * INSTANCES-IN-PLACE phase (CDKD_TEST_INSTANCES_REPLACE=true
 * CDKD_TEST_INSTANCES_IN_PLACE=true, issue #5422): the core group's
 * `InstanceCount` 1 -> 2 and `UnhealthyNodeReplacement: false` added. Both are
 * changes CloudFormation applies in place, so the ClusterId must not change.
 *
 * INSTANCES-REMOVAL phase (the two above plus
 * CDKD_TEST_INSTANCES_REMOVAL=true, go-to-k/cdkd#8006): the template drops
 * `UnhealthyNodeReplacement` again while the core group stays at 2. cdkd
 * resets it to EMR's default, true (CloudFormation fails this removal).
 *
 * NOTE: `VisibleToAllUsers` is intentionally NOT toggled/asserted here — AWS
 * deprecated it, so `SetVisibleToAllUsers(false)` is a no-op and the value
 * stays `true` (the provider still issues the call; its unit tests cover the
 * mapping). An integ assertion on its effect would be permanently red.
 */
export class EmrClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    // go-to-k/cdkd#7946: Phase 2c declares a ManagedScalingPolicy that is not
    // an object, which the update must refuse before any call (CloudFormation
    // refuses it at template validation; cdkd used to send a Remove, exit 0).
    const isMalformedScalingPolicy = process.env.CDKD_TEST_MALFORMED_SCALING_POLICY === 'true';
    // go-to-k/cdkd#5418: Phase 3c of `verify.sh` adds an
    // `Instances.AdditionalMasterSecurityGroups` entry, which CloudFormation
    // answers by REPLACING the cluster.
    const isInstancesReplace = process.env.CDKD_TEST_INSTANCES_REPLACE === 'true';
    // go-to-k/cdkd#5422: Phase 3d resizes the replacement's core group and
    // sets UnhealthyNodeReplacement, both applied in place.
    const isInstancesInPlace =
      isInstancesReplace && process.env.CDKD_TEST_INSTANCES_IN_PLACE === 'true';
    // go-to-k/cdkd#8006: Phase 3e removes UnhealthyNodeReplacement, which
    // must reset to EMR's default, true.
    const isInstancesRemoval =
      isInstancesInPlace && process.env.CDKD_TEST_INSTANCES_REMOVAL === 'true';

    // VPC with 1 AZ, public subnet only, no NAT (cheapest legal shape).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    // EMR service role — assumed by the EMR service to manage the cluster.
    const serviceRole = new iam.Role(this, 'EmrServiceRole', {
      assumedBy: new iam.ServicePrincipal('elasticmapreduce.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonElasticMapReduceRole'),
      ],
    });

    // EMR EC2 (JobFlow) role — assumed by the cluster's EC2 instances, wrapped
    // in an instance profile that the cluster references as its JobFlowRole.
    const ec2Role = new iam.Role(this, 'EmrEc2Role', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonElasticMapReduceforEC2Role'
        ),
      ],
    });
    const instanceProfile = new iam.CfnInstanceProfile(this, 'EmrEc2InstanceProfile', {
      roles: [ec2Role.roleName],
    });

    // Explicit EMR-managed security group. Providing one stops EMR from
    // auto-creating its own `ElasticMapReduce-master` / `-slave` groups — those
    // are NOT part of the CDK template, so cdkd's destroy can't delete them and
    // they'd block the VPC teardown (leaving a partial-destroy error). We use
    // ONE shared group for BOTH master and slave: EMR then adds only SELF-
    // referencing rules to it (ingress from itself), which do NOT block
    // `DeleteSecurityGroup` — so cdkd deletes it cleanly as a template resource
    // and the VPC delete succeeds with zero errors. (Two distinct managed
    // groups would cross-reference each other and mutually block deletion,
    // since cdkd's SG delete does not revoke rules first.)
    const emrSg = new ec2.SecurityGroup(this, 'EmrSg', {
      vpc,
      description: 'cdkd integ EMR managed SG (shared master/slave)',
      allowAllOutbound: true,
    });

    // go-to-k/cdkd#5418: a fixture-owned additional master SG, present only in
    // the Phase 3c template. EMR attaches it to the master node without adding
    // rules to it, so it deletes cleanly after the clusters terminate.
    const extraMasterSg = isInstancesReplace
      ? new ec2.SecurityGroup(this, 'ExtraMasterSg', {
          vpc,
          description: 'cdkd integ EMR additional master SG (issue 5418)',
          allowAllOutbound: true,
        })
      : undefined;

    const cluster = new emr.CfnCluster(this, 'Cluster', {
      name: 'cdkd-integ-emr',
      releaseLabel: 'emr-7.9.0',
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      // Absent from the REMOVAL phase's template (issue #1160).
      ...(isRemoval ? {} : { stepConcurrencyLevel: isUpdate ? 5 : 1 }),
      // Cap orphan cost if a destroy is ever skipped. 1h/2h are well beyond
      // the normal deploy+verify+destroy window, so it never races the test.
      // The UPDATE phase bumps it to exercise PutAutoTerminationPolicy.
      autoTerminationPolicy: { idleTimeout: isUpdate ? 7200 : 3600 },
      // Issue #1383: CFn spells the property bag `ConfigurationProperties`
      // while the SDK member is `Properties`, so the AWS SDK v3 serializer
      // silently dropped EVERY application configuration and the cluster came
      // up unconfigured while cdkd reported success. Two levels are used on
      // purpose: the rename must apply at every `Configurations` depth.
      // `core-site` / `hadoop-env`+`export` are the canonical benign
      // classifications — an unknown key is just an extra Hadoop config entry,
      // so the cluster still bootstraps.
      configurations: [
        {
          classification: 'core-site',
          configurationProperties: { 'cdkd.integ.marker': 'top-level' },
        },
        {
          classification: 'hadoop-env',
          configurations: [
            {
              classification: 'export',
              configurationProperties: { CDKD_INTEG_NESTED: 'yes' },
            },
          ],
        },
      ],
      // Issue #1383, second key: CFn `HadoopJarStep.StepProperties` -> SDK
      // `Properties`. `command-runner.jar` with a trivial echo keeps the step
      // fast and CONTINUE-on-failure keeps a step error from killing the
      // cluster. Steps are create-only, so this block is identical in the
      // UPDATE phase.
      steps: [
        {
          name: 'cdkd-integ-step',
          actionOnFailure: 'CONTINUE',
          hadoopJarStep: {
            jar: 'command-runner.jar',
            args: ['echo', 'cdkd-integ'],
            stepProperties: [{ key: 'cdkd.integ.step', value: 'yes' }],
          },
        },
      ],
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        // Provide the managed SG for both roles (see EmrSg comment above).
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        ...(extraMasterSg && {
          additionalMasterSecurityGroups: [extraMasterSg.securityGroupId],
        }),
        // Single-node cluster: master only, stays alive with no steps (the
        // Phase 3c replacement adds a core group, see below).
        keepJobFlowAliveWhenNoSteps: true,
        terminationProtected: false,
        ...(isInstancesInPlace && !isInstancesRemoval && { unhealthyNodeReplacement: false }),
        ...(isInstancesReplace && {
          coreInstanceGroup: {
            instanceCount: isInstancesInPlace ? 2 : 1,
            instanceType: 'm5.xlarge',
            market: 'ON_DEMAND',
            name: 'Core',
          },
        }),
        masterInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Master',
          // Issue #1383: the per-instance-group `Configurations` blob goes
          // through the SAME rename inside `Cluster.Instances` — a separate
          // conversion site from the top-level one above.
          configurations: [
            {
              classification: 'core-site',
              configurationProperties: { 'cdkd.integ.marker': 'master-group' },
            },
          ],
        },
      },
      tags: [
        // Constant tag used by verify.sh cleanup to find leftover clusters.
        { key: 'cdkd-integ', value: 'emr-cluster' },
        { key: 'env', value: isUpdate ? 'changed' : 'test' },
        // Removed in the UPDATE phase — exercises RemoveTags.
        ...(isUpdate ? [] : [{ key: 'dropme', value: 'yes' }]),
        // Added in the REMOVAL phase — the companion change beside the
        // StepConcurrencyLevel removal (AddTags).
        ...(isRemoval ? [{ key: 'removal', value: 'yes' }] : []),
      ],
    });
    if (isMalformedScalingPolicy) {
      cluster.addPropertyOverride('ManagedScalingPolicy', 'not-a-policy');
    }

    // IAM must exist before RunJobFlow references the roles / instance profile.
    cluster.node.addDependency(serviceRole, ec2Role, instanceProfile);

    // go-to-k/cdkd#4606: the fix-forward arm (Phase 3b of `verify.sh`). The
    // first deploy adds a cluster whose bootstrap action cannot be fetched, so
    // it terminates with errors after `RunJobFlow` made it, and runs as a role
    // denied `SetTerminationProtection`, so the create's own cleanup fails and
    // the journal holds the cluster as a proven orphan. The
    // `CLUSTER_FIX_FORWARD` redeploy keeps the logical id without the bootstrap
    // action, the CREATE succeeds, and that deploy must delete the earlier one.
    // Same name and fixture tag as `Cluster`, so every cluster sweep covers it.
    if (process.env.INJECT_CLUSTER_ORPHAN === 'true') {
      const fixForward = process.env.CLUSTER_FIX_FORWARD === 'true';
      const orphanCluster = new emr.CfnCluster(this, 'OrphanCluster', {
        name: 'cdkd-integ-emr',
        releaseLabel: 'emr-7.9.0',
        serviceRole: serviceRole.roleArn,
        jobFlowRole: instanceProfile.ref,
        autoTerminationPolicy: { idleTimeout: 3600 },
        ...(!fixForward && {
          bootstrapActions: [
            {
              name: 'cdkd-integ-missing-script',
              scriptBootstrapAction: {
                path: 's3://elasticmapreduce/bootstrap-actions/cdkd-integ-4606-missing.sh',
              },
            },
          ],
        }),
        instances: {
          ec2SubnetId: vpc.publicSubnets[0].subnetId,
          emrManagedMasterSecurityGroup: emrSg.securityGroupId,
          emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
          keepJobFlowAliveWhenNoSteps: true,
          terminationProtected: false,
          masterInstanceGroup: {
            instanceCount: 1,
            instanceType: 'm5.xlarge',
            market: 'ON_DEMAND',
            name: 'Master',
          },
        },
        tags: [{ key: 'cdkd-integ', value: 'emr-cluster' }],
      });
      orphanCluster.node.addDependency(serviceRole, ec2Role, instanceProfile);
    }

    // go-to-k/cdkd#5824: a second, unchanging cluster carrying the two
    // create-only properties `Cluster` cannot: `SessionEnabled` (Spark Connect)
    // needs an `emr-spark-8.0.0`+ release with Spark, and
    // `MonitoringConfiguration.CloudWatchLogConfiguration` needs `emr-7.11.0`+
    // with the AmazonCloudWatchAgent application — moving `Cluster` off
    // `emr-7.9.0` would change every other phase. Created beside `Cluster` in
    // Phase 1 (no extra wall clock) and identical in every phase, so no later
    // deploy touches it. Every value differs from AWS's default (sessions off;
    // log types STEP_LOGS + SPARK_DRIVER with STDOUT + STDERR; group
    // `/aws/emr/<id>`; empty stream prefix), so a value that did not reach
    // AWS reads back as the default and fails Phase 1. Same name and fixture
    // tag as `Cluster`, so every cluster sweep covers it.
    //
    // The log group is NOT a stack resource and the instance profile gets no
    // CloudWatch Logs grant: the fixture asserts the configuration
    // DescribeCluster reports, not log delivery, and the agent cannot create
    // the group without `logs:CreateLogGroup`. `verify.sh`'s cleanup still
    // deletes the name in case anything created it.
    const sessionCluster = new emr.CfnCluster(this, 'SessionCluster', {
      name: 'cdkd-integ-emr',
      releaseLabel: 'emr-spark-8.0.0',
      applications: [{ name: 'Spark' }, { name: 'AmazonCloudWatchAgent' }],
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      // It idles from Phase 1 to Phase 4, longer than `Cluster`'s 1 h cap, so
      // a shorter timeout would let it terminate itself before the destroy
      // that Phase 4 asserts terminated it. 4 h still caps an orphan.
      autoTerminationPolicy: { idleTimeout: 14400 },
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        keepJobFlowAliveWhenNoSteps: true,
        terminationProtected: false,
        masterInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Master',
        },
      },
      tags: [{ key: 'cdkd-integ', value: 'emr-cluster' }],
    });
    // aws-cdk-lib's `CfnCluster` (through 2.275.0) models neither property,
    // so both are written in the CloudFormation spelling.
    sessionCluster.addPropertyOverride('SessionEnabled', true);
    sessionCluster.addPropertyOverride('MonitoringConfiguration', {
      CloudWatchLogConfiguration: {
        Enabled: true,
        LogGroupName: SESSION_LOG_GROUP_NAME,
        LogStreamNamePrefix: 'cdkd-integ',
        LogTypes: { STEP_LOGS: ['STDERR'] },
      },
    });
    sessionCluster.node.addDependency(serviceRole, ec2Role, instanceProfile);
    new cdk.CfnOutput(this, 'SessionClusterId', { value: sessionCluster.ref });

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
    // Fn::GetAtt MasterPublicDNS — proves the provider's attribute wiring.
    new cdk.CfnOutput(this, 'MasterPublicDns', { value: cluster.attrMasterPublicDns });
  }
}
