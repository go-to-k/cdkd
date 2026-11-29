#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { IamRolePrefixedNameUpdateStack } from '../lib/iam-role-prefixed-name-update-stack.ts';
import { RenameReaders7315Stack } from '../lib/rename-readers-7315-stack.ts';

const app = new cdk.App();
new IamRolePrefixedNameUpdateStack(app, 'CdkdIamRolePrefixedNameUpdateExample', {
  description: 'cdkd in-place UPDATE of an IAM role whose name starts with the stack name',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
// go-to-k/cdkd#7315: deployed only by verify.sh's Phase 7315, by name.
new RenameReaders7315Stack(app, 'CdkdIamRoleRenameReaders7315Example', {
  description: 'cdkd: the readers of a role an in-place update renames follow it',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
