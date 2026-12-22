#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  FsxCopyStack,
  FsxNetworkStack,
  StackCopyCreateTokensStack,
} from '../lib/stack-copy-create-tokens-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new StackCopyCreateTokensStack(app, 'CdkdTokenScopeA', { env });
new StackCopyCreateTokensStack(app, 'CdkdTokenScopeB', { env });

// The FSx token hashes SubnetIds / SecurityGroupIds, so both copies must share them.
const net = new FsxNetworkStack(app, 'CdkdTokenScopeNet', { env });
new FsxCopyStack(app, 'CdkdTokenScopeFsxA', { env, net });
new FsxCopyStack(app, 'CdkdTokenScopeFsxB', { env, net });
