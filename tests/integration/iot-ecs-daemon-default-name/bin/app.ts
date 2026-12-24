#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IotEcsDaemonDefaultNameStack } from '../lib/iot-ecs-daemon-default-name-stack.ts';

const app = new cdk.App();
new IotEcsDaemonDefaultNameStack(app, 'CdkdIotEcsDaemonDefaultName', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION || 'us-east-1' },
});
