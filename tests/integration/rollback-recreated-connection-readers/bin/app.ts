#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackRecreatedConnectionReadersStack } from '../lib/rollback-recreated-connection-readers-stack.ts';

const app = new cdk.App();
new RollbackRecreatedConnectionReadersStack(app, 'CdkdRollbackRecreatedConnectionReadersExample', {
  description:
    'cdkd rollback integ: re-creating an out-of-band-deleted Connection moves its ApiDestination to the re-created ARN (#8768); env-gated via CONN_NAME / INJECT_FAIL',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
