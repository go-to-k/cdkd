#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OpenSearchApplicationTagsStack } from '../lib/opensearch-application-tags-stack.ts';

const app = new cdk.App();
new OpenSearchApplicationTagsStack(app, 'CdkdOsApplicationTags', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
