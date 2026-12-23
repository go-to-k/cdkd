#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { QueueTimeoutPlugin } from '../lib/queue-timeout-plugin.ts';
import { AppStack, NestedParentStack } from '../lib/validate-command-stacks.ts';

const broken = process.env.CDKD_TEST_BROKEN === 'true';
const props = {
  broken,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
};

const app = new cdk.App({ policyValidationBeta1: [new QueueTimeoutPlugin()] });
new AppStack(app, 'CdkdValidateCommandExample', props);
const stage = new cdk.Stage(app, 'CdkdValidateStage');
new NestedParentStack(stage, 'Nested', props);
