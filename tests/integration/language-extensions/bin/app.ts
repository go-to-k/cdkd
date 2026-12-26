#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LanguageExtensionsStack } from '../lib/language-extensions-stack.ts';

const app = new cdk.App();
new LanguageExtensionsStack(app, 'CdkdIntegLangExt', {
  description: 'cdkd AWS::LanguageExtensions integ (Fn::ForEach + nested child)',
  // verify.sh pins the region, so a deploy run under another --region still targets it.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDKD_INTEG_LANGEXT_REGION || process.env.CDK_DEFAULT_REGION,
  },
});
