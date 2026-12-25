#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LanguageExtensionsStack } from '../lib/language-extensions-stack.ts';

const app = new cdk.App();
new LanguageExtensionsStack(app, 'CdkdIntegLangExt', {
  description: 'cdkd AWS::LanguageExtensions integ (Fn::ForEach + nested child)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
