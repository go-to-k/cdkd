#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcsCodeDeployMovedStack } from '../lib/ecs-codedeploy-moved-stack.ts';

const app = new cdk.App();
new EcsCodeDeployMovedStack(app, 'CdkdEcsCodeDeployMovedExample', {
  description: 'cdkd update of an ECS service CodeDeploy moved (issue #9765)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
