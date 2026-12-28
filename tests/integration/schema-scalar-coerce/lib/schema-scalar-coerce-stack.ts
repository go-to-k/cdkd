import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** `addPropertyOverride` writes the mistyped values past the L1 typing on purpose. */
export class SchemaScalarCoerceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const arms = new Set((process.env['CDKD_TEST_SCALAR_ARMS'] ?? '').split(',').filter(Boolean));

    if (arms.has('sdk')) {
      const rule = new events.CfnRule(this, 'MistypedRule', {
        name: `${id}-rule`,
        scheduleExpression: 'rate(1 day)',
        state: 'DISABLED',
      });
      rule.addPropertyOverride('Description', 7896);
    }

    if (arms.has('cc')) {
      const group = new logs.LogGroup(this, 'FilteredGroup', {
        logGroupName: `/cdkd-integ/${id}`,
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const filter = new logs.CfnMetricFilter(this, 'MistypedFilter', {
        logGroupName: group.logGroupName,
        filterName: `${id}-filter`,
        filterPattern: 'ERROR',
        metricTransformations: [
          { metricName: 'Errors', metricNamespace: 'CdkdScalarCoerce7896', metricValue: '1' },
        ],
      });
      filter.addPropertyOverride('MetricTransformations.0.DefaultValue', '0');
    }

    if (arms.has('map')) {
      const level = new cdk.CfnParameter(this, 'Level', { type: 'Number', default: 5 });
      const ratio = new cdk.CfnParameter(this, 'Ratio', { type: 'Number', default: '1.50' });
      const pin = new cdk.CfnParameter(this, 'Pin', { type: 'Number', default: '0960417', noEcho: true });
      const fn = new lambda.Function(this, 'MapFunction', {
        functionName: `${id}-map`,
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline('exports.handler = async () => "ok";'),
        role: new iam.Role(this, 'MapRole', {
          roleName: `${id}-map`,
          assumedBy: new iam.CompositePrincipal(
            new iam.ServicePrincipal('lambda.amazonaws.com'),
            new iam.ServicePrincipal('glue.amazonaws.com'),
            new iam.ServicePrincipal('states.amazonaws.com')
          ),
        }),
        environment: {
          LEVEL: level.valueAsString,
          RATIO: ratio.valueAsString,
          PIN: pin.valueAsString,
        },
      });
      const cfn = fn.node.defaultChild as lambda.CfnFunction;
      cfn.addPropertyOverride('Environment.Variables.LITERAL', 7);
      cfn.addPropertyOverride('Environment.Variables.FLAG', true);
      // The registry schema types this map only as an object. The job never runs.
      const conn = new cdk.CfnParameter(this, 'Conn', { type: 'Number', default: '0120' });
      // cdkd writes the substitutions into the definition. The state machine never runs.
      const machine = new sfn.CfnStateMachine(this, 'MapMachine', {
        stateMachineName: `${id}-map`,
        roleArn: fn.role!.roleArn,
        definitionString: JSON.stringify({
          StartAt: 'P',
          States: { P: { Type: 'Pass', Result: '${a}|${b}|${n}|${f}', End: true } },
        }),
      });
      machine.addPropertyOverride('DefinitionSubstitutions', {
        a: { Ref: ratio.logicalId },
        b: { Ref: conn.logicalId },
        n: 7,
        f: true,
      });
      new glue.CfnJob(this, 'MapJob', {
        name: `${id}-map`,
        role: fn.role!.roleArn,
        glueVersion: '4.0',
        command: { name: 'glueetl', scriptLocation: 's3://cdkd-integ-never-run/job.py' },
        defaultArguments: { '--param': { Ref: level.logicalId }, '--num': 7, '--flag': true },
      });
    }

    if (arms.has('refuse')) {
      const queue = new sqs.CfnQueue(this, 'RefusedQueue', { queueName: `${id}-refused` });
      queue.addPropertyOverride('DelaySeconds', 'abc');
      queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
