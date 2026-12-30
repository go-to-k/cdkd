import type { DeployEngine } from '../../deploy-engine.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';
import { readsMaskAtCreateOnly } from '../../create-only-credential-reads.js';
import { buildResolverContext } from '../resolver-context.js';
import { recreateDirectionFor } from '../routing.js';
import { resolveUpdateInputs } from './resolve-inputs.js';

/**
 * An UPDATE first resolves another stack's masked output as `***`, so one with nothing to send is
 * skipped. Only one that is `needed` starts over with the values this run holds.
 */
export function heldOutputsPass(input: {
  engine: DeployEngine;
  logicalId: string;
  change: ResourceChange;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  template: CloudFormationTemplate | undefined;
  parameterValues: Record<string, unknown> | undefined;
  conditions: Record<string, boolean> | undefined;
  servesHeldOutputs: boolean;
}) {
  const { engine, logicalId, change, stateResources, stackName, template } = input;
  const { parameterValues, conditions, servesHeldOutputs } = input;
  let readsMask = false;
  const answersMask = async (node: unknown): Promise<boolean> => {
    let masked = false;
    const context = buildResolverContext(
      engine.resolverContextDeps(),
      {
        template: template!,
        resources: stateResources,
        ...(parameterValues && { parameters: parameterValues }),
        ...(conditions && { conditions }),
      },
      stackName
    );
    await engine.resolver.resolve(node, {
      ...context,
      recordedImports: [],
      recordedOutputReads: [],
      onMaskServed: () => {
        masked = true;
        return undefined;
      },
    });
    return masked;
  };
  return {
    resolve: () =>
      resolveUpdateInputs(
        engine,
        logicalId,
        change,
        stateResources,
        stackName,
        template,
        parameterValues,
        conditions,
        {
          servesHeldOutputs,
          onMaskServed: () => {
            readsMask = true;
            return undefined;
          },
        }
      ),
    readsMask: () => readsMask,
    needed: async (): Promise<boolean> =>
      !servesHeldOutputs &&
      readsMask &&
      (stateResources[logicalId]?.resourceType !== change.resourceType ||
        recreateDirectionFor(engine.options, stackName, logicalId) !== undefined ||
        !(await readsMaskAtCreateOnly({
          resourceType: change.resourceType,
          properties: change.desiredProperties,
          conditions,
          answersMask,
        }))),
  };
}
