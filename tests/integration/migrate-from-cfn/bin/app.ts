#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MigrateGetAttStack } from '../lib/migrate-get-att-stack.ts';
import { MigrateSmallStack } from '../lib/migrate-small-stack.ts';
import { MigrateLargeStack } from '../lib/migrate-large-stack.ts';

const app = new cdk.App();

// Small must stay under the 51,200-byte inline TemplateBody limit; Large must exceed it to take
// the TemplateURL upload path.
new MigrateSmallStack(app, 'CdkdMigrateSmall', {
  description: 'cdkd integ: --migrate-from-cloudformation small (inline TemplateBody) path',
});

new MigrateLargeStack(app, 'CdkdMigrateLarge', {
  description: 'cdkd integ: --migrate-from-cloudformation large (>51,200B TemplateURL) path',
});

new MigrateGetAttStack(app, 'CdkdMigrateGetAtt', {
  description: 'cdkd integ: --migrate-from-cloudformation with parents named by Fn::GetAtt',
});
