#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IvsAdConfigurationNameReplaceStack } from '../lib/ivs-ad-configuration-name-replace-stack.ts';

const app = new cdk.App();
new IvsAdConfigurationNameReplaceStack(app, 'CdkdIvsAdConfigurationNameReplaceExample', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
