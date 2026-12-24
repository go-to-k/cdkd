#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  FixedNameProducer,
  FixedNameConsumer,
  QueueProducer,
  QueueConsumer,
} from '../lib/stacks.ts';

const app = new cdk.App();
// No bootstrap-version rule: verify.sh gives two of these templates to CloudFormation directly.
const props: cdk.StackProps = {
  synthesizer: new cdk.DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
};
const rev = (app.node.tryGetContext('rev') as string | undefined) ?? '1';

new QueueProducer(app, 'CdkdCfnDepShared', { ...props, exportName: 'CdkdCfnDepSharedQueue', rev });
new QueueConsumer(app, 'CdkdCfnDepApp', {
  ...props,
  importName: 'CdkdCfnDepSharedQueue',
  parameterName: '/cdkd/cfn-managed-dependency/shared-queue',
});

new FixedNameProducer(app, 'CdkdCfnDepNamed', props);
new FixedNameConsumer(app, 'CdkdCfnDepNamedApp', props);

new QueueProducer(app, 'CdkdCfnDepHeld', { ...props, exportName: 'CdkdCfnDepHeldQueue', rev });
new QueueConsumer(app, 'CdkdCfnDepHeldApp', {
  ...props,
  importName: 'CdkdCfnDepHeldQueue',
  parameterName: '/cdkd/cfn-managed-dependency/held-queue',
});
