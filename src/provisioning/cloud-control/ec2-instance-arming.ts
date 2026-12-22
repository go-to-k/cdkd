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
import { inlineChildHolds } from '../inline-parent-holders.js';
import { changesInstanceStopKey, withFailedStopRestarted } from './ec2-instance-restart.js';

/**
 * The handler re-sends BlockDeviceMappings whole, so a revert re-writes every listed
 * DeleteOnTermination; unproven `true` flags must be left out.
 */

type Bag = Record<string, unknown>;

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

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
  ec2: () => Promise<EC2Client>;
  warn: (message: string) => void;
  debug: (message: string) => void;
}

/**
 * An absent flag is no write; a non-boolean value counts as armed (never assume the volume is
 * kept).
 */
function armedDevices(list: readonly unknown[]): unknown[] {
  return list.flatMap((m) => {
    const ebs = isBag(m) ? m['Ebs'] : undefined;
    const flag = isBag(ebs) ? ebs['DeleteOnTermination'] : undefined;
    return flag != null && coerceCfnBoolean(flag) !== false ? [(m as Bag)['DeviceName']] : [];
  });
}

async function ccInstanceArmingGate(site: CcArmingSite): Promise<CcArmingGate> {
  const { properties, previousProperties, context, physicalId } = site;
  if (site.resourceType !== 'AWS::EC2::Instance' || context?.desiredFromAwsReadback !== true) {
    return { properties };
  }
  const sent = properties['BlockDeviceMappings'];
  const before = previousProperties['BlockDeviceMappings'];
  // No equality short-circuit: the update re-sends the list whole even when unchanged.
  if (!Array.isArray(sent)) return { properties };
  const devices = armedDevices(sent);
  if (devices.length === 0) return { properties };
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

/** Gate per attempt, so a re-run update (`withRetry`) re-reads the instance. */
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
    // Check the region before the gate's EC2 read.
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
    if (resourceType === 'AWS::EC2::Instance') {
      const live = updateLiveModelOf(this, { logicalId, physicalId, resourceType }, idLog);
      gate = {
        ...gate,
        properties: await withUndeclaredInstanceVolumesKept(
          gate.properties,
          previousProperties,
          live,
          context?.desiredFromAwsReadback === true,
          (volumeId) =>
            inlineChildHolds('AWS::EC2::VolumeAttachment', logicalId, physicalId, {
              VolumeId: volumeId,
            }).some(({ kind }) => kind === 'held')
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
