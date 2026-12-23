#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  ElasticsearchDomainConsumerStack,
  ElasticsearchDomainRemovalReplaceStack,
} from '../lib/elasticsearch-domain-removal-replace-stack.ts';

const app = new cdk.App();
const env = { region: process.env.AWS_REGION ?? 'us-east-1' };
new ElasticsearchDomainRemovalReplaceStack(app, 'CdkdEsRemovalReplace', { env });
new ElasticsearchDomainConsumerStack(app, 'CdkdEsRemovalReplaceConsumer', { env });
