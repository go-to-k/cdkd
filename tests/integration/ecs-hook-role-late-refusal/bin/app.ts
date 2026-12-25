#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcsHookRoleLateRefusalStack } from '../lib/ecs-hook-role-late-refusal-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new EcsHookRoleLateRefusalStack(app, 'CdkdEcsHookRoleLateRefusalExample', { env });
