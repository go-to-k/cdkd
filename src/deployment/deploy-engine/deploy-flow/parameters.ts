import { freshNoEchoParameters } from '../masking.js';
import { noEchoValueAndSplitPieceBag } from '../masking.js';
import { poisonRenderedSpellingsCollidingIn } from '../../intrinsic-resolver/parameter-secrets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { parameterInputsFor } from '../../masked-property-fingerprints.js';
import { childTemplateLoader } from '../../nested-output-templates.js';
import { noEchoParameterValueSeed } from '../../outputs-export-alias.js';
import { getCurrentNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import { carriesInheritedRedaction } from '../../secret-redaction.js';
import { noteUnsourcedSecret } from '../../secret-redaction/masked-sources.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import { createNoEchoValueMacs, passedSecretParametersOf } from '../../noecho-value-macs.js';

export async function resolveDeployParameters(
  engine: DeployEngine,
  template: CloudFormationTemplate
): Promise<{
  parameterValues: Record<string, unknown>;
  backfillNoEchoValues: ReturnType<typeof noEchoParameterValueSeed>;
}> {
  const parameterValues = await engine.resolver.resolveParameters(
    template,
    engine.options.parameters,
    {
      ...(engine.options.inheritedSecrets &&
        carriesInheritedRedaction(engine.options.inheritedSecrets) && {
          inheritedSecrets: engine.options.inheritedSecrets,
        }),
    }
  );
  engine.logger.debug(
    safeMsg`Resolved ${Object.keys(parameterValues).length} parameters: ${Object.keys(parameterValues).join(', ')}`
  );
  poisonRenderedSpellingsCollidingIn(template, parameterValues, engine.options.inheritedSecrets);
  engine.noEchoRun.inheritedNoEchoParameters = new Set([
    ...(freshNoEchoParameters(engine.maskingDeps(), parameterValues) ?? []),
    ...(engine.options.passedNoEchoParameters ?? []),
  ]);
  // Run after parameters (no hash of NoEcho values gets persisted) and before the diff and orphan
  // adoption, which read it.
  const backfillNoEchoValues = noEchoParameterValueSeed(
    template.Parameters,
    parameterValues,
    engine.options.inheritedSecrets,
    engine.options.parameters
  );
  for (const value of backfillNoEchoValues.keys()) noteUnsourcedSecret(value);
  engine.secretsRun.fingerprintNoEchoValues = backfillNoEchoValues;
  engine.secretsRun.noEchoSplitPieces = noEchoValueAndSplitPieceBag(template, parameterValues);
  // Decide from the REAL values so the diff (redacted bag) and provisioning fingerprints agree.
  engine.secretsRun.fingerprintParameters = parameterInputsFor({
    template,
    values: parameterValues,
    nestedChild: engine.options.parentStackInfo !== undefined,
    supplied: engine.options.parameters,
    passedClasses: engine.options.passedParameterClasses,
  });
  engine.secretsRun.fingerprintChildTemplates = childTemplateLoader(
    getCurrentNestedStackContext()?.nestedTemplates
  );
  return { parameterValues, backfillNoEchoValues };
}

export function setUpRunValueMacs(
  engine: DeployEngine,
  {
    template,
    parameterValues,
    stackName,
    currentState,
  }: {
    template: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    stackName: string;
    currentState: StackState;
  }
): void {
  engine.noEchoRun.passedSecretParameters = passedSecretParametersOf({
    template,
    parameterValues,
    passedClasses: engine.options.passedParameterClasses,
    inheritedNoEcho: engine.noEchoRun.inheritedNoEchoParameters,
    nestedChild: engine.options.parentStackInfo !== undefined,
  });
  engine.noEchoRun.noEchoMacs = createNoEchoValueMacs({
    template,
    parameterValues,
    inherited: engine.noEchoRun.inheritedNoEchoParameters,
    passedSecret: engine.noEchoRun.passedSecretParameters,
    stackName,
    region: engine.stackRegion,
    stackInstanceId: () => currentState.stackInstanceId,
    logger: engine.logger,
  });
}
