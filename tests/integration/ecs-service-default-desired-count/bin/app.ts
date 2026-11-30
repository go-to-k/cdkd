#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcsServiceDefaultDesiredCountStack } from '../lib/ecs-service-default-desired-count-stack.ts';

const app = new cdk.App();
new EcsServiceDefaultDesiredCountStack(app, 'CdkdEcsServiceDefaultDesiredCountExample', {
  description: 'cdkd ECS Service created without DesiredCount integ probe (issue #7365)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
