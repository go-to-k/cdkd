#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ElasticBeanstalkEnvironmentStackFailureStack } from '../lib/elastic-beanstalk-environment-stack-failure-stack.ts';

const app = new cdk.App();
new ElasticBeanstalkEnvironmentStackFailureStack(app, 'CdkdEbEnvStackFailureExample', {
  description: 'cdkd Elastic Beanstalk environment stack-failure integ probe (issue #8173)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
