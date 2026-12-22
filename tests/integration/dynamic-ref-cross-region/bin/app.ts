#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  AssembledForeignSecretStack,
  DynamicRefCrossRegionStack,
} from '../lib/dynamic-ref-cross-region-stack.ts';

const app = new cdk.App();

const regionA = process.env['CDKD_IT_DYNREF_REGION_A'] ?? 'us-east-1';
const regionB = process.env['CDKD_IT_DYNREF_REGION_B'] ?? 'us-west-2';
const sourceParameterName =
  process.env['CDKD_IT_DYNREF_SOURCE_PARAM'] ?? '/cdkd-test/dynref-cross-region';
const secureSourceParameterName =
  process.env['CDKD_IT_DYNREF_SECURE_PARAM'] ?? '/cdkd-test/dynref-cross-region-secure';
const mixedTypeSourceParameterName =
  process.env['CDKD_IT_DYNREF_MIXED_PARAM'] ?? '/cdkd-test/dynref-cross-region-mixed';
const mixedTypeReversedSourceParameterName =
  process.env['CDKD_IT_DYNREF_MIXED_REV_PARAM'] ?? '/cdkd-test/dynref-cross-region-mixed-rev';

// Region A's stack only: on both stacks, "foreign" would be ambiguous.
const foreignParameterArn = process.env['CDKD_IT_DYNREF_FOREIGN_ARN'];

new DynamicRefCrossRegionStack(app, 'CdkdDynamicRefCrossRegionAStack', {
  description: 'Resolves a shared {{resolve:ssm:...}} expression in region A (cdkd issue #1933)',
  env: { region: regionA },
  sourceParameterName,
  secureSourceParameterName,
  mixedTypeSourceParameterName,
  mixedTypeReversedSourceParameterName,
  ...(foreignParameterArn ? { foreignParameterArn } : {}),
});

new DynamicRefCrossRegionStack(app, 'CdkdDynamicRefCrossRegionBStack', {
  description: 'Resolves the SAME expression in region B (cdkd issue #1933)',
  env: { region: regionB },
  sourceParameterName,
  secureSourceParameterName,
  mixedTypeSourceParameterName,
  mixedTypeReversedSourceParameterName,
});

const foreignSecureParameterArn = process.env['CDKD_IT_DYNREF_FOREIGN_SECURE_ARN'];
if (foreignSecureParameterArn) {
  new AssembledForeignSecretStack(app, 'CdkdDynamicRefAssembledSecretStack', {
    description:
      'Scrubs an Fn::Sub-ASSEMBLED foreign-ARN SecureString reference (cdkd issue #2157)',
    env: { region: regionA },
    foreignSecureParameterArn,
    keptPlaceholder: process.env['CDKD_IT_DYNREF_KEPT_PLACEHOLDER'] === '1',
  });
}
