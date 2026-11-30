#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { TemplateRulesStack } from '../lib/template-rules-stack.ts';

const region = process.env.CDK_DEFAULT_REGION;
if (!region) throw new Error('CDK_DEFAULT_REGION is unset: the region rule needs the deploy region');

const app = new cdk.App();
new TemplateRulesStack(app, 'CdkdTemplateRules', {
  description: 'cdkd template Rules assertion refusal integ (issue #7438)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region },
  deployRegion: region,
});
