#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DeclaredDefaultInPlaceStack } from '../lib/declared-default-in-place-stack.ts';

const app = new cdk.App();
new DeclaredDefaultInPlaceStack(app, 'CdkdDeclaredDefaultInPlaceExample', {
  description: 'cdkd keeps a resource whose template starts or stops naming an AWS default integ',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
