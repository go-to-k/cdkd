#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AppsyncMergedApiStack } from '../lib/appsync-merged-api-stack.ts';

const app = new cdk.App();
new AppsyncMergedApiStack(app, 'CdkdAppsyncMergedApiExample', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
