import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * A BASIC `events.Connection` whose password is a Secrets Manager secret this
 * stack generates, for `cdkd drift --revert` (go-to-k/cdkd#7240).
 *
 * covers: AWS::Events::Connection
 *
 * The password sits at the write-only
 * `AuthParameters/BasicAuthParameters/Password`, and Cloud Control validates the
 * read model it patches, which holds none: a patch that does not re-send
 * `AuthParameters` is refused, a `Description`-only one included. A revert
 * whose DescribeType lookup was throttled out sent no password and was
 * refused. A deploy update read the same failure as "none" (go-to-k/cdkd#7253):
 * both now take the write-only names from cdkd's committed registry snapshot.
 * `-c description=<text>` changes the description, for the deploy update.
 */
export class DriftRevertEventsConnectionBasicStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const password = new secretsmanager.Secret(this, 'Password', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      generateSecretString: { excludePunctuation: true, passwordLength: 24 },
    });
    new events.Connection(this, 'BasicConn', {
      description: (this.node.tryGetContext('description') as string | undefined) ?? 'integ',
      authorization: events.Authorization.basic('integ-user', password.secretValue),
    });
  }
}
