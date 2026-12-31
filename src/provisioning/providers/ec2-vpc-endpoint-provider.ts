import {
  CreateTagsCommand,
  CreateVpcEndpointCommand,
  DeleteTagsCommand,
  DeleteVpcEndpointsCommand,
  DescribeVpcEndpointsCommand,
  ModifyVpcEndpointCommand,
  type CreateVpcEndpointCommandInput,
  type EC2Client,
  type IpAddressType,
  type ModifyVpcEndpointCommandInput,
  type VpcEndpoint,
} from '@aws-sdk/client-ec2';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import {
  describeAwsFailure,
  describeAwsStatusReason,
  verbosePointerTail,
} from '../../utils/aws-failure-text.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import {
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { waitForGoneAfterDelete } from '../delete-gone-wait.js';
import { policyContentKey } from '../policy-document-content.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import { acquireIdempotencyToken } from './idempotency-token.js';
import { isNamedError } from './ec2/common.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import {
  VPC_ENDPOINT_CREATE_ONLY,
  createOnlyChange,
  VPC_ENDPOINT_NOT_FOUND_NAMES,
  VPC_ENDPOINT_TYPE,
  endpointState,
  endpointWaitVerdict,
  readBoolean,
  readDnsOptions,
  readIdList,
  readOptionalString,
  readPolicyDocument,
  readbackVpcEndpoint,
  vpcEndpointAttributes,
  type IdListRead,
} from './ec2-vpc-endpoint/shape.js';
import { restoredPrivateDns } from './ec2-vpc-endpoint/private-dns-restore.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceProvider,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';
import {
  deadlineSleep,
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { failedReadNote, isTransientReadFailure } from '../status-read-again.js';

const READBACK_KEYS: readonly string[] = [
  'IpAddressType',
  'PolicyDocument',
  'PrivateDnsEnabled',
  'ResourceConfigurationArn',
  'RouteTableIds',
  'SecurityGroupIds',
  'ServiceName',
  'ServiceNetworkArn',
  'SubnetIds',
  'Tags',
  'VpcEndpointType',
  'VpcId',
];

const ID_LISTS = [
  ['SubnetIds', 'AddSubnetIds', 'RemoveSubnetIds'],
  ['SecurityGroupIds', 'AddSecurityGroupIds', 'RemoveSecurityGroupIds'],
  ['RouteTableIds', 'AddRouteTableIds', 'RemoveRouteTableIds'],
] as const;

/**
 * A delete waits in every mode, even --no-wait: endpoint interfaces hold subnets and security
 * groups until gone.
 */
export class EC2VPCEndpointProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::EC2::VPCEndpoint']);
  private readonly ec2Client: EC2Client;
  private logger = getLogger().child('EC2VPCEndpointProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EC2::VPCEndpoint',
      new Set([
        'VpcId',
        'ServiceName',
        'VpcEndpointType',
        'SubnetIds',
        'SecurityGroupIds',
        'RouteTableIds',
        'PolicyDocument',
        'PrivateDnsEnabled',
        'DnsOptions',
        'IpAddressType',
        'ResourceConfigurationArn',
        'ServiceNetworkArn',
        'ServiceRegion',
        'Tags',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      VPC_ENDPOINT_TYPE,
      new Set([
        ...VPC_ENDPOINT_CREATE_ONLY,
        'SubnetIds',
        'SecurityGroupIds',
        'RouteTableIds',
        'PolicyDocument',
        'PrivateDnsEnabled',
        'Tags',
      ]),
    ],
  ]);

  endpointWait = {
    pollIntervalMs: 3_000,
    timeoutMs: 900_000,
    deletePollIntervalMs: 5_000,
    deleteTimeoutMs: 900_000,
    pendingBeforeDeleteMs: 300_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  constructor() {
    this.ec2Client = getAwsClients().ec2;
  }

  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(mask(failure.summary));
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  private vpcEndpointRefusal(
    logicalId: string,
    what: string,
    physicalId?: string
  ): ProvisioningError {
    return markNonRetryable(
      new ProvisioningError(
        safeMsg`${what} for VPC endpoint ${logicalId}` +
          ` — the endpoint was not ${physicalId === undefined ? 'created' : 'updated'}`,
        VPC_ENDPOINT_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  private createInput(
    logicalId: string,
    properties: Record<string, unknown>
  ): CreateVpcEndpointCommandInput {
    const vpcId = readOptionalString(properties['VpcId']);
    if (vpcId.kind !== 'usable') throw this.vpcEndpointRefusal(logicalId, 'VpcId must be a VPC id');
    const input: CreateVpcEndpointCommandInput = { VpcId: vpcId.value };
    const strings = [
      'ServiceName',
      'VpcEndpointType',
      'IpAddressType',
      'ServiceNetworkArn',
      'ResourceConfigurationArn',
      'ServiceRegion',
    ] as const;
    for (const key of strings) {
      const read = readOptionalString(properties[key]);
      if (read.kind === 'malformed') {
        throw this.vpcEndpointRefusal(logicalId, `${key} must be a non-empty string`);
      }
      if (read.kind === 'usable') (input as unknown as Record<string, unknown>)[key] = read.value;
    }
    for (const [key] of ID_LISTS) {
      const read = readIdList(properties[key]);
      if (read.kind === 'malformed') {
        throw this.vpcEndpointRefusal(logicalId, `${key} must be a list of ids`);
      }
      if (read.kind === 'usable' && read.ids.length > 0) input[key] = read.ids;
    }
    const policy = readPolicyDocument(properties['PolicyDocument']);
    if (policy.kind === 'malformed') {
      throw this.vpcEndpointRefusal(
        logicalId,
        'PolicyDocument must be a policy object or its JSON text'
      );
    }
    if (policy.kind === 'usable') input.PolicyDocument = policy.text;
    const privateDns = readBoolean(properties['PrivateDnsEnabled']);
    if (privateDns.kind === 'malformed') {
      throw this.vpcEndpointRefusal(logicalId, 'PrivateDnsEnabled must be a boolean');
    }
    if (privateDns.kind === 'usable') {
      input.PrivateDnsEnabled = privateDns.value;
    } else if (input.VpcEndpointType === 'Interface') {
      // CloudFormation defaults PrivateDnsEnabled to false but EC2 defaults to true for AWS
      // services, so send it explicitly.
      input.PrivateDnsEnabled = false;
    }
    const dns = readDnsOptions(properties['DnsOptions']);
    if (dns.kind === 'malformed')
      throw this.vpcEndpointRefusal(logicalId, `DnsOptions ${dns.reason}`);
    if (dns.kind === 'usable') input.DnsOptions = dns.spec;
    return input;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): CreateVpcEndpointCommandInput {
    const input = this.createInput(logicalId, properties);
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    if (tags.length > 0) {
      input.TagSpecifications = [{ ResourceType: 'vpc-endpoint', Tags: tags }];
    }
    return input;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const input = this.createPreflight(logicalId, resourceType, properties, context);
    // The same token on an engine retry returns the same endpoint; release it only on success.
    const token = acquireIdempotencyToken({ scope: 'CreateVpcEndpoint', logicalId });
    input.ClientToken = token.value;

    this.logger.debug(safeMsg`Creating VPC endpoint ${logicalId}`);
    let endpointId: string | undefined;
    try {
      const response = await this.ec2Client.send(new CreateVpcEndpointCommand(input));
      endpointId = response.VpcEndpoint?.VpcEndpointId;
      if (!endpointId) {
        throw new ProvisioningError(
          safeMsg`CreateVpcEndpoint returned no VpcEndpointId for VPC endpoint ${logicalId}`,
          resourceType,
          logicalId
        );
      }
      reportCreatedResource(logicalId, resourceType, endpointId);
      let endpoint = response.VpcEndpoint;
      if (process.env['CDKD_NO_WAIT'] === 'true') {
        this.logger.debug(
          safeMsg`VPC endpoint ${endpointId} created (skipping the available wait per --no-wait)`
        );
        const id = endpointId;
        deferReadiness(logicalId, resourceType, id, (signal) =>
          this.waitForSettled(id, logicalId, mask, signal)
        );
      } else {
        endpoint = await this.waitForSettled(endpointId, logicalId, mask);
      }
      token.release();
      return {
        physicalId: endpointId,
        attributes: vpcEndpointAttributes(endpoint, endpointId, true),
      };
    } catch (error) {
      let thrown: unknown = error;
      if (!isInterruptedWaitError(error) && !(error instanceof ProvisioningError)) {
        const cause = error instanceof Error ? error : undefined;
        thrown = this.wrapCaughtError(
          mask,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to create VPC endpoint ${logicalId}: ${text}`,
              resourceType,
              logicalId,
              endpointId,
              cause
            )
        );
      }
      if (endpointId !== undefined) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, endpointId);
      }
      throw thrown;
    }
  }

  private async describe(endpointId: string): Promise<VpcEndpoint | undefined> {
    try {
      const response = await this.ec2Client.send(
        new DescribeVpcEndpointsCommand({ VpcEndpointIds: [endpointId] })
      );
      return response.VpcEndpoints?.find((e) => e.VpcEndpointId === endpointId);
    } catch (error) {
      if (isNamedError(error, VPC_ENDPOINT_NOT_FOUND_NAMES)) return undefined;
      throw error;
    }
  }

  /**
   * The first read is one interval in: right after ModifyVpcEndpoint it can still report the old
   * `available`.
   */
  private async waitForSettled(
    endpointId: string,
    logicalId: string,
    mask: MaskerFn,
    signal?: AbortSignal
  ): Promise<VpcEndpoint> {
    const { pollIntervalMs, timeoutMs } = this.endpointWait;
    const sleep = (ms: number): Promise<void> =>
      abortableSleep(this.endpointWait.sleep, ms, signal);
    const deadline = Date.now() + halfTimeoutWaitCapMs(VPC_ENDPOINT_TYPE, timeoutMs);
    const watch = startInterruptWatch(`VPC endpoint ${logicalId} available wait`);
    let last: VpcEndpoint | undefined;
    let unanswered: unknown;
    try {
      for (;;) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await sleep(pollIntervalMs);
        try {
          last = await this.describe(endpointId);
          unanswered = undefined;
        } catch (error) {
          if (!isTransientReadFailure(error)) throw error;
          unanswered = error;
          this.logger.debug(
            mask(
              `VPC endpoint ${endpointId}: not readable yet (${describeAwsFailure(error).summary})`
            )
          );
        }
        const verdict = endpointWaitVerdict(last);
        if (verdict === 'settled' && last !== undefined) return last;
        if (verdict === 'failed') {
          const reason = describeAwsStatusReason(
            { code: last?.LastError?.Code, message: last?.LastError?.Message },
            ''
          );
          if (reason.redacted) {
            this.logger.debug(mask(`VPC endpoint ${endpointId} LastError: ${reason.detail}`));
          }
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`VPC endpoint ${logicalId} (${endpointId}) is ${endpointState(last) ?? 'unknown'}, so it will not become available` +
                (reason.redacted
                  ? `. ${reason.summary}`
                  : last?.LastError?.Code
                    ? safeMsg` (LastError ${last.LastError.Code})`
                    : ''),
              VPC_ENDPOINT_TYPE,
              logicalId,
              endpointId
            )
          );
        }
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`VPC endpoint ${logicalId} (${endpointId}) was still ${endpointState(last) ?? 'unreadable'} when its available wait ran out${failedReadNote(unanswered)}`,
              VPC_ENDPOINT_TYPE,
              logicalId,
              endpointId
            )
          );
        }
      }
    } finally {
      watch.dispose();
    }
  }

  /**
   * AWS can keep the private DNS name of an endpoint deleted while `pending` for many minutes after
   * the endpoint is gone, and refuses the next endpoint that asks for it. Best effort.
   */
  private async waitWhilePendingPrivateDns(
    endpointId: string,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    const watch = startInterruptWatch(`VPC endpoint ${logicalId} pending wait`);
    const giveUpAt = Date.now() + this.endpointWait.pendingBeforeDeleteMs;
    const stopIfAsked = (): void => {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      throwIfDeadlineExpired();
    };
    const isHeldPending = async (): Promise<boolean> => {
      try {
        const endpoint = await this.describe(endpointId);
        return endpointState(endpoint) === 'pending' && endpoint?.PrivateDnsEnabled === true;
      } catch (error) {
        rethrowIfDeadlineStopped(error);
        this.logger.debug(
          mask(
            `VPC endpoint ${endpointId}: not readable before its delete (${describeAwsFailure(error).summary})`
          )
        );
        return false;
      }
    };
    try {
      while (Date.now() < giveUpAt && (await isHeldPending())) {
        stopIfAsked();
        await this.endpointWait.sleep(this.endpointWait.pollIntervalMs);
      }
      stopIfAsked();
    } finally {
      watch.dispose();
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.ec2Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    // Create-only changes reach update() only via drift --revert: refuse them. An absent
    // VpcEndpointType means Gateway.
    const changedCreateOnly = createOnlyChange(properties, previousProperties);
    if (changedCreateOnly !== undefined) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${changedCreateOnly} cannot change in place; re-deploy with ${deployReplaceCommand()}`
      );
    }
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    const kept: string[] = [];
    const unusable = (key: string, what: string): void => {
      if (!stateBorne) throw this.vpcEndpointRefusal(logicalId, `${key} ${what}`, physicalId);
      this.logger.warn(
        safeMsg`VPC endpoint ${logicalId}: the recorded ${key} ${what}; it was left as it is`
      );
      kept.push(key);
    };

    const modify: ModifyVpcEndpointCommandInput = { VpcEndpointId: physicalId };
    let modifying = false;

    try {
      let live: VpcEndpoint | undefined;
      const liveRead = async (): Promise<VpcEndpoint | undefined> =>
        (live ??= await this.describe(physicalId));
      for (const [key, addKey, removeKey] of ID_LISTS) {
        const desired = readIdList(properties[key]);
        // A malformed list read as empty would remove every id, so refuse it on every path.
        if (desired.kind === 'malformed') {
          throw this.vpcEndpointRefusal(logicalId, `${key} must be a list of ids`, physicalId);
        }
        let recorded: IdListRead = readIdList(previousProperties[key]);
        if (recorded.kind === 'malformed') {
          const endpoint = await liveRead();
          const liveIds =
            key === 'SecurityGroupIds'
              ? (endpoint?.Groups ?? []).flatMap((g) => (g.GroupId ? [g.GroupId] : []))
              : ((key === 'SubnetIds' ? endpoint?.SubnetIds : endpoint?.RouteTableIds) ?? []);
          recorded = { kind: 'usable', ids: liveIds };
        }
        const want = desired.kind === 'usable' ? desired.ids : [];
        const have = recorded.kind === 'usable' ? recorded.ids : [];
        const add = want.filter((id) => !have.includes(id));
        const remove = have.filter((id) => !want.includes(id));
        if (add.length > 0) modify[addKey] = add;
        if (remove.length > 0) modify[removeKey] = remove;
        if (add.length > 0 || remove.length > 0) modifying = true;
      }

      const policy = readPolicyDocument(properties['PolicyDocument']);
      const previousPolicy = readPolicyDocument(previousProperties['PolicyDocument']);
      if (policy.kind === 'malformed') {
        unusable('PolicyDocument', 'is not a policy object or its JSON text');
      } else if (policy.kind === 'usable') {
        if (
          previousPolicy.kind !== 'usable' ||
          policyContentKey(policy.text) !== policyContentKey(previousPolicy.text)
        ) {
          modify.PolicyDocument = policy.text;
          modifying = true;
        }
      } else if (previousPolicy.kind !== 'absent') {
        modify.ResetPolicy = true;
        modifying = true;
      }

      const privateDns = readBoolean(properties['PrivateDnsEnabled']);
      const previousPrivateDns = readBoolean(previousProperties['PrivateDnsEnabled']);
      if (privateDns.kind === 'malformed') {
        unusable('PrivateDnsEnabled', 'is not a boolean');
      } else if (privateDns.kind === 'usable') {
        const had =
          previousPrivateDns.kind === 'usable'
            ? previousPrivateDns.value
            : (await liveRead())?.PrivateDnsEnabled;
        if (privateDns.value !== had) {
          modify.PrivateDnsEnabled = privateDns.value;
          modifying = true;
        }
      } else {
        // CloudFormation keeps the live PrivateDnsEnabled on removal; only a rollback revert
        // restores the earlier reading.
        const restored = restoredPrivateDns(
          previousProperties,
          context?.replayingState === true
            ? { restoredObservedProperties: context.restoredObservedProperties }
            : undefined,
          (message) => this.logger.warn(message),
          logicalId
        );
        if (restored !== undefined) {
          modify.PrivateDnsEnabled = restored;
          modifying = true;
        }
      }

      const ipAddressType = readOptionalString(properties['IpAddressType']);
      if (ipAddressType.kind === 'malformed') {
        unusable('IpAddressType', 'is not a non-empty string');
      } else if (
        ipAddressType.kind === 'usable' &&
        ipAddressType.value !== previousProperties['IpAddressType']
      ) {
        modify.IpAddressType = ipAddressType.value as IpAddressType;
        modifying = true;
      }

      const dns = readDnsOptions(properties['DnsOptions']);
      if (dns.kind === 'malformed') {
        unusable('DnsOptions', dns.reason);
      } else if (
        dns.kind === 'usable' &&
        JSON.stringify(properties['DnsOptions']) !==
          JSON.stringify(previousProperties['DnsOptions'])
      ) {
        modify.DnsOptions = dns.spec;
        modifying = true;
      }

      // EC2 accepts an id added back while the endpoint still applies its removal, then drops it.
      const adds = ID_LISTS.some(([, addKey]) => modify[addKey] !== undefined);
      if (adds && endpointWaitVerdict(await liveRead()) === 'pending') {
        await this.waitForSettled(physicalId, logicalId, mask);
      }
      if (adds) {
        throwIfDeadlineExpired();
        const watch = startInterruptWatch(`VPC endpoint ${logicalId} update`);
        try {
          if (watch.isInterrupted()) throw watch.onInterrupted();
        } finally {
          watch.dispose();
        }
      }
      if (modifying) {
        await this.ec2Client.send(new ModifyVpcEndpointCommand(modify));
      }

      const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
      const planWarning = tagPlanWarning(plan, resourceType, physicalId);
      if (planWarning !== undefined) this.logger.warn(planWarning);
      if (plan.remove.length > 0) {
        await this.ec2Client.send(
          new DeleteTagsCommand({
            Resources: [physicalId],
            Tags: plan.remove.map((Key) => ({ Key })),
          })
        );
      }
      if (plan.set.size > 0) {
        await this.ec2Client.send(
          new CreateTagsCommand({
            Resources: [physicalId],
            Tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
          })
        );
      }

      const noWait = process.env['CDKD_NO_WAIT'] === 'true';
      const endpoint =
        modifying && !noWait
          ? await this.waitForSettled(physicalId, logicalId, mask)
          : await this.describe(physicalId);
      if (modifying && noWait) {
        deferReadiness(logicalId, resourceType, physicalId, (signal) =>
          this.waitForSettled(physicalId, logicalId, mask, signal)
        );
      }
      // Under --no-wait this read can still show the pre-modify `available` and old interfaces, so
      // never record it as settled.
      const settled = !(modifying && noWait) && endpointWaitVerdict(endpoint) === 'settled';

      let effectiveProperties: Record<string, unknown> | undefined;
      if (kept.length > 0) {
        effectiveProperties = { ...properties };
        for (const key of kept) {
          if (previousProperties[key] === undefined) delete effectiveProperties[key];
          else effectiveProperties[key] = structuredClone(previousProperties[key]);
        }
      }
      return {
        physicalId,
        wasReplaced: false,
        attributes: vpcEndpointAttributes(endpoint, physicalId, settled),
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      if (isInterruptedWaitError(error) || error instanceof ProvisioningError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update VPC endpoint ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const alreadyGone = async (): Promise<void> => {
      assertRegionMatch(
        await this.ec2Client.config.region(),
        context?.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      );
      this.logger.debug(mask(`VPC endpoint ${physicalId} does not exist, skipping deletion`));
    };
    if (context?.failedCreateOrphan === true) {
      await this.waitWhilePendingPrivateDns(physicalId, logicalId, mask);
    }
    let response;
    try {
      response = await this.ec2Client.send(
        new DeleteVpcEndpointsCommand({ VpcEndpointIds: [physicalId] })
      );
    } catch (error) {
      if (isNamedError(error, VPC_ENDPOINT_NOT_FOUND_NAMES)) return alreadyGone();
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete VPC endpoint ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
    // Refusals arrive as Unsuccessful items, not exceptions; the message can name the account, so
    // only the code reaches the error.
    const refused =
      response.Unsuccessful?.find((u) => u.ResourceId === physicalId) ?? response.Unsuccessful?.[0];
    if (refused !== undefined) {
      const code = refused.Error?.Code;
      if (code !== undefined && VPC_ENDPOINT_NOT_FOUND_NAMES.has(code)) return alreadyGone();
      if (refused.Error?.Message) {
        this.logger.debug(
          mask(`DeleteVpcEndpoints refused ${physicalId}: ${refused.Error.Message}`)
        );
      }
      const thrown = markNonRetryable(
        new ProvisioningError(
          safeMsg`Failed to delete VPC endpoint ${logicalId}: DeleteVpcEndpoints refused it (${code ?? 'no error code'}).` +
            verbosePointerTail(),
          resourceType,
          logicalId,
          physicalId
        )
      );
      throw code?.includes('NotFound') === true ? markNotGone(thrown) : thrown;
    }

    let lastError: VpcEndpoint['LastError'];
    await waitForGoneAfterDelete({
      what: `VPC endpoint ${physicalId}`,
      resourceType,
      describe: async () => {
        const endpoint = await this.describe(physicalId);
        lastError = endpoint?.LastError;
        const state = endpointState(endpoint);
        if (endpoint === undefined || state === 'deleted') return undefined;
        return state ?? 'unknown';
      },
      consequence:
        'AWS finishes the delete on its side; until it does, its network interfaces keep its subnets and security groups from being deleted.',
      failedStatus: (status) => {
        if (status !== 'failed') return undefined;
        const reason = describeAwsStatusReason(
          { code: lastError?.Code, message: lastError?.Message },
          ''
        );
        if (reason.redacted) {
          this.logger.debug(mask(`VPC endpoint ${physicalId} LastError: ${reason.detail}`));
        }
        return markNonRetryable(
          new ProvisioningError(
            safeMsg`VPC endpoint ${logicalId} (${physicalId}) entered the failed state while deleting.` +
              (reason.redacted
                ? ` ${reason.summary}`
                : lastError?.Code
                  ? safeMsg` (LastError ${lastError.Code})`
                  : verbosePointerTail()),
            resourceType,
            logicalId,
            physicalId
          )
        );
      },
      logger: this.logger,
      pollIntervalMs: this.endpointWait.deletePollIntervalMs,
      maxWaitMs: halfTimeoutWaitCapMs(resourceType, this.endpointWait.deleteTimeoutMs),
      sleep: this.endpointWait.sleep,
    });
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string,
    _logicalId: string
  ): Promise<unknown> {
    if (attributeName === 'Id') return physicalId;
    const endpoint = await this.describe(physicalId);
    if (endpoint === undefined) return undefined;
    return vpcEndpointAttributes(endpoint, physicalId, true)[attributeName];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const endpoint = await this.describe(physicalId);
    const state = endpointState(endpoint);
    if (endpoint === undefined || state === 'deleted' || state === 'deleting') {
      return RESOURCE_NOT_FOUND;
    }
    return readbackVpcEndpoint(endpoint, properties);
  }

  /** `deleted` is terminal (EC2 lists it for a while); `deleting` still exists. */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::EC2::VPCEndpoint' || !/^vpce-[0-9a-f]+$/.test(physicalId)) {
      return undefined;
    }
    return readAbsenceInRegion(
      this.ec2Client,
      context.expectedRegion,
      async () => {
        const r = await this.ec2Client.send(
          new DescribeVpcEndpointsCommand({ VpcEndpointIds: [physicalId] })
        );
        const listed = r.VpcEndpoints;
        if (listed === undefined) return undefined;
        if (listed.length === 0) return true;
        const endpoint = listed.length === 1 ? listed[0] : undefined;
        if (endpoint?.VpcEndpointId !== physicalId) return undefined;
        return endpointState(endpoint) === 'deleted';
      },
      (e) => isNamedError(e, VPC_ENDPOINT_NOT_FOUND_NAMES)
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    const endpoint = await this.describe(input.knownPhysicalId);
    const state = endpointState(endpoint);
    if (endpoint === undefined || state === 'deleted' || state === 'deleting') return null;
    return {
      physicalId: input.knownPhysicalId,
      attributes: vpcEndpointAttributes(
        endpoint,
        input.knownPhysicalId,
        endpointWaitVerdict(endpoint) === 'settled'
      ),
    };
  }
}
