#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ApsWorkspaceLateDefaultStack } from '../lib/aps-workspace-late-default-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new ApsWorkspaceLateDefaultStack(app, 'CdkdApsWorkspaceLateDefaultExample', { env });
