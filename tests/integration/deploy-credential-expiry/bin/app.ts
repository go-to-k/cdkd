#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LongDeployStack, SlowCreatesStack } from '../lib/stacks.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new SlowCreatesStack(app, 'CdkdCredentialExpiryKnown', { env, every: true });
new SlowCreatesStack(app, 'CdkdCredentialExpiryUnknown', { env, every: false });
new LongDeployStack(app, 'CdkdCredentialExpiryRole', { env });
