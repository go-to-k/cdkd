#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SsmReaderStack, SsmWriterStack } from '../lib/diff-cross-stack-ssm-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const writer = new SsmWriterStack(app, 'CdkdDiffCrossStackSsmWriterExample', { env });
const reader = new SsmReaderStack(app, 'CdkdDiffCrossStackSsmReaderExample', { env });
reader.addDependency(writer);
