#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OpaqueFreshRoleStack } from '../lib/opaque-fresh-role-stack.ts';

const app = new cdk.App();
new OpaqueFreshRoleStack(app, 'CdkdOpaqueFreshRole', {
  description: 'cdkd Cloud Control creates that fail opaquely against a seconds-old role (issue #8106)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
