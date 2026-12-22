#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ParamStack } from '../lib/destroy-targeted-region-stack.ts';

const app = new cdk.App();
const account = process.env.CDK_DEFAULT_ACCOUNT;

new ParamStack(app, 'CdkdDtrPinned', {
  description: 'cdkd destroy-targeted-region: stack pinned to env.region',
  env: { account, region: process.env.CDKD_DTR_REGION ?? 'us-east-1' },
  paramName: 'pinned',
});

new ParamStack(app, 'CdkdDtrAgnostic', {
  description: 'cdkd destroy-targeted-region: env-agnostic stack',
  paramName: 'agnostic',
});
