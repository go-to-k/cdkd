#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AsgSingularNotificationStack } from '../lib/asg-singular-notification-stack.ts';

const app = new cdk.App();
new AsgSingularNotificationStack(app, 'CdkdAsgSingularNotificationExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
