import type { ListTargetsCommandOutput } from '@aws-sdk/client-vpc-lattice';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { isPlainObject } from '../cc-patch-model.js';

const TARGET_GROUP_TYPE = 'AWS::VpcLattice::TargetGroup';
export const LATTICE_TARGETS_KEY = 'Targets';

type Model = Record<string, unknown>;

const keyOf = (id: unknown, port: unknown): string => JSON.stringify([id ?? null, port ?? null]);

export function listsLatticeTargets(resourceType: string, model: Readonly<Model>): boolean {
  const targets = model[LATTICE_TARGETS_KEY];
  return resourceType === TARGET_GROUP_TYPE && Array.isArray(targets) && targets.length > 0;
}

/**
 * Cloud Control lists a deregistered target until its connections drained. For comparisons only:
 * a patch must be built against the list Cloud Control itself holds.
 */
export async function withoutDrainingTargets(
  resourceType: string,
  physicalId: string,
  model: Model,
  region: () => Promise<string | undefined>,
  debug: (message: string) => void
): Promise<Model> {
  if (!listsLatticeTargets(resourceType, model)) return model;
  let draining: Set<string>;
  try {
    draining = await drainingTargets(physicalId, await region());
  } catch (error) {
    debug(
      `Could not read the target states of a target group: ${describeAwsFailure(error).detail}`
    );
    return model;
  }
  if (draining.size === 0) return model;
  const targets = (model[LATTICE_TARGETS_KEY] as unknown[]).filter(
    (target) => !isPlainObject(target) || !draining.has(keyOf(target['Id'], target['Port']))
  );
  return { ...model, [LATTICE_TARGETS_KEY]: targets };
}

async function drainingTargets(
  targetGroupIdentifier: string,
  region: string | undefined
): Promise<Set<string>> {
  const { ListTargetsCommand, VPCLatticeClient } = await import('@aws-sdk/client-vpc-lattice');
  const client = new VPCLatticeClient({ ...ambientClientDefaults(), ...(region && { region }) });
  try {
    const draining = new Set<string>();
    let nextToken: string | undefined;
    do {
      const page: ListTargetsCommandOutput = await client.send(
        new ListTargetsCommand({ targetGroupIdentifier, ...(nextToken && { nextToken }) })
      );
      for (const { id, port, status } of page.items ?? []) {
        if (status === 'DRAINING') draining.add(keyOf(id, port));
      }
      nextToken = page.nextToken;
    } while (nextToken);
    return draining;
  } finally {
    client.destroy();
  }
}
