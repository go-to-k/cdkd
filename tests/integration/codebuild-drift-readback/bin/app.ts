#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CodeBuildDriftReadbackStack } from '../lib/codebuild-drift-readback-stack.ts';

const app = new cdk.App();

new CodeBuildDriftReadbackStack(app, 'CdkdCodeBuildDriftReadbackExample', {
  description: "Verifies cdkd drift on a CodeBuild project's webhook and Source.Auth (issue #8510)",
  env: { region: 'us-east-1' },
});
