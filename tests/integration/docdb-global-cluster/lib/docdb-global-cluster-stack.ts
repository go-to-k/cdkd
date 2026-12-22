import * as cdk from 'aws-cdk-lib';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

export class DocdbGlobalClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isChange = process.env.CDKD_TEST_CHANGE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isReadd = process.env.CDKD_TEST_READD === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    // Fixed name, so verify.sh's sweep can find it after a partial destroy.
    const subnetGroup = new docdb.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupName: 'cdkd-integ-docdb-global-5628',
      dbSubnetGroupDescription: 'cdkd integ docdb global cluster subnet group',
      subnetIds: vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds,
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const globalCluster = (logicalId: string, name: string): docdb.CfnGlobalCluster => {
      const global = new docdb.CfnGlobalCluster(this, logicalId, {
        globalClusterIdentifier: name,
        engine: 'docdb',
        engineVersion: '5.0.0',
        deletionProtection: false,
      });
      global.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      return global;
    };
    const global1 = globalCluster('Global', 'cdkd-integ-docdb-global-5628');
    const global2 = globalCluster('Global2', 'cdkd-integ-docdb-global2-5628');
    const global3 = globalCluster('Global3', 'cdkd-integ-docdb-global3-8510');

    // DocDB reserves `admin`; the password must be 8-100 chars with no `/`, `"` or `@`.
    const cluster = (
      logicalId: string,
      name: string,
      globalClusterIdentifier: string | undefined
    ): docdb.CfnDBCluster => {
      const c = new docdb.CfnDBCluster(this, logicalId, {
        dbClusterIdentifier: name,
        engineVersion: '5.0.0',
        masterUsername: 'cdkdadmin',
        masterUserPassword: 'TempPass1234!',
        dbSubnetGroupName: subnetGroup.ref,
        globalClusterIdentifier,
        backupRetentionPeriod: isUpdate ? 2 : 1,
        deletionProtection: false,
      });
      c.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      return c;
    };
    const clusterA = cluster(
      'Cluster',
      'cdkd-integ-docdb-global-member-5628',
      isChange ? global2.ref : global1.ref
    );
    const clusterB = cluster(
      'ClusterB',
      'cdkd-integ-docdb-global-member-b-5628',
      isRemoval && !isReadd ? undefined : global2.ref
    );
    const clusterC = cluster('ClusterC', 'cdkd-integ-docdb-global-member-c-8510', global3.ref);
    // Explicit: modes that drop or swap the Ref must still delete each cluster before every global
    // cluster.
    for (const c of [clusterA, clusterB, clusterC]) {
      c.addDependency(global1);
      c.addDependency(global2);
      c.addDependency(global3);
    }
  }
}
