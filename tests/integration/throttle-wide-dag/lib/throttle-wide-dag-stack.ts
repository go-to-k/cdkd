import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as route53 from 'aws-cdk-lib/aws-route53';

export class ThrottleWideDagStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const PARAM_COUNT = 80;
    const CHAIN_DEPTH = 10;
    const ROLE_COUNT = 10;
    const TOPIC_COUNT = 10;
    const ALARM_COUNT = 300;

    const chain: ssm.CfnParameter[] = [];
    for (let i = 0; i < CHAIN_DEPTH; i++) {
      const value =
        i === 0
          ? 'chain-root'
          :
            cdk.Fn.sub('child-of-${PrevName}', { PrevName: chain[i - 1].ref });
      const param = new ssm.CfnParameter(this, `ChainParam${i}`, {
        name: `/${this.stackName}/chain/${i}`,
        type: 'String',
        value,
      });
      chain.push(param);
    }

    const independentParamCount = PARAM_COUNT - CHAIN_DEPTH;
    for (let i = 0; i < independentParamCount; i++) {
      new ssm.CfnParameter(this, `WideParam${i}`, {
        name: `/${this.stackName}/wide/${i}`,
        type: 'String',
        value: `wide-value-${i}`,
      });
    }

    for (let i = 0; i < ROLE_COUNT; i++) {
      new iam.CfnRole(this, `WideRole${i}`, {
        roleName: `${this.stackName}-role-${i}`,
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'ssm.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
      });
    }

    for (let i = 0; i < TOPIC_COUNT; i++) {
      new sns.CfnTopic(this, `WideTopic${i}`, {
        topicName: `${this.stackName}-topic-${i}`,
      });
    }

    for (let i = 0; i < ALARM_COUNT; i++) {
      new cloudwatch.CfnAlarm(this, `WideAlarm${i}`, {
        alarmName: `${this.stackName}-alarm-${i}`,
        namespace: 'CdkdThrottleWideDag',
        metricName: 'Unpublished',
        statistic: 'Average',
        period: 300,
        evaluationPeriods: 1,
        threshold: 1,
        comparisonOperator: 'GreaterThanThreshold',
        treatMissingData: 'notBreaching',
      });
    }
  }
}

/** Its own stack: CDK refuses a stack of more than 500 resources. */
export class ThrottleWideRecordsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const RECORD_COUNT = 300;

    const zone = new route53.PublicHostedZone(this, 'WideZone', {
      zoneName: 'cdkd-throttle-wide-dag.integ-cdkd.net',
      // verify.sh finds and cleans up only a zone with this comment.
      comment: 'cdkd integ fixture throttle-wide-dag',
    });
    for (let i = 0; i < RECORD_COUNT; i++) {
      new route53.ARecord(this, `WideRecord${i}`, {
        zone,
        recordName: `h${i}`,
        target: route53.RecordTarget.fromIpAddresses(`192.0.2.${(i % 250) + 1}`),
      });
    }
  }
}
