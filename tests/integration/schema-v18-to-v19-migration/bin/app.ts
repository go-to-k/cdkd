#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SchemaV18ToV19MigrationStack } from '../lib/schema-migration-stack.ts';

const app = new cdk.App();

new SchemaV18ToV19MigrationStack(app, 'CdkdSchemaV18ToV19Migration', {
  description: 'cdkd state schema v18 -> v19 migration integ fixture (issue #8841)',
});
