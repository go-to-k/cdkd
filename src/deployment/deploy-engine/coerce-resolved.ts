import type { DeployEngine } from '../deploy-engine.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import { markRefusedBeforeApplying } from '../prior-attempt-scope.js';
import {
  buildScalarRefusalLine,
  scalarRefusalError,
} from '../../provisioning/schema-scalar-coerce.js';
import { convertScalars, numberParameterText } from '../scalar-coerce.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { declaresNoEcho } from '../noecho-declared.js';

export function deploySecretCorpora(
  engine: DeployEngine,
  recordedSecretValues: RecordedSecretValues | undefined
): ReadonlyArray<RecordedSecretValues | undefined> {
  return [
    recordedSecretValues,
    engine.secretsRun.fingerprintNoEchoValues,
    engine.secretsRun.noEchoSplitPieces,
    engine.options.inheritedSecrets,
  ];
}

/** A key a secret may have served stays unconverted: redaction finds secrets by text. */
export async function coerceResolvedProperties(
  engine: DeployEngine,
  logicalId: string,
  resourceType: string,
  resolvedProps: Record<string, unknown>,
  recordedSecretValues: RecordedSecretValues | undefined,
  source: {
    template: CloudFormationTemplate | undefined;
    desiredProps: Record<string, unknown>;
    given?: ReadonlyMap<string, string | readonly string[]> | undefined;
  }
): Promise<Record<string, unknown>> {
  const { properties, coerced, refusals } = await convertScalars(resourceType, resolvedProps, {
    secretCorpora: deploySecretCorpora(engine, recordedSecretValues),
    numberParameters: {
      template: source.desiredProps,
      text: numberParameterText(source.template, engine.options.parameters),
      given: source.given,
      ...(engine.noEchoRun.noEchoConditions !== undefined && {
        conditions: engine.noEchoRun.noEchoConditions,
      }),
      ...(recordedSecretValues && {
        childSecrets: {
          bag: recordedSecretValues,
          fed: (_child: string, parameter: string) =>
            declaresNoEcho(source.template?.Parameters?.[parameter]) ||
            engine.options.passedNoEchoParameters?.has(parameter) === true,
        },
      }),
    },
  });
  if (refusals.length > 0) {
    const cause = scalarRefusalError(
      refusals.map((refusal) => buildScalarRefusalLine(logicalId, refusal)),
      'resolved'
    );
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new ProvisioningError(cause.message, resourceType, logicalId, undefined, cause)
      )
    );
  }
  if (coerced.length > 0) {
    engine.logger.debug(
      safeMsg`${logicalId} (${resourceType}): converted to the schema's scalar type, as CloudFormation does: ${coerced.join(', ')}`
    );
  }
  return properties;
}
