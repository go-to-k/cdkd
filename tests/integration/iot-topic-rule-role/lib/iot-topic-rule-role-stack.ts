import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as iot from 'aws-cdk-lib/aws-iot';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * CloudFormation replaces a ThingType on description/searchable-attribute change or properties
 * removal; Mqtt5 is in place.
 * covers: AWS::IoT::TopicRule
 * covers: AWS::IoT::ThingType
 */
export class IotTopicRuleRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const removingProps = process.env.CDKD_TEST_REMOVE_THING_TYPE_PROPS === 'true';

    const queue = new sqs.Queue(this, 'RuleQueue');
    const errorQueue = new sqs.Queue(this, 'ErrorQueue');
    const role = new iam.Role(this, 'RuleRole', {
      assumedBy: new iam.ServicePrincipal('iot.amazonaws.com'),
    });
    queue.grantSendMessages(role);
    errorQueue.grantSendMessages(role);

    const rule = new iot.CfnTopicRule(this, 'Rule', {
      topicRulePayload: {
        sql: updating
          ? "SELECT temp FROM 'cdkd-integ/iot-topic-rule-role/+' WHERE temp > 30"
          : "SELECT * FROM 'cdkd-integ/iot-topic-rule-role/+'",
        awsIotSqlVersion: '2016-03-23',
        description: updating ? 'updated' : 'created',
        actions: [{ sqs: { queueUrl: queue.queueUrl, roleArn: role.roleArn, useBase64: false } }],
        ...(updating
          ? {}
          : { errorAction: { sqs: { queueUrl: errorQueue.queueUrl, roleArn: role.roleArn } } }),
      },
    });

    const propagated = (key: string) => ({
      propagatingAttributes: [{ userPropertyKey: key, thingAttribute: 'serial' }],
    });
    const searchType = new iot.CfnThingType(this, 'SearchThingType', {
      thingTypeProperties: removingProps
        ? undefined
        : {
            thingTypeDescription: 'cdkd integ',
            searchableAttributes: updating ? ['serial', 'model'] : ['serial'],
          },
    });
    const mqttType = new iot.CfnThingType(this, 'MqttThingType', {
      thingTypeProperties: {
        thingTypeDescription: 'cdkd integ',
        mqtt5Configuration: propagated(updating ? 'k2' : 'k1'),
      },
    });

    new cdk.CfnOutput(this, 'RuleName', { value: rule.ref });
    new cdk.CfnOutput(this, 'SearchThingTypeName', { value: searchType.ref });
    new cdk.CfnOutput(this, 'MqttThingTypeName', { value: mqttType.ref });
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
  }
}
