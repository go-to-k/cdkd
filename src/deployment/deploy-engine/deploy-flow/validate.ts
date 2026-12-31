import { safeMsg } from '../../../utils/display-safe.js';
import { recreateDirectionFor } from '../routing.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { TEMPLATE_PREFLIGHT_STEPS } from './template-preflight.js';
import {
  emulatorCcRouteWarnings,
  type EmulatorRoute,
} from '../../../provisioning/emulator-cc-noop-types.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';

export async function validateAndBuildGraph(
  engine: DeployEngine,
  {
    currentState,
    effectiveTemplate,
    graphSource,
  }: {
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    graphSource?: Parameters<DeployEngine['dagBuilder']['buildGraph']>[1];
  }
): Promise<{
  dag: ReturnType<DeployEngine['dagBuilder']['buildGraph']>;
  executionLevels: string[][];
}> {
  const warnEmulatorCcNoopTypes = (): void => {
    if (!awsEndpointOverrideActive()) return;
    const declared = Object.entries(effectiveTemplate.Resources || {}).map(([logicalId, r]) => ({
      logicalId,
      resourceType: r.Type,
      properties: r.Properties,
      provisionedBy: currentState.resources[logicalId]?.provisionedBy,
      previousProperties: currentState.resources[logicalId]?.properties,
    }));
    for (const line of emulatorCcRouteWarnings(declared, (resource): EmulatorRoute => {
      try {
        const { provisionedBy } = engine.providerRegistry.getProviderFor({
          ...resource,
          quiet: true,
        });
        return provisionedBy === 'cc-api' ? 'cloud-control' : 'sdk';
      } catch {
        return null;
      }
    })) {
      engine.logger.warn(line);
    }
  };

  const resourcesForPropertyCheck = Object.entries(effectiveTemplate.Resources || {})
    .filter(([, r]) => r.Type !== 'AWS::CDK::Metadata')
    .map(([logicalId, r]) => ({
      logicalId,
      resourceType: r.Type,
      properties: r.Properties,
      provisionedBy:
        recreateDirectionFor(engine.options, currentState.stackName, logicalId) === 'sdk'
          ? undefined
          : currentState.resources[logicalId]?.provisionedBy,
      previousProperties: currentState.resources[logicalId]?.properties,
    }));
  const preflightInput = {
    registry: engine.providerRegistry,
    conditions: engine.noEchoRun.noEchoConditions,
    allowedUnsupportedProperties:
      engine.providerRegistry.getAllowedUnsupportedProperties?.() ?? new Set<string>(),
  };
  for (const step of TEMPLATE_PREFLIGHT_STEPS) {
    await step.run(resourcesForPropertyCheck, preflightInput);
    if (step.id === 'resource-types') {
      engine.logger.debug(`All resource types validated`);
      warnEmulatorCcNoopTypes();
    }
  }
  engine.logger.debug(`All resource properties validated`);

  const dag = engine.dagBuilder.buildGraph(effectiveTemplate, graphSource);
  const executionLevels = engine.dagBuilder.getExecutionLevels(dag);
  engine.logger.debug(safeMsg`Dependency graph: ${executionLevels.length} execution levels`);
  return { dag, executionLevels };
}
