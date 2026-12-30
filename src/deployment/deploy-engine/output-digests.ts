import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { DeployEngine } from '../deploy-engine.js';
import {
  needsDigest,
  outputDigestsFor,
  ownIdentity,
  secretParameterReads,
} from '../nested-output-digests.js';
import { noEchoValueMacsFor } from '../noecho-value-macs.js';
import { recordNestedOutputDigests } from '../secret-redaction/fresh-noecho.js';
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
  }
): Promise<void> {
  const { stackName, template, resources, conditions, resolved, redacted } = run;
  const withoutValue = rememberRecoverableMaskedOutputs(
    engine.maskingDeps(),
    stackName,
    resolved,
    redacted,
    engine.outputsRun.maskReadOutputs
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
        conditions,
      }),
      // An output alone is no reason to create a key.
      macs: async (parameters) =>
        noEchoValueMacsFor(
          parameters,
          await engine.noEchoRun.noEchoMacs?.macs({ createKey: false })
        ),
    }));
  recordNestedOutputDigests(ownIdentity(), stackName, engine.stackRegion, digests ?? {});
}
