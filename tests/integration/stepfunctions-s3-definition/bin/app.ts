#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { BadDefinitionStack } from '../lib/bad-definition-stack.ts';
import { MissingCodeStack } from '../lib/missing-code-stack.ts';
import { StepFunctionsS3Stack } from '../lib/stepfunctions-s3-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new StepFunctionsS3Stack(app, 'StepFunctionsS3Stack', { env });
new BadDefinitionStack(app, 'StepFunctionsS3BadStack', { env });
new MissingCodeStack(app, 'StepFunctionsS3MissingCodeStack', { env });
