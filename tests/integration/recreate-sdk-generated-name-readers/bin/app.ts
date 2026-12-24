#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RecreateSdkGeneratedNameReadersStack } from '../lib/recreate-sdk-generated-name-readers-stack.ts';

const app = new cdk.App();
new RecreateSdkGeneratedNameReadersStack(app, 'CdkdRecreateSdkGeneratedNameReaders', {
  description: 'cdkd integ: --recreate-via-sdk-provider of an un-named security group a sibling rule reads (issue 9133)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
