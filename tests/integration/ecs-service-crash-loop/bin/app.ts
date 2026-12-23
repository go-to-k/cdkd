#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcsServiceCrashLoopStack } from '../lib/ecs-service-crash-loop-stack.ts';

const app = new cdk.App();
new EcsServiceCrashLoopStack(app, 'CdkdEcsServiceCrashLoopExample', {
  description: 'cdkd ECS Service whose container keeps exiting, then a redeploy under the same name',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
