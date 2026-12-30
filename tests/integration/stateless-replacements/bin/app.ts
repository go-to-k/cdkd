#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StatelessReplacementsStack } from '../lib/stateless-replacements-stack.ts';

const app = new cdk.App();
new StatelessReplacementsStack(app, 'CdkdStatelessReplacementsExample', {
  description: 'cdkd integ: replace types whose delete loses nothing, and refuse one that can lose something',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
