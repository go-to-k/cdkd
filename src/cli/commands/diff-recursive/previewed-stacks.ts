import { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { AssemblyStack } from '../../../synthesis/assembly-reader.js';
import type { AwsClients } from '../../../utils/aws-clients.js';
import { getLogger } from '../../../utils/logger.js';
import { stackRegionResolver, type EffectiveRegion } from '../../region-options.js';
import { selectDeployStacks } from '../deploy/cfn-managed-dependencies.js';
import { withDependencyStacks } from '../deploy/dependency-closure.js';
import type { StackTreeOptions } from './stack-trees.js';

/** The stacks `cdkd deploy` runs for the same selection and flags. */
export async function stacksTheDeployRuns(input: {
  selected: AssemblyStack[];
  allStacks: AssemblyStack[];
  options: StackTreeOptions;
  effectiveRegion: EffectiveRegion;
  awsClients: AwsClients;
  stateBucket: () => Promise<string>;
  onIncluded?: (dependency: AssemblyStack, requiredBy: AssemblyStack) => void;
}): Promise<AssemblyStack[]> {
  const { selected, allStacks, options, effectiveRegion } = input;
  if (options.exclusively === true) return selected;
  if (withDependencyStacks(selected, allStacks).length === selected.length) return selected;
  const stateBackend = new S3StateBackend(
    input.awsClients.s3,
    { bucket: await input.stateBucket(), prefix: options.statePrefix },
    { region: effectiveRegion.region, ...(options.profile && { profile: options.profile }) }
  );
  const { stacks } = await selectDeployStacks({
    selected,
    allStacks,
    stateBackend,
    regionFor: stackRegionResolver({
      effective: effectiveRegion,
      probe: stateBackend,
      // The tree reader resolves the same regions and announces them.
      logger: { info: () => undefined, debug: () => undefined },
      siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
    }),
    cfnFallback: options.cfnFallback !== false,
    profile: options.profile,
    logger: getLogger(),
    ...(input.onIncluded && { onIncluded: input.onIncluded }),
  });
  return stacks;
}
