#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OpenSearchDomainAimlStack } from '../lib/opensearch-domain-aiml-stack.ts';

const app = new cdk.App();
new OpenSearchDomainAimlStack(app, 'CdkdOpenSearchDomainAiml', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
