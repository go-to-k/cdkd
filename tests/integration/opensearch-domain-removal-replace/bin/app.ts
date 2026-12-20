#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OpenSearchDomainRemovalReplaceStack } from '../lib/opensearch-domain-removal-replace-stack.ts';

const app = new cdk.App();
new OpenSearchDomainRemovalReplaceStack(app, 'CdkdOsRemovalReplace', {
  env: { region: process.env.AWS_REGION ?? 'us-east-1' },
});
