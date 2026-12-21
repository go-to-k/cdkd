#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { KmsPendingDeletionStack } from '../lib/kms-pending-deletion-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new KmsPendingDeletionStack(app, 'CdkdKmsPendingDeletionExample', { env });
