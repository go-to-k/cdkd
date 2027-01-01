import * as cdk from 'aws-cdk-lib';
import * as amazonmq from 'aws-cdk-lib/aws-amazonmq';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * Phase 1 creates the broker. Phase 2 changes its configuration, logs and maintenance window, and
 * leaves the user alone. Phase 3 renames the user, which AWS refuses for RabbitMQ. Phase 4
 * changes the configuration and the logs, and then a parameter fails.
 */
export class AmazonmqRabbitmqUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.RMQ_PHASE ?? '1');
    const name = `cdkd-rmq-${process.env.RMQ_SUFFIX ?? 'example'}`;
    const updated = phase !== 1;

    const admin = new secretsmanager.Secret(this, 'Admin', {
      secretName: name,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'admin' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: 20,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const configuration = new amazonmq.CfnConfiguration(this, 'Configuration', {
      name,
      engineType: 'RABBITMQ',
      engineVersion: '3.13',
      data: cdk.Fn.base64(`consumer_timeout = ${updated ? 2400000 : 1800000}\n`),
    });

    const broker = new amazonmq.CfnBroker(this, 'Broker', {
      brokerName: name,
      engineType: 'RABBITMQ',
      engineVersion: '3.13',
      hostInstanceType: 'mq.m7g.medium',
      deploymentMode: 'SINGLE_INSTANCE',
      publiclyAccessible: true,
      autoMinorVersionUpgrade: true,
      configuration: {
        id: configuration.attrId,
        revision: cdk.Token.asNumber(configuration.getAtt('Revision')),
      },
      logs: { general: updated },
      maintenanceWindowStartTime: {
        // AWS takes at most 4 changes of the window until it has passed.
        dayOfWeek: updated && phase !== 4 ? 'TUESDAY' : 'MONDAY',
        timeOfDay: '03:00',
        timeZone: 'UTC',
      },
      users: [
        {
          username: phase === 3 ? 'other' : 'admin',
          password: admin.secretValueFromJson('password').unsafeUnwrap(),
        },
      ],
    });

    if (phase === 4) {
      // Fails after the broker's update, so the deploy rolls that update back.
      const boom = new ssm.CfnParameter(this, 'Boom', {
        type: 'String',
        value: 'x',
        allowedPattern: '^y$',
      });
      boom.addDependency(broker);
    }
  }
}
