#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DeclaredEmptyListsStack } from '../lib/declared-empty-lists-stack.ts';

const app = new cdk.App();
new DeclaredEmptyListsStack(app, 'CdkdDeclaredEmptyListsExample', {
  description: 'cdkd create and update of lists declared empty (issue #9986)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
