#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AsgEcsCapacityRemovalStack } from '../lib/asg-ecs-capacity-removal-stack.ts';

const app = new cdk.App();
new AsgEcsCapacityRemovalStack(app, 'CdkdAsgEcsCapacityRemoval', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION || 'us-east-1' },
});
