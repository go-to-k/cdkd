#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SchemaV19ToV20MigrationStack } from '../lib/schema-migration-stack.ts';

const app = new cdk.App();

new SchemaV19ToV20MigrationStack(app, 'CdkdSchemaV19ToV20Migration', {
  description: 'cdkd state schema v19 -> v20 migration integ fixture (issue #9741)',
});
