#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { SchemaScalarCoerceStack } from '../lib/schema-scalar-coerce-stack.ts';

const app = new cdk.App();
new SchemaScalarCoerceStack(app, 'CdkdSchemaScalarCoerce', {
  description: 'cdkd schema scalar conversion integ (go-to-k/cdkd#7896)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
