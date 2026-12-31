#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  LanguageExtensionsNestedStack,
  LanguageExtensionsSamStack,
  LanguageExtensionsStack,
} from '../lib/language-extensions-stack.ts';

const app = new cdk.App();
// verify.sh pins the region, so a deploy run under another --region still targets it.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDKD_INTEG_LANGEXT_REGION || process.env.CDK_DEFAULT_REGION,
};
new LanguageExtensionsStack(app, 'CdkdIntegLangExt', {
  description: 'cdkd AWS::LanguageExtensions integ (Fn::ForEach + nested child)',
  env,
});
new LanguageExtensionsSamStack(app, 'CdkdIntegLangExtSam', {
  description: 'cdkd AWS::LanguageExtensions + AWS::Serverless integ',
  env,
});
new LanguageExtensionsNestedStack(app, 'CdkdIntegLangExtNested', {
  description: 'cdkd nested transforms reading passed parameters integ',
  env,
});
