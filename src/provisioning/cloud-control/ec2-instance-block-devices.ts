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
 * The handler writes every declared DeleteOnTermination when the list differs from its read, and
 * rejects lists lacking read members (NotUpdatable).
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
