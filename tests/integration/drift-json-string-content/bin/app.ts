#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DriftJsonStringContentStack } from '../lib/drift-json-string-content-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new DriftJsonStringContentStack(app, 'CdkdDriftJsonStringContentExample', { env });
