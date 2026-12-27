/**
 * `cdkd diff` reads a `destroyUnsettled` marker's suspects in AWS as the deploy does, so a record
 * of a resource an interrupted destroy, deploy or rollback deleted previews as a create, and
 * `--fail-on` reads that answer. Nothing is saved.
 */
import {
  type DestroyUnsettledDeps,
  reconcileDestroyUnsettled,
} from '../../../deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { destroySuspectsOf } from '../../../state/destroy-unsettled.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { CdkdError } from '../../../utils/error-handler.js';

/** Drops each suspect record AWS reports gone from `state`; the deploy's refusal text, if any. */
export type UnsettledSuspectReader = (
  stackName: string,
  region: string,
  state: StackState,
  template: CloudFormationTemplate
) => Promise<string | undefined>;

export function unsettledSuspectReader(deps: {
  registryFor: (region: string) => DestroyUnsettledDeps['providerRegistry'];
  inRegion: <T>(region: string, read: () => Promise<T>) => Promise<T>;
  stateBackend: Pick<S3StateBackend, 'getState'>;
  logger: { debug(message: string): void; warn(message: string): void };
}): UnsettledSuspectReader {
  return async (stackName, region, state, template) => {
    if (destroySuspectsOf(state) === undefined) return undefined;
    try {
      await deps.inRegion(region, () =>
        reconcileDestroyUnsettled(
          {
            providerRegistry: deps.registryFor(region),
            // A nested child's marker only: an unreadable record reads as unreadable.
            childState: async (child) =>
              (await deps.stateBackend.getState(child, region, { readOnly: true }))?.state ?? null,
            // Its info line says the deploy re-creates the resource; the preview shows the create.
            logger: {
              info: (message) => deps.logger.debug(message),
              warn: (message) => deps.logger.warn(message),
            },
          },
          stackName,
          state,
          new Set(Object.keys(template.Resources ?? {}))
        )
      );
      return undefined;
    } catch (error) {
      if (error instanceof CdkdError && error.code === 'DEPLOY_DESTROY_UNSETTLED_UNREADABLE') {
        return error.message;
      }
      throw error;
    }
  };
}
