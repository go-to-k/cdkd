import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import type { DeployEngine } from '../deploy-engine.js';
import { templateCarriesNeedle } from '../masked-property-fingerprints/core.js';
import { nestedChildStackName } from '../nested-child-journal.js';
import {
  needsDigest,
  outputDigestsFor,
  ownIdentity,
  secretParameterReads,
} from '../nested-output-digests.js';
import { noEchoValueMacsFor } from '../noecho-value-macs.js';
import {
  nestedRunSentNothing,
  recordNestedOutputDigests,
} from '../secret-redaction/fresh-noecho.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../rollback-executor/types.js';
import { rememberRecoverableMaskedOutputs } from './masking.js';
import { noEchoPositionSources } from './noecho.js';
import { maskedInputSources } from './resolver-context.js';

/** Hands the parent what its saved row cannot hold: each masked output's value and its digest. */
export async function handMaskedOutputsUp(
  engine: DeployEngine,
  run: {
    stackName: string;
    template: CloudFormationTemplate;
    resources: Record<string, ResourceState>;
    conditions: Record<string, boolean> | undefined;
    resolved: Record<string, unknown>;
    redacted: Record<string, unknown>;
    /** The plan, where it had changes. */
    changes?: ReadonlyMap<string, ResourceChange>;
  }
): Promise<void> {
  const { stackName, template, resources, conditions, resolved, redacted } = run;
  const withoutValue = rememberRecoverableMaskedOutputs(
    engine.maskingDeps(),
    stackName,
    resolved,
    redacted,
    engine.outputsRun.maskReadOutputs,
    run.changes === undefined
  );
  if (engine.options.parentStackInfo === undefined) return;
  // A reader told of a change it cannot be sent would fail every deploy.
  const names = Object.keys(redacted).filter(
    (name) => needsDigest(redacted[name]) && !withoutValue.has(name)
  );
  const inputs =
    names.length === 0
      ? undefined
      : maskedInputSources(
          engine.resolverContextDeps(),
          template,
          resources,
          conditions,
          stackName
        );
  const noEcho = noEchoPositionSources(engine.noEchoRun, resources, template, conditions);
  const digests =
    inputs &&
    (await outputDigestsFor(template, names, {
      inputs,
      ...secretParameterReads({
        noEcho: noEcho?.parameters ?? [],
        passedSecret: engine.noEchoRun.passedSecretParameters,
        texts: engine.options.passedParameterTexts,
      }),
      carriesSecret: (form) =>
        [engine.secretsRun.fingerprintNoEchoValues, engine.options.inheritedSecrets].some(
          (corpus) => corpus !== undefined && templateCarriesNeedle(form, corpus)
        ),
      // An output alone is no reason to create a key.
      macs: async (parameters) =>
        noEchoValueMacsFor(
          parameters,
          await engine.noEchoRun.noEchoMacs?.macs({ createKey: false })
        ),
    }));
  const sentNothing = [...(run.changes ?? [])].every(
    ([id, { changeType, resourceType }]) =>
      changeType === 'NO_CHANGE' ||
      (changeType === 'UPDATE' &&
        resourceType === NESTED_STACK_RESOURCE_TYPE &&
        nestedRunSentNothing(
          ownIdentity(),
          nestedChildStackName(stackName, id),
          engine.stackRegion
        ))
  );
  recordNestedOutputDigests(
    ownIdentity(),
    stackName,
    engine.stackRegion,
    digests ?? {},
    sentNothing
  );
}
