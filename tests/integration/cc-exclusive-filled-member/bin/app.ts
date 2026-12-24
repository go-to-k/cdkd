#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcExclusiveFilledMemberStack } from '../lib/cc-exclusive-filled-member-stack.ts';

const app = new cdk.App();
new CcExclusiveFilledMemberStack(app, 'CdkdCcExclusiveFilledMemberExample', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
