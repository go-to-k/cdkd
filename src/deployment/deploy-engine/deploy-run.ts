import { withEarlierBaselines } from '../../provisioning/last-good-baseline.js';
import type { DeployEngine } from '../deploy-engine.js';
import { withStackScopeBeforeStateRead } from '../../provisioning/resource-name.js';
import {
  ledgerForStack,
  withCreateTokenLedger,
} from '../../provisioning/providers/create-token-ledger.js';
import { JournalCheckpoint } from './execute/journal-checkpoint.js';
import { ReplacementRunState } from './replacement.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  prefetchCreateOnlyPropertyPaths,
  templateResourceTypes,
} from '../../provisioning/create-only-properties.js';
import { hasNoRegistrySchema } from '../../provisioning/describe-type.js';
import type { DeployResult } from './options.js';
import { OutputsRunState } from './outputs.js';
import { ImportProducerRecheck } from './import-producer-recheck.js';
import { SecretsRunState } from './masking.js';
import { doDeployWithPrefetch } from './deploy-flow.js';
import { NoEchoRunState } from './noecho.js';
import { prepareStackTags } from '../../provisioning/stack-tag-targets.js';
import { nonEmptyStackTags } from '../../provisioning/stack-tags.js';

export function deploy(
  this: DeployEngine,
  stackName: string,
  template: CloudFormationTemplate
): Promise<DeployResult> {
  this.recordedImports = [];
  this.recordedOutputReads = [];
  this.importRecheck = new ImportProducerRecheck(this);
  this.secretsRun = new SecretsRunState();
  this.noEchoRun = new NoEchoRunState();
  this.earlier = undefined;
  this.replacementRun = new ReplacementRunState();
  this.attemptedResolvedProps = new Map();
  this.resolvedUpdatePolicies = new Map();
  this.unsettledMarks = new Map();
  this.unsettledItemMarks = new Map();
  this.resumedCreates = new Map();
  this.writeOnlySecretSkipAllowed = false;
  this.journalSegmentsAtStart = undefined;
  this.journalCheckpoint = new JournalCheckpoint();
  this.writeAheadRecord = undefined;
  this.saveRecordNow = undefined;
  this.generatedNameGuard = undefined;
  this.signalReceiver = undefined;
  this.signalReceiverStackId = undefined;
  this.liveTaskLabels = new Map();
  this.outputsRun = new OutputsRunState();
  this.provenanceBaseline = undefined;
  this.provenanceCapture = this.freshProvenanceCapture();
  this.observedCapture = this.freshObservedCapture(stackName);
  this.rebaseline({});
  this.runProducerRegionEvidence = undefined;
  this.runStackIdTail = undefined;
  this.runResolvedStackName = undefined;
  this.deployChanges = new Map();
  this.deployStateResources = {};
  this.inlinePolicyWriters = new Map();
  this.resolver.resetPhysicalIdFallbackCount();
  const ledger = ledgerForStack(this.stateBackend, stackName, this.stackRegion);
  return withStackScopeBeforeStateRead(stackName, () =>
    this.options.dryRun
      ? this.doDeploy(stackName, template)
      : withCreateTokenLedger(ledger, () => this.doDeploy(stackName, template))
  );
}

export async function doDeploy(
  this: DeployEngine,
  stackName: string,
  template: CloudFormationTemplate
): Promise<DeployResult> {
  const createOnlyPrefetch = prefetchCreateOnlyPropertyPaths(
    templateResourceTypes(template.Resources).filter((type) => !hasNoRegistrySchema(type))
  );
  const stackTags = nonEmptyStackTags(this.options.stackTags);
  const settleStackTags =
    stackTags === undefined
      ? undefined
      : prepareStackTags(template, stackTags, (line) => this.logger.warn(line));
  try {
    return await withEarlierBaselines(
      ({ logicalId }) => this.observedCapture.journaledRecordOf(logicalId),
      () => doDeployWithPrefetch(this, stackName, template, createOnlyPrefetch, settleStackTags)
    );
  } finally {
    createOnlyPrefetch.cancel();
  }
}
