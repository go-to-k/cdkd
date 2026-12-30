import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as msk from 'aws-cdk-lib/aws-msk';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as transfer from 'aws-cdk-lib/aws-transfer';
import * as vpclattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * `CDKD_TEST_UPDATE=free` renames three resources whose delete loses nothing; `guarded` also renames
 * the topic, whose hand-made subscriptions a delete drops.
 */
export class StatelessReplacementsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_UPDATE ?? '';
    const suffix = phase === '' ? 'one' : 'two';

    const role = new iam.Role(this, 'Access', {
      assumedBy: new iam.ServicePrincipal('transfer.amazonaws.com'),
    });
    const server = new transfer.CfnServer(this, 'Server', { protocols: ['SFTP'] });
    new transfer.CfnUser(this, 'User', {
      serverId: server.attrServerId,
      userName: `partner-${suffix}`,
      role: role.roleArn,
      homeDirectory: '/cdkd-integ-stateless/partner',
    });
    new vpclattice.CfnService(this, 'Service', { name: `cdkd-integ-stateless-${suffix}` });
    new msk.CfnConfiguration(this, 'Broker', {
      name: `cdkd-integ-stateless-${suffix}`,
      serverProperties: 'auto.create.topics.enable=false',
    });
    new sns.CfnTopic(this, 'Topic', {
      topicName: `cdkd-integ-stateless-${phase === 'guarded' ? 'two' : 'one'}`,
    });
  }
}
