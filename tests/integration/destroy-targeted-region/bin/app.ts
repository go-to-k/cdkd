#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ParamStack } from '../lib/destroy-targeted-region-stack.ts';

const app = new cdk.App();
const account = process.env.CDK_DEFAULT_ACCOUNT;

// go-to-k/cdkd#7430: the same app deployed per region. CDKD_DTR_REGION picks
// the pinned stack's env.region, so a destroy run with another value targets a
// region where this stack name was never deployed.
new ParamStack(app, 'CdkdDtrPinned', {
  description: 'cdkd destroy-targeted-region: stack pinned to env.region',
  env: { account, region: process.env.CDKD_DTR_REGION ?? 'us-east-1' },
  paramName: 'pinned',
});

// Env-agnostic: its region is the one the run names (--region / AWS_REGION).
new ParamStack(app, 'CdkdDtrAgnostic', {
  description: 'cdkd destroy-targeted-region: env-agnostic stack',
  paramName: 'agnostic',
});
