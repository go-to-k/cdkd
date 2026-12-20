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
import { updateLiveModelOf } from './update-live-read.js';
import { withUndeclaredInstanceVolumesKept } from './ec2-instance-volumes.js';
import { changesInstanceStopKey, withFailedStopRestarted } from './ec2-instance-restart.js';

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
 * `true`); a listed device whose `Ebs` declares no flag gets none (the probe
 * removed it: the read held the root `true`, `add /BlockDeviceMappings` sent
 * the root without the member and `/dev/sdb` `false`, the request SUCCEEDED
 * and only `/dev/sdb` was written; the template-path removal is the separate
 * #7905 verdict, which a template change reaches and a revert never does); a patch
 * leaving the list as the handler reads it sends no flag; `GetResource` lags
 * `ModifyInstanceAttribute` by minutes, and lists each attached volume under
 * `Volumes` as `{ Device, VolumeId }`.
 *
 * And the update re-sends the list WHOLE on every non-empty patch:
 * `BlockDeviceMappings` holds write-only members (`NoDevice`, `VirtualName`),
 * so the #809 write-only replay re-adds it whether or not it changed.
 *
 * So on a `cdkd drift --revert` (`desiredFromAwsReadback`), every listed EBS
 * device the sent list sets `true` (or to a value that is neither boolean) is
 * armed, changed or not, whatever else the revert changes, and each needs the
 * identity proof the SDK route takes (`armingUnprovenBecause`: the drift
 * read's volume at the device, on the recorded image), re-checked against
 * EC2 immediately before each update attempt (`revalidateArming`). When any
 * is unproven, the list goes out with the flag left out of each armed device
 * (the handler writes none for it), so no `true` is written; the `false`
 * flags still go out, as on the SDK route, and the result reports the path
 * withheld.
 */

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the update sends, and why its `BlockDeviceMappings` change was withheld. */
interface CcArmingGate {
  properties: Bag;
  withheld?: string;
}

interface CcArmingSite {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Bag;
  previousProperties: Bag;
  context: UpdateContext | undefined;
  /** The EC2 client in the Cloud Control client's region (refuses another). */
  ec2: () => Promise<EC2Client>;
  warn: (message: string) => void;
  debug: (message: string) => void;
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
async function ccInstanceArmingGate(site: CcArmingSite): Promise<CcArmingGate> {
  const { properties, previousProperties, context, physicalId } = site;
  if (site.resourceType !== 'AWS::EC2::Instance' || context?.desiredFromAwsReadback !== true) {
    return { properties };
  }
  const sent = properties['BlockDeviceMappings'];
  const before = previousProperties['BlockDeviceMappings'];
  // No equality short-circuit: the update re-sends the list whole (see above).
  if (!Array.isArray(sent)) return { properties };
  const devices = armedDevices(sent);
  if (devices.length === 0) return { properties };
  // An unnamed armed device fails `armingUnprovenBecause`'s name check.
  const named = devices.filter((d): d is string => typeof d === 'string');
  const why = armingUnprovenBecause(named, sent, {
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
  } catch (err) {
    site.debug(
      safeMsg`${site.logicalId}: no EC2 client for the arming re-read: ${err instanceof Error ? err.message : typeof err}`
    );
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
    " Cloud Control re-sends the whole list, so cdkd sent it with no DeleteOnTermination on those devices (the handler then writes none there); the other devices' flags went out.";
  site.warn(safeMsg`${site.logicalId} (${site.resourceType}): ${withheld}`);
  const list = site.properties['BlockDeviceMappings'] as unknown[];
  const armed = new Set(armedDevices(list));
  const stripped = list.map((m) => {
    const bag = m as Bag;
    if (!isBag(m) || !isBag(bag['Ebs']) || !armed.has(bag['DeviceName'])) return m;
    const { DeleteOnTermination: _dropped, ...ebs } = bag['Ebs'];
    return { ...bag, Ebs: ebs };
  });
  return { properties: { ...site.properties, BlockDeviceMappings: stripped }, withheld };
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
 * `CloudControlProvider.updateInIdLogScope`: {@link ccInstanceArmingGate} and,
 * for an instance, {@link withUndeclaredInstanceVolumesKept} (#8705), then the
 * update with the bag they return, restarting an instance a failed update
 * stopped ({@link withFailedStopRestarted}, #8707). Per attempt, so a re-run
 * update (`withRetry`, go-to-k/cdkd#8098's re-send) re-reads the instance too.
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
    // The region refusal comes before the gate's EC2 read, as before any
    // call the update makes (it runs again inside, at no AWS cost).
    if (resourceType === 'AWS::EC2::Instance' && context?.desiredFromAwsReadback === true) {
      await this.assertRecordedRegionAgainstClient(
        'pre-update',
        context.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      );
    }
    gate = await ccInstanceArmingGate({
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context,
      ec2: () => this.ec2ClientInCcRegion(resourceType, logicalId, physicalId),
      warn: (message) => idLog.warn(message),
      debug: (message) => idLog.debug(message),
    });
    // go-to-k/cdkd#8705: the volumes the template does not declare stay listed.
    if (resourceType === 'AWS::EC2::Instance') {
      const live = updateLiveModelOf(this, { logicalId, physicalId, resourceType }, idLog);
      gate = {
        ...gate,
        properties: await withUndeclaredInstanceVolumesKept(
          gate.properties,
          previousProperties,
          live,
          context?.desiredFromAwsReadback === true
        ),
      };
    }
  } catch (error) {
    this.handleError(error, 'UPDATE', resourceType, logicalId, physicalId);
  }
  const sent = gate.properties;
  const apply = (): Promise<ResourceUpdateResult> =>
    applyUpdateInIdLogScope.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      sent,
      previousProperties,
      context,
      idLog
    );
  // go-to-k/cdkd#8707: a failed update that stopped the instance starts it again.
  const result =
    resourceType === 'AWS::EC2::Instance' && changesInstanceStopKey(sent, previousProperties)
      ? await withFailedStopRestarted(
          {
            logicalId,
            physicalId,
            ec2: () => this.ec2ClientInCcRegion(resourceType, logicalId, physicalId),
            warn: (message) => idLog.warn(message),
            debug: (message) => idLog.debug(message),
            sleep: (ms) => this.sleep(ms),
          },
          apply
        )
      : await apply();
  return withArmingWithheld(result, gate);
}
