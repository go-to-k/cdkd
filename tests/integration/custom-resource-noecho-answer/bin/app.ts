#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CrNoEchoAnswerStack } from '../lib/cr-noecho-answer-stack.ts';

const app = new cdk.App();
new CrNoEchoAnswerStack(app, 'CdkdCrNoEchoAnswer', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
