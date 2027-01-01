#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AmazonmqRabbitmqUpdateStack } from '../lib/amazonmq-rabbitmq-update-stack.ts';

const app = new cdk.App();
// A run-unique stack name (verify.sh sets RMQ_STACK), so a cleanup can never touch another run's state.
new AmazonmqRabbitmqUpdateStack(app, process.env.RMQ_STACK ?? 'CdkdAmazonmqRabbitmqUpdateExample', {
  description: 'An update of a RabbitMQ broker leaves out its unchanged user (#9953)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
