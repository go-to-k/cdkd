import { safeMsg } from '../../../utils/display-safe.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { TEMPLATE_PREFLIGHT_STEPS } from './template-preflight.js';
import {
  emulatorCcRouteWarnings,
  type EmulatorRoute,
} from '../../../provisioning/emulator-cc-noop-types.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';

/**
 * Steps 3 to 4 of a deploy: type and property validation, then the dependency
 * graph (moved from `deploy-flow.ts`).
 */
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
  // go-to-k/cdkd#8351: AWS Emulator's Cloud Control stores some types
  // without creating them, so the deploy would report resources the emulator
  // does not hold. Warn, not refuse: a stack whose emulator test never reads
  // them still deploys. No AWS call, and nothing at all on real AWS.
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
        return null; // An unroutable type is refused elsewhere, not warned about here.
      }
    })) {
      engine.logger.warn(line);
    }
  };

  // 3.5. Report top-level resource property routing decisions
  // (#614). For each resource using an SDK-unwired top-level property,
  // info-log that cdkd is auto-routing it via Cloud Control (which
  // forwards the full property map). For each resource explicitly
  // opted out via `--allow-unsupported-properties Type:Prop`, warn
  // that the property is left unwritten. Neither of those throws —
  // the legacy PR #608 fail-fast was reversed by #614 to a default-on
  // auto-route — but this step CAN still refuse, and the comment said
  // it could not until issue #3028. An SDK-unwired key on a type the Cloud Control
  // route cannot serve (`hasNoCloudControlHandlers`, or a provider declaring
  // `disableCcApiFallback`) has nowhere to be auto-routed, so
  // `ProviderRegistry.reportSdkUnwiredDecisions` throws rather than
  // letting the route fail later with an opaque error. That refusal
  // lands HERE — ahead of the DAG at step 4 and the diff at step 5 —
  // so the deploy ends having provisioned nothing. Skips
  // AWS::CDK::Metadata (filtered by the same predicate as the type
  // set).
  const resourcesForPropertyCheck = Object.entries(effectiveTemplate.Resources || {})
    .filter(([, r]) => r.Type !== 'AWS::CDK::Metadata')
    .map(([logicalId, r]) => ({
      logicalId,
      resourceType: r.Type,
      properties: r.Properties,
      // Thread the state-recorded routing layer so already-sticky CC
      // resources demote the info-log to debug (avoids "routing via
      // Cloud Control API" repeated on every redeploy).
      provisionedBy: currentState.resources[logicalId]?.provisionedBy,
      // The baseline an unrecognized property is compared against, so the
      // routing lines describe the route `getProviderFor` takes (#3713).
      previousProperties: currentState.resources[logicalId]?.properties,
    }));
  // This deploy's evaluated condition values, recorded by `deploy-flow.ts`
  // before this step (the update paths read the same field): the top-level
  // `required` check decides an `Fn::If` that may select `AWS::NoValue` with
  // them (#7571).
  //
  // 3. The template pre-flight, one ordered list `cdkd diff` previews too
  // (go-to-k/cdkd#8796): resource types (each has a provider), undeclared
  // properties, the CloudFormation-ignored keys, the property checks
  // (`RESOURCE_PROPERTY_CHECKS`, 3.5 above) and scalar types.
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

  // 4. Build dependency graph
  const dag = engine.dagBuilder.buildGraph(effectiveTemplate, graphSource);
  const executionLevels = engine.dagBuilder.getExecutionLevels(dag);
  engine.logger.debug(safeMsg`Dependency graph: ${executionLevels.length} execution levels`);
  return { dag, executionLevels };
}
