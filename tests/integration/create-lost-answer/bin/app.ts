#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CreateLostAnswerStack, HeldEnvironmentStack } from '../lib/create-lost-answer-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new CreateLostAnswerStack(app, 'CdkdCreateLostAnswerExample', {
  description: 'cdkd integ: a create whose answer was lost (#9992)',
  env,
});
new HeldEnvironmentStack(app, 'CdkdCreateLostAnswerHeld', {
  description: 'cdkd integ: an environment somebody else made holds the name (#9992)',
  env,
});
