import type { ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { UpdateLiveModel } from './update-live-read.js';
import {
  CLASSIC_ELB_RESOURCE_TYPE,
  prepareClassicElbUpdate,
  type ClassicElbPolicyClient,
  type ClassicElbUpdateFinish,
  type PatchOp,
} from './elb-classic-policy-detach.js';
import {
  switchLakeFormationOffServiceLinkedRole,
  type LakeFormationRoleSwitchInput,
} from './lakeformation-role-switch.js';
import { applyProvisionedProductTags } from './sc-provisioned-product-tags.js';
import { isResourceDeadlineStop, runSwap } from '../../deployment/resource-deadline.js';
import { isInterruptedWaitError } from '../interrupt-watch.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';

/**
 * The type-specific steps around `update()`'s Cloud Control send, in order:
 * the Classic ELB detach and patch rewrite (go-to-k/cdkd#8080, #8138), then the
 * Lake Formation re-registration (go-to-k/cdkd#7121), whose create's event,
 * when it ran, takes the update's place; otherwise `send`. Once it succeeded,
 * the Classic ELB listener re-attach (go-to-k/cdkd#8138) and the Service
 * Catalog provisioned product's `Tags` (go-to-k/cdkd#8180). A failed update
 * re-attaches nothing: the handler's partial writes stay, as before, and
 * `cdkd rollback --revert-failed` replays the previous side through these same
 * steps.
 *
 * go-to-k/cdkd#8837: once a detach went out, the listeners hold less than
 * either side wants until the update and the re-attach ran, so the whole
 * transaction runs as one swap: the update then goes out past the deadline,
 * and a detach that failed part way, a Ctrl-C before the update, or an update
 * AWS refused (its handler reported, rather than cdkd losing sight of it), puts
 * back what the detaches took off instead.
 */
export async function runUpdateSteps(
  provider: CloudControlProvider,
  input: LakeFormationRoleSwitchInput & {
    desiredFromAwsReadback?: boolean | undefined;
    previousPoliciesReadBack?: readonly Record<string, unknown>[] | undefined;
    classicElbAttachedPorts?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    replaying?: boolean | undefined;
    markAttempted?: ((path: string, items: readonly string[]) => void) | undefined;
    stickinessSentBefore?: ReadonlySet<string> | undefined;
    patch?: PatchOp[] | undefined;
    live?: UpdateLiveModel | undefined;
    /**
     * Collects the top-level paths a step left unapplied in AWS
     * (go-to-k/cdkd#8180's refused Tags), which the caller records as unapplied.
     */
    stepUnapplied?: string[][] | undefined;
  },
  send: () => Promise<ProgressEvent | undefined>,
  buildClient?: (regionOf: () => Promise<string | undefined>) => Promise<ClassicElbPolicyClient>
): Promise<ProgressEvent | undefined> {
  let elb: ClassicElbUpdateFinish | undefined;
  let reattaching = false;
  const update = async (): Promise<ProgressEvent | undefined> => {
    const event =
      (await switchLakeFormationOffServiceLinkedRole(provider, input)) ?? (await send());
    reattaching = true;
    await elb?.reattach();
    return event;
  };
  try {
    let event: ProgressEvent | undefined;
    if (input.resourceType !== CLASSIC_ELB_RESOURCE_TYPE) {
      event = await update();
    } else {
      let wrote = false;
      let updateStarted = false;
      await runSwap({
        what: `Classic ELB ${input.logicalId} update`,
        first: async (accepted) => {
          elb = await prepareClassicElbUpdate(
            provider,
            {
              ...input,
              onWrite: () => {
                wrote = true;
                accepted();
              },
            },
            buildClient
          );
        },
        second: async () => {
          if (!wrote) return;
          updateStarted = true;
          event = await update();
        },
        recover: async (error) => {
          // An update still running (cdkd lost sight of it) may yet apply.
          const verdictless =
            isWaitAbandonedError(error) ||
            isResourceDeadlineStop(error) ||
            isInterruptedWaitError(error);
          if (updateStarted && (reattaching || verdictless)) return;
          try {
            await elb?.restoreDetached();
          } catch (restoreError) {
            if (!updateStarted) throw restoreError;
            // The refused update's own error is what propagates.
            input.log.warn(
              `${input.logicalId}: the update was refused and putting back the detached Classic ELB policies failed too; re-run the deploy to attach them again`
            );
          }
        },
      });
      // No detach went out: the update is ordinary forward work.
      if (!wrote) event = await update();
    }
    await applyProvisionedProductTags(provider, {
      ...input,
      reportUnapplied: (path) => input.stepUnapplied?.push(path),
    });
    return event;
  } finally {
    elb?.destroy();
  }
}
