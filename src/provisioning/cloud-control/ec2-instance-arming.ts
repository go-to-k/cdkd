import { isDeepStrictEqual } from 'node:util';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { coerceCfnBoolean } from '../config-shape.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import {
  armingUnprovenBecause,
  armingWithheldReason,
} from '../providers/ec2/instance-delete-on-termination.js';
import { detectedVolumesFor, revalidateArming } from '../providers/ec2/instance-volume-identity.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { IdScrubLog } from './id-log.js';
import { applyUpdateInIdLogScope } from './update.js';

/**
 * go-to-k/cdkd#8477: the Cloud Control route's counterpart of the SDK route's
 * DeleteOnTermination identity gate (go-to-k/cdkd#8463). `true` deletes the
 * volume when the instance terminates, and the write names the device, not
 * the volume.
 *
 * MEASURED (us-east-1, 2026-12-17, a throwaway Cloud Control instance with two
 * EBS devices): an `UpdateResource` whose model changes `BlockDeviceMappings`
 * makes the handler call `ModifyInstanceAttribute` with EVERY listed device's
 * `DeleteOnTermination` as the model holds it, including devices the patch
 * did not change (a patch clearing `/dev/sdb` also set `/dev/xvda` back to
 * `true`); a listed device whose `Ebs` declares no flag gets none; a patch
 * leaving the list as the handler reads it sends no flag; `GetResource` lags
 * `ModifyInstanceAttribute` by minutes, and lists each attached volume under
 * `Volumes` as `{ Device, VolumeId }`.
 *
 * So on a `cdkd drift --revert` (`desiredFromAwsReadback`) whose sent list
 * differs from the read's, every listed EBS device the sent list sets `true`
 * is armed, changed or not, and each needs the identity proof the SDK
 * route takes (`armingUnprovenBecause`: the drift read's volume at the
 * device, on the recorded image), re-checked against EC2 immediately before
 * each update attempt (`revalidateArming`). Cloud Control cannot be asked to
 * skip one device, so an unproven one withholds the whole list: the read's
 * list is sent in its place (no `BlockDeviceMappings` op), and the result
 * reports the path withheld.
 */

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the update sends, and why its `BlockDeviceMappings` change was withheld. */
export interface CcArmingGate {
  properties: Bag;
  withheld?: string;
}

export interface CcArmingSite {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Bag;
  previousProperties: Bag;
  context: UpdateContext | undefined;
  /** The EC2 client in the Cloud Control client's region (refuses another). */
  ec2: () => Promise<EC2Client>;
  warn: (message: string) => void;
}

/**
 * The device names a sent list arms: each EBS mapping whose flag is `true` or
 * a value that reads as neither boolean (never assumed to keep the volume). An
 * absent flag is no write (measured: the handler sent no flag for a listed
 * device whose `Ebs` declared none).
 */
function armedDevices(list: readonly unknown[]): unknown[] {
  return list.flatMap((m) => {
    const ebs = isBag(m) ? m['Ebs'] : undefined;
    const flag = isBag(ebs) ? ebs['DeleteOnTermination'] : undefined;
    return flag != null && coerceCfnBoolean(flag) !== false ? [(m as Bag)['DeviceName']] : [];
  });
}

/** go-to-k/cdkd#8477: see the module comment. */
export async function ccInstanceArmingGate(site: CcArmingSite): Promise<CcArmingGate> {
  const { properties, previousProperties, context, physicalId } = site;
  if (site.resourceType !== 'AWS::EC2::Instance' || context?.desiredFromAwsReadback !== true) {
    return { properties };
  }
  const sent = properties['BlockDeviceMappings'];
  const before = previousProperties['BlockDeviceMappings'];
  // Strict: any difference the patch generator could see runs the gate. (A
  // revert hands no `unsettledProperties`, so no resend re-adds an equal list.)
  if (isDeepStrictEqual(sent, before)) return { properties };
  const devices = Array.isArray(sent) ? armedDevices(sent) : [];
  if (Array.isArray(sent) && devices.length === 0) return { properties };
  // An unnamed armed device fails `armingUnprovenBecause`'s name check.
  const named = devices.filter((d): d is string => typeof d === 'string');
  const why = !Array.isArray(sent)
    ? 'the reverted list is not a list'
    : armingUnprovenBecause(named, sent, {
        detected: detectedVolumesFor(physicalId, before),
        recordedImageId: context.revertRecordedImageId,
        readImageId: previousProperties['ImageId'],
      });
  if (why !== undefined) return withhold(site, named, why);
  const detected = detectedVolumesFor(physicalId, before)!;
  const volumes = named.map((DeviceName) => ({
    DeviceName,
    VolumeId: detected.volumes.get(DeviceName)![0]!,
  }));
  let client: EC2Client;
  try {
    client = await site.ec2();
  } catch {
    return withhold(
      site,
      named,
      'cdkd has no EC2 client in the Cloud Control region to re-read the instance'
    );
  }
  const { confirmed, reasons } = await revalidateArming(
    client,
    physicalId,
    volumes,
    context.revertRecordedImageId!
  );
  if (confirmed.size === volumes.length) return { properties };
  return withhold(
    site,
    named,
    safeMsg`the instance changed after the drift read (${reasons.join('; ')})`
  );
}

function withhold(site: CcArmingSite, devices: readonly string[], why: string): CcArmingGate {
  const withheld =
    armingWithheldReason(devices.length > 0 ? devices : ['an unnamed device'], why) +
    " Cloud Control sets every listed device's flag from the whole list, so cdkd sent no BlockDeviceMappings change: no device's DeleteOnTermination was reverted.";
  site.warn(safeMsg`${site.logicalId} (${site.resourceType}): ${withheld}`);
  const properties = { ...site.properties };
  if (site.previousProperties['BlockDeviceMappings'] === undefined) {
    delete properties['BlockDeviceMappings'];
  } else {
    properties['BlockDeviceMappings'] = site.previousProperties['BlockDeviceMappings'];
  }
  return { properties, withheld };
}

/** The update's result with the gate's withheld path added. */
function withArmingWithheld(
  result: ResourceUpdateResult,
  gate: CcArmingGate
): ResourceUpdateResult {
  if (gate.withheld === undefined) return result;
  return {
    ...result,
    withheld: [...(result.withheld ?? []), { path: 'BlockDeviceMappings', reason: gate.withheld }],
  };
}

/**
 * `CloudControlProvider.updateInIdLogScope`: {@link ccInstanceArmingGate},
 * then the update with the bag it returns. Per attempt, so a re-run update
 * (`withRetry`, go-to-k/cdkd#8098's re-send) re-reads the instance too.
 */
export async function gatedUpdateInIdLogScope(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  idLog: IdScrubLog
): Promise<ResourceUpdateResult> {
  let gate: CcArmingGate;
  try {
    gate = await ccInstanceArmingGate({
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context,
      ec2: () => this.ec2ClientInCcRegion(resourceType, logicalId, physicalId),
      warn: (message) => idLog.warn(message),
    });
  } catch (error) {
    this.handleError(error, 'UPDATE', resourceType, logicalId, physicalId);
  }
  const result = await applyUpdateInIdLogScope.call(
    this,
    logicalId,
    physicalId,
    resourceType,
    gate.properties,
    previousProperties,
    context,
    idLog
  );
  return withArmingWithheld(result, gate);
}
