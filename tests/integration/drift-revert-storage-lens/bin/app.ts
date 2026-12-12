#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftRevertStorageLensStack } from '../lib/drift-revert-storage-lens-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new DriftRevertStorageLensStack(app, 'CdkdDriftRevertStorageLensExample', { env });
