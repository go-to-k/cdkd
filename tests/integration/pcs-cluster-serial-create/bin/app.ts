#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { PcsClusterSerialCreateStack } from '../lib/pcs-cluster-serial-create-stack.ts';

const app = new cdk.App();
new PcsClusterSerialCreateStack(app, 'CdkdPcsClusterSerialCreateExample', {
  env: { account: process.env['CDK_DEFAULT_ACCOUNT'], region: process.env['CDK_DEFAULT_REGION'] },
});
