#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StackA } from '../lib/stack-a.ts';
import { StackB } from '../lib/stack-b.ts';
import { StackC } from '../lib/stack-c.ts';

const app = new cdk.App();

const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';

const a = new StackA(app, 'CdkdImportChainA', {
  description: 'Chain head: exports ChainTopicArn (SNS topic ARN).',
  env: { region },
});

const b = new StackB(app, 'CdkdImportChainB', {
  description: 'Chain middle: imports ChainTopicArn, re-exports ChainDerivedValue.',
  env: { region },
});

const c = new StackC(app, 'CdkdImportChainC', {
  description: 'Chain tail: imports ChainDerivedValue from Stack B.',
  env: { region },
});

// Fn.importValue adds no stack dependency; without these `deploy --all` can deploy the three
// stacks in parallel.
b.addDependency(a);
c.addDependency(b);

// The fresh-prefix consumer needs its own name: a first deploy of CdkdImportChainC is refused
// while `cdkd/` records it.
if (process.env.CDKD_IMPORTCHAIN_FRESH_CONSUMER === '1') {
  new StackC(app, 'CdkdImportChainCFresh', {
    description: 'Error-path consumer: imports ChainDerivedValue on a prefix with no producer.',
    env: { region },
  });
}
