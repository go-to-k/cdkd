import { blockDeviceMappingsDifferOnlyInDeleteOnTermination } from '../../analyzer/replacement-rules/predicates.js';
import type { UpdateContext } from '../../types/resource.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import {
  planDeleteOnTerminationFlips,
  type DeleteOnTerminationSite,
} from '../providers/ec2/instance-delete-on-termination.js';
import { refusedBeforeApplying } from '../providers/ec2/instance-support.js';
import type { UpdateLiveModel } from './update-live-read.js';

const TYPE = 'AWS::EC2::Instance';
const PATH = '/BlockDeviceMappings';

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);
const touchesMappings = (op: JsonPatchOp): boolean =>
  op.path === PATH || op.path.startsWith(`${PATH}/`);

/**
 * go-to-k/cdkd#8482, go-to-k/cdkd#8484: the `BlockDeviceMappings` ops of a
 * template-driven Cloud Control update of an `AWS::EC2::Instance` (a deploy, or
 * the rollback replay of one). `cdkd drift --revert` (`desiredFromAwsReadback`)
 * is left to #8477's arming gate.
 *
 * Measured on the handler (us-east-1, throwaway Cloud Control instances):
 *
 * - When the list it receives differs from its own read, it calls
 *   `ModifyInstanceAttribute` with the `DeleteOnTermination` of every listed
 *   device that declares one; a device declaring none gets no write. The
 *   list has write-only members, so the #809 replay re-sends it on every
 *   patch: a Tags-only deploy set a flag cleared out of band back to the
 *   template's `true` (#8482). CloudFormation's Tags-only update left it.
 * - A list lacking a member its read holds (an AMI's `SnapshotId`, the
 *   `Iops` / `Throughput` / `Encrypted` AWS filled in) is `NotUpdatable`, so
 *   the template's list fails a `DeleteOnTermination`-only change (#8484);
 *   the read's list with only the flag changed succeeds in place.
 *
 * So the list goes out only for a `DeleteOnTermination`-only change
 * (`blockDeviceMappingsDifferOnlyInDeleteOnTermination`; any other change
 * replaces before an update is reached) with a flip to write, as the SDK
 * route's `planDeleteOnTerminationFlips` decides it (its refusals included):
 * the read's mappings, the flag removed from every device and set on the
 * flipped ones only. A flag the template did not change is never written, so
 * an out-of-band clear survives. CloudFormation's flag-only update writes every
 * listed device's flag (it set a cleared root back to `true`, measured): cdkd
 * diverges there for deletion safety, as the SDK route does.
 * With no flip, the list leaves the patch: the handler keeps it.
 */
export async function withInstanceDeleteOnTerminationOps(
  patch: JsonPatchOp[],
  sides: { desired: Bag; previous: Bag },
  context: UpdateContext | undefined,
  live: UpdateLiveModel,
  site: DeleteOnTerminationSite
): Promise<JsonPatchOp[]> {
  if (site.resourceType !== TYPE || context?.desiredFromAwsReadback === true) return patch;
  if (!patch.some(touchesMappings)) return patch;
  const after = sides.desired['BlockDeviceMappings'];
  const before = sides.previous['BlockDeviceMappings'];
  if (
    !Array.isArray(after) ||
    !Array.isArray(before) ||
    !blockDeviceMappingsDifferOnlyInDeleteOnTermination(before, after)
  ) {
    // The diff replaces for such a change, so only a normalization mismatch
    // lands here; the template list goes out as before this step.
    return patch;
  }
  const rest = patch.filter((op) => !touchesMappings(op));
  const flips = planDeleteOnTerminationFlips(after, before, context, site);
  if (flips.length === 0) return rest;

  const want = new Map(flips.map((f) => [f.DeviceName, f.DeleteOnTermination]));
  const model = await live.readRequired('send the BlockDeviceMappings members it holds', true);
  const read = model?.['BlockDeviceMappings'];
  const mappings = Array.isArray(read) ? read : [];
  const unread = [...want.keys()].filter(
    (device) =>
      mappings.filter((m) => isBag(m) && m['DeviceName'] === device && isBag(m['Ebs'])).length !== 1
  );
  if (unread.length > 0) {
    throw refusedBeforeApplying(
      new ProvisioningError(
        safeMsg`${site.logicalId} (${site.resourceType}): Cloud Control's read of the instance lists no single EBS mapping for ${unread.join(', ')}, and its handler applies a DeleteOnTermination change in place only beside the members it reads, so nothing was sent. Check that the volume at each device is attached, then deploy again.`,
        site.resourceType,
        site.logicalId,
        site.physicalId
      )
    );
  }
  const value = mappings.map((m) => {
    if (!isBag(m) || !isBag(m['Ebs'])) return m;
    const ebs: Bag = { ...m['Ebs'] };
    delete ebs['DeleteOnTermination'];
    const device = m['DeviceName'];
    if (typeof device === 'string' && want.has(device))
      ebs['DeleteOnTermination'] = want.get(device);
    return { ...m, Ebs: ebs };
  });
  return [...rest, { op: 'add', path: PATH, value }];
}
