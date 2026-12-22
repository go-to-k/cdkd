#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  RetainOrphanRedeployStack,
  RetainOrphanAdoptStack,
  RetainOrphanResourceStack,
} from '../lib/retain-orphan-redeploy-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

new RetainOrphanRedeployStack(app, 'CdkdRetainOrphanRedeployExample', { env });

new RetainOrphanAdoptStack(app, 'CdkdRetainOrphanAdoptExample', { env });

new RetainOrphanResourceStack(app, 'CdkdRetainOrphanResourceExample', { env });
