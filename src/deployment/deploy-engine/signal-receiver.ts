/**
 * The receiver stack is named exactly as the cdkd stack; never touch a same-named stack lacking
 * both the receiver tag and description.
 */

import {
  CancelUpdateStackCommand,
  ContinueUpdateRollbackCommand,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  DescribeStackResourceCommand,
  DescribeStacksCommand,
  GetTemplateCommand,
  UpdateStackCommand,
  type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { bootstrapCallsByResource } from './signal-receiver/bootstrap-calls.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

export {
  bootstrapCallsByResource,
  parseBootstrapCall,
  type BootstrapCalls,
} from './signal-receiver/bootstrap-calls.js';

export const RECEIVER_TAG_KEY = 'cdkd:signal-receiver';
export const RECEIVER_DESCRIPTION =
  'cdkd signal receiver: answers cfn-signal / cfn-init for the cdkd stack of the same name (do not edit)';
const ANCHOR_ID = 'CdkdSignalReceiverAnchor';

const MAX_SIGNAL_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const DEFAULT_SIGNAL_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 5000;
const MAX_TEMPLATE_BODY_BYTES = 51_200;
const SETTLE_WAIT_MS = 10 * 60 * 1000;

export interface SignalCandidate {
  count: number;
  timeoutMs: number;
  hasInitMetadata: boolean;
  rollingPauseMs?: number;
}

export interface ReceiverLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export function isoDurationMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value.trim());
  if (match === null || (match[1] ?? match[2] ?? match[3]) === undefined) return undefined;
  return (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
}

export function signalCandidateOf(resource: unknown): SignalCandidate | undefined {
  if (resource === null || typeof resource !== 'object') return undefined;
  const r = resource as { CreationPolicy?: unknown; Metadata?: unknown };
  const policy =
    r.CreationPolicy !== null && typeof r.CreationPolicy === 'object'
      ? (r.CreationPolicy as Record<string, unknown>)['ResourceSignal']
      : undefined;
  const hasInitMetadata =
    r.Metadata !== null &&
    typeof r.Metadata === 'object' &&
    Object.hasOwn(r.Metadata, 'AWS::CloudFormation::Init');
  const hasPolicy = policy !== undefined && policy !== null && typeof policy === 'object';
  const rollingPauseMs = rollingSignalPauseMs(resource);
  const rolling = rollingPauseMs !== undefined && { rollingPauseMs };
  if (!hasPolicy && !hasInitMetadata && !rolling) return undefined;
  if (!hasPolicy) return { count: 0, timeoutMs: 0, hasInitMetadata, ...rolling };
  const p = policy as Record<string, unknown>;
  const rawCount = p['Count'];
  const count =
    rawCount === undefined
      ? 1
      : typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount > 0
        ? rawCount
        : typeof rawCount === 'string' && /^\d+$/.test(rawCount.trim()) && Number(rawCount) > 0
          ? Number(rawCount.trim())
          : 1;
  const timeoutMs = Math.min(
    isoDurationMs(p['Timeout']) ?? DEFAULT_SIGNAL_TIMEOUT_MS,
    MAX_SIGNAL_TIMEOUT_MS
  );
  return { count, timeoutMs, hasInitMetadata, ...rolling };
}

function rollingSignalPauseMs(resource: object): number | undefined {
  const policy = (resource as { UpdatePolicy?: unknown }).UpdatePolicy;
  if (policy === null || typeof policy !== 'object') return undefined;
  const replacing = (policy as Record<string, unknown>)['AutoScalingReplacingUpdate'];
  const willReplace =
    replacing !== null && typeof replacing === 'object'
      ? (replacing as Record<string, unknown>)['WillReplace']
      : undefined;
  // A replacing update takes precedence: the new group's CreationPolicy does the waiting.
  if (willReplace === true || willReplace === 'true') return undefined;
  const rolling = (policy as Record<string, unknown>)['AutoScalingRollingUpdate'];
  if (rolling === null || typeof rolling !== 'object') return undefined;
  const wait = (rolling as Record<string, unknown>)['WaitOnResourceSignals'];
  if (wait !== true && wait !== 'true') return undefined;
  const pause = isoDurationMs((rolling as Record<string, unknown>)['PauseTime']);
  return Math.min(pause ?? DEFAULT_SIGNAL_TIMEOUT_MS, MAX_SIGNAL_TIMEOUT_MS);
}

export function signalCandidatesOf(template: CloudFormationTemplate): Map<string, SignalCandidate> {
  return signalPlanOf(template).candidates;
}

/**
 * Fail safe: arm only for signed cfn-signal/cfn-init calls; unsigned ones are refused by
 * CloudFormation and an armed waiter would time out.
 */
export function signalPlanOf(template: CloudFormationTemplate): {
  candidates: Map<string, SignalCandidate>;
  unsigned: string[];
} {
  const candidates = new Map<string, SignalCandidate>();
  const unsigned: string[] = [];
  const resources = template.Resources ?? {};
  const calls = bootstrapCallsByResource(resources);
  for (const [id, resource] of Object.entries(resources)) {
    const candidate = signalCandidateOf(resource);
    if (candidate === undefined) continue;
    const call = calls.get(id);
    if (call?.unsigned === true) {
      unsigned.push(id);
      continue;
    }
    const signalled = candidate.count > 0 || candidate.rollingPauseMs !== undefined;
    if (signalled ? call?.signedSignal === true : call?.signedInit === true) {
      candidates.set(id, candidate);
    }
  }
  return { candidates, unsigned };
}

export function canReceiveFor(stackName: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stackName);
}

interface LiveStack {
  StackId?: string | undefined;
  StackStatus?: string | undefined;
  Description?: string | undefined;
  Tags?: { Key?: string | undefined; Value?: string | undefined }[] | undefined;
}

export function isReceiver(stack: LiveStack): boolean {
  return (
    stack.Tags?.some((t) => t.Key === RECEIVER_TAG_KEY && t.Value === 'true') === true &&
    stack.Description === RECEIVER_DESCRIPTION
  );
}

type TemplateResources = Record<string, Record<string, unknown>>;

export function receiverTemplateBody(resources: TemplateResources): string {
  return JSON.stringify({ Description: RECEIVER_DESCRIPTION, Resources: resources });
}

export function waiterResource(count: number, metadata: unknown): Record<string, unknown> {
  return {
    Type: 'AWS::CloudFormation::WaitCondition',
    CreationPolicy: { ResourceSignal: { Count: Math.max(count, 1), Timeout: 'PT12H' } },
    ...(metadata !== undefined && { Metadata: metadata }),
  };
}

export function holderResource(metadata: unknown): Record<string, unknown> {
  return {
    Type: 'AWS::CloudFormation::WaitConditionHandle',
    ...(metadata !== undefined && { Metadata: metadata }),
  };
}

const anchorResource = (): Record<string, unknown> => ({
  Type: 'AWS::CloudFormation::WaitConditionHandle',
});

function notFound(error: unknown): boolean {
  return /does not exist/i.test(error instanceof Error ? error.message : '');
}

function noUpdates(error: unknown): boolean {
  return /No updates are to be performed/i.test(error instanceof Error ? error.message : '');
}

const SETTLED = /(_COMPLETE|_FAILED)$/;

export class SignalReceiver {
  private stackId: string | undefined;
  private armed = new Set<string>();
  private prior: TemplateResources | undefined;
  private metadataById = new Map<string, unknown>();
  private rollingChain: Promise<unknown> = Promise.resolve();
  private armedCounts = new Map<string, number>();
  private finished = new Set<string>();
  private armedIds: string[] = [];
  private armedUpdate = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly stackName: string;
  private readonly candidates: ReadonlyMap<string, SignalCandidate>;
  private readonly client: () => CloudFormationClient;
  private readonly logger: ReceiverLogger;

  constructor(
    stackName: string,
    candidates: ReadonlyMap<string, SignalCandidate>,
    client: () => CloudFormationClient,
    logger: ReceiverLogger,
    clock: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}
  ) {
    this.stackName = stackName;
    this.candidates = candidates;
    this.client = client;
    this.logger = logger;
    this.sleep = clock.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = clock.now ?? Date.now;
  }

  get receiverStackId(): string | undefined {
    return this.stackId;
  }

  candidate(logicalId: string): SignalCandidate | undefined {
    return this.candidates.get(logicalId);
  }

  isArmed(logicalId: string): boolean {
    return this.armed.has(logicalId);
  }

  /**
   * Arm only while the receiver is idle (else it is UPDATE_IN_PROGRESS), right before the Instance
   * Refresh. Never throws.
   */
  armRolling(logicalId: string, count: number): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (this.stackId === undefined || count <= 0) return false;
      try {
        const client = this.client();
        let status = (await this.describe(client, this.stackId))?.StackStatus;
        if (
          status?.endsWith('_IN_PROGRESS') === true &&
          this.armedIds.every((id) => this.finished.has(id))
        ) {
          status = await this.awaitSettled(client);
        }
        if (status === undefined || status.endsWith('_IN_PROGRESS')) {
          this.logger.warn(
            safeMsg`${logicalId}: the CloudFormation signal receiver is busy with another wait of this deploy (${status ?? 'gone'}), so this rolling update waits for no signal`
          );
          return false;
        }
        const current = await this.currentResources(client);
        this.prior ??= current;
        const metadata = current[logicalId]?.['Metadata'] ?? this.metadataById.get(logicalId);
        if (current[logicalId] !== undefined) {
          // A waiter or metadata holder with the same logical id cannot become a fresh waiter in
          // place: remove it in its own update first.
          const without = { ...current };
          delete without[logicalId];
          await this.update(client, { [ANCHOR_ID]: anchorResource(), ...without });
          if ((await this.awaitSettled(client)) !== 'UPDATE_COMPLETE') {
            throw new Error('the receiver did not finish removing the earlier waiter');
          }
        }
        await this.update(client, {
          [ANCHOR_ID]: anchorResource(),
          ...current,
          [logicalId]: waiterResource(count, metadata),
        });
        if (metadata !== undefined) this.metadataById.set(logicalId, metadata);
        await this.awaitWaiting(client, new Set([logicalId]));
        this.armed.add(logicalId);
        this.armedIds.push(logicalId);
        this.armedCounts.set(logicalId, count);
        this.armedUpdate = true;
        this.logger.info(
          safeMsg`Signal receiver ${this.stackName}: the rolling update of ${logicalId} waits for ${count} signal(s)`
        );
        return true;
      } catch (error) {
        this.fallbackWarn(error);
        return false;
      }
    };
    const next = this.rollingChain.then(run, run);
    this.rollingChain = next;
    return next;
  }

  async failureOf(logicalId: string, since: number): Promise<string | undefined> {
    if (!this.armed.has(logicalId) || this.stackId === undefined) return undefined;
    const client = this.client();
    let status: string | undefined;
    try {
      const out = await client.send(
        new DescribeStackResourceCommand({ StackName: this.stackId, LogicalResourceId: logicalId })
      );
      status = out.StackResourceDetail?.ResourceStatus;
    } catch (error) {
      if (!notFound(error)) return undefined;
      status = 'GONE';
    }
    if (status !== 'CREATE_FAILED' && status !== 'GONE' && status?.startsWith('DELETE') !== true) {
      return undefined;
    }
    const reason =
      (await this.failureReasonOf(client, logicalId, since)) ?? `its signal wait ended (${status})`;
    await this.restoreAfterFailure(logicalId);
    return reason;
  }

  /** Restore metadata BEFORE the update fails: cdkd's rollback launches instances that need it. */
  async restoreAfterFailure(logicalId: string): Promise<void> {
    if (this.stackId === undefined) return;
    try {
      const client = this.client();
      if ((await this.describe(client, this.stackId))?.StackStatus === 'UPDATE_IN_PROGRESS') {
        await client.send(new CancelUpdateStackCommand({ StackName: this.stackId }));
      }
      await this.restoreServed(client);
    } catch (error) {
      this.logger.warn(
        safeMsg`${logicalId}: could not restore its cfn-init metadata in the CloudFormation signal receiver (${describeAwsFailure(error).summary}); instances launched before the next deploy may not find it`
      );
    }
  }

  disarm(logicalId: string): void {
    this.armed.delete(logicalId);
  }

  async ensure(recordedStackId: string | undefined): Promise<string | undefined> {
    try {
      const client = this.client();
      let stack =
        recordedStackId !== undefined ? await this.describe(client, recordedStackId) : undefined;
      if (stack !== undefined && !isReceiver(stack)) stack = undefined;
      if (stack === undefined) {
        const byName = await this.describe(client, this.stackName);
        if (byName !== undefined && !isReceiver(byName)) {
          this.logger.warn(
            safeMsg`A CloudFormation stack named ${this.stackName} exists and is not cdkd's signal receiver, so it is left alone; resources declaring a CreationPolicy or cfn-init metadata are created without waiting for signals.`
          );
          return undefined;
        }
        stack = byName;
      }
      if (stack === undefined) {
        const out = await client.send(
          new CreateStackCommand({
            StackName: this.stackName,
            TemplateBody: receiverTemplateBody({ [ANCHOR_ID]: anchorResource() }),
            Tags: [{ Key: RECEIVER_TAG_KEY, Value: 'true' }],
          })
        );
        this.stackId = out.StackId;
        this.logger.info(
          safeMsg`Created the CloudFormation signal receiver stack ${this.stackName} (tag cdkd:signal-receiver=true): this stack declares CreationPolicy signals or cfn-init metadata, which only a CloudFormation stack can answer. It holds no resources of yours, AWS::StackId resolves to it, and cdkd destroy deletes it.`
        );
      } else {
        this.stackId = stack.StackId;
      }
      if (this.stackId === undefined) return undefined;
      await this.recover(client, stack?.StackStatus);
      const settled = await this.awaitSettled(client);
      if (settled === undefined) {
        throw new Error('the receiver stack did not settle in a usable state');
      }
      return this.stackId;
    } catch (error) {
      this.fallbackWarn(error);
      this.stackId = undefined;
      return undefined;
    }
  }

  async arm(
    armIds: ReadonlySet<string>,
    resolveMetadata: (logicalId: string) => Promise<unknown>,
    counts: ReadonlyMap<string, number> = new Map()
  ): Promise<ReadonlySet<string>> {
    if (this.stackId === undefined) return new Set();
    try {
      const client = this.client();
      const current = await this.currentResources(client);
      this.prior ??= current;
      const desired: TemplateResources = { [ANCHOR_ID]: anchorResource() };
      const toArm = new Set<string>();
      for (const [id, candidate] of this.candidates) {
        let metadata: unknown;
        try {
          metadata = candidate.hasInitMetadata ? await resolveMetadata(id) : undefined;
        } catch {
          this.logger.warn(
            safeMsg`${id}: its Metadata cannot be sent to the CloudFormation signal receiver (it reads a NoEcho value or a resource not created yet), so cfn-init and cfn-signal for it are not served this deploy`
          );
          if (current[id] !== undefined) desired[id] = current[id];
          continue;
        }
        if (metadata !== undefined) this.metadataById.set(id, metadata);
        const count = counts.get(id) ?? candidate.count;
        if (armIds.has(id) && count > 0) {
          desired[id] = waiterResource(count, metadata);
          toArm.add(id);
        } else if (candidate.hasInitMetadata) {
          const existing = current[id];
          desired[id] =
            existing !== undefined && existing['Type'] === 'AWS::CloudFormation::WaitCondition'
              ? { ...existing, ...(metadata !== undefined && { Metadata: metadata }) }
              : holderResource(metadata);
        }
      }
      // A used waiter cannot take signals again: remove it in its own update first.
      const rearm = [...toArm].filter((id) => current[id] !== undefined);
      if (rearm.length > 0) {
        const without = Object.fromEntries(
          Object.entries(desired).filter(([id]) => !rearm.includes(id))
        );
        await this.update(client, without);
        if ((await this.awaitSettled(client)) !== 'UPDATE_COMPLETE') {
          throw new Error('the receiver did not finish removing its earlier waiters');
        }
      }
      const changed = await this.update(client, desired);
      if (changed) this.armedUpdate = toArm.size > 0;
      if (toArm.size > 0) await this.awaitWaiting(client, toArm);
      this.armed = toArm;
      this.armedIds = [...toArm];
      this.armedCounts = new Map([...counts].filter(([id]) => toArm.has(id)));
      if (toArm.size > 0) {
        this.logger.info(
          safeMsg`Signal receiver ${this.stackName}: waiting for CreationPolicy signals from ${[...toArm].join(', ')}`
        );
      }
      return toArm;
    } catch (error) {
      this.fallbackWarn(error);
      this.armed = new Set();
      return new Set();
    }
  }

  async awaitSignals(
    logicalId: string,
    startedAt: number,
    stop: () => boolean,
    deadlineOverride?: number
  ): Promise<void> {
    const candidate = this.candidates.get(logicalId);
    if (!this.armed.has(logicalId) || candidate === undefined || this.stackId === undefined) return;
    const client = this.client();
    const deadline = deadlineOverride ?? startedAt + candidate.timeoutMs;
    const count = this.armedCounts.get(logicalId) ?? candidate.count;
    const timeoutMs = deadlineOverride !== undefined ? deadline - this.now() : deadline - startedAt;
    this.logger.info(
      safeMsg`${logicalId}: waiting for ${count} CreationPolicy signal(s) (timeout ${Math.round(timeoutMs / 1000)}s)`
    );
    for (;;) {
      if (stop())
        throw new Error(
          safeMsg`${logicalId}: the CreationPolicy signal wait stopped with the deploy`
        );
      let status: string | undefined;
      let reason: string | undefined;
      try {
        const out = await client.send(
          new DescribeStackResourceCommand({
            StackName: this.stackId,
            LogicalResourceId: logicalId,
          })
        );
        status = out.StackResourceDetail?.ResourceStatus;
        reason = out.StackResourceDetail?.ResourceStatusReason;
      } catch (error) {
        if (!notFound(error)) throw error;
        status = 'GONE';
      }
      if (status === 'CREATE_COMPLETE') {
        this.finished.add(logicalId);
        this.logger.info(safeMsg`${logicalId}: received its CreationPolicy signal(s)`);
        return;
      }
      if (
        status === 'CREATE_FAILED' ||
        status === 'GONE' ||
        status?.startsWith('DELETE') === true
      ) {
        // A FAILURE signal rolls the waiter away, so between polls only the stack events still say
        // why.
        reason ??= await this.failureReasonOf(client, logicalId, startedAt);
        throw new Error(
          reason !== undefined && /FAILURE signal/i.test(reason)
            ? safeMsg`${logicalId} received a FAILURE signal (CreationPolicy): ${reason}`
            : safeMsg`${logicalId} did not receive its CreationPolicy signal(s): its wait in the signal receiver ended (${reason ?? status ?? 'unknown'})`
        );
      }
      if (this.now() >= deadline) {
        throw new Error(
          safeMsg`${logicalId} did not receive ${count} CreationPolicy signal(s) within ${Math.round(timeoutMs / 1000)}s`
        );
      }
      await this.sleep(Math.min(POLL_INTERVAL_MS, Math.max(deadline - this.now(), 0)));
    }
  }

  async settle(): Promise<void> {
    if (!this.armedUpdate || this.stackId === undefined) return;
    // Do not cancel once all signals arrived: CloudFormation completes the update itself and a
    // cancel would roll it back.
    if (this.armedIds.every((id) => this.finished.has(id))) return;
    try {
      const client = this.client();
      const stack = await this.describe(client, this.stackId);
      if (stack?.StackStatus === 'UPDATE_IN_PROGRESS') {
        await client.send(new CancelUpdateStackCommand({ StackName: this.stackId }));
        this.logger.debug(safeMsg`Cancelled the signal receiver's unfinished update`);
      }
      await this.restoreServed(client);
    } catch (error) {
      this.logger.debug(
        safeMsg`Could not settle the signal receiver: ${describeAwsFailure(error).summary}`
      );
    }
  }

  private async restoreServed(client: CloudFormationClient): Promise<void> {
    if ((await this.awaitSettled(client)) === undefined) return;
    const current = await this.currentResources(client);
    const served = new Set([...Object.keys(this.prior ?? {}), ...this.metadataById.keys()]);
    const missing = [...served].filter((id) => current[id] === undefined);
    if (missing.length === 0) return;
    const restored: TemplateResources = { [ANCHOR_ID]: anchorResource(), ...current };
    for (const id of missing) {
      restored[id] = holderResource(this.prior?.[id]?.['Metadata'] ?? this.metadataById.get(id));
    }
    await this.update(client, restored);
    await this.awaitSettled(client);
  }

  /** Cancelling a stale UPDATE_IN_PROGRESS is safe only because this deploy holds the stack lock. */
  private async recover(client: CloudFormationClient, status: string | undefined): Promise<void> {
    if (status === 'UPDATE_IN_PROGRESS') {
      this.logger.info(
        safeMsg`Cancelling the signal receiver update a previous deploy left waiting`
      );
      await client.send(new CancelUpdateStackCommand({ StackName: this.stackId }));
    } else if (status === 'UPDATE_ROLLBACK_FAILED') {
      await client.send(new ContinueUpdateRollbackCommand({ StackName: this.stackId }));
    } else if (status === 'ROLLBACK_COMPLETE' || status === 'CREATE_FAILED') {
      await client.send(new DeleteStackCommand({ StackName: this.stackId }));
      const deadline = this.now() + SETTLE_WAIT_MS;
      while ((await this.describe(client, this.stackId!)) !== undefined) {
        if (this.now() >= deadline) throw new Error('the failed receiver stack was not deleted');
        await this.sleep(POLL_INTERVAL_MS);
      }
      const out = await client.send(
        new CreateStackCommand({
          StackName: this.stackName,
          TemplateBody: receiverTemplateBody({ [ANCHOR_ID]: anchorResource() }),
          Tags: [{ Key: RECEIVER_TAG_KEY, Value: 'true' }],
        })
      );
      this.stackId = out.StackId;
    }
  }

  private fallbackWarn(error: unknown): void {
    const failure = describeAwsFailure(error);
    this.logger.warn(
      safeMsg`The CloudFormation signal receiver ${this.stackName} is unavailable (${failure.summary}); resources declaring a CreationPolicy or cfn-init metadata are created without waiting for signals.`
    );
    this.logger.debug(safeMsg`Signal receiver failure detail: ${failure.detail}`);
  }

  private async describe(
    client: CloudFormationClient,
    name: string
  ): Promise<LiveStack | undefined> {
    try {
      const out = await client.send(new DescribeStacksCommand({ StackName: name }));
      const stack = out.Stacks?.[0];
      if (stack === undefined || stack.StackStatus === 'DELETE_COMPLETE') return undefined;
      return stack;
    } catch (error) {
      if (notFound(error)) return undefined;
      throw error;
    }
  }

  private async awaitSettled(client: CloudFormationClient): Promise<string | undefined> {
    const deadline = this.now() + SETTLE_WAIT_MS;
    while (this.now() < deadline) {
      const stack = await this.describe(client, this.stackId!);
      const status = stack?.StackStatus;
      if (status === undefined) return undefined;
      if (SETTLED.test(status) && !status.endsWith('ROLLBACK_FAILED')) {
        if (status === 'CREATE_FAILED' || status === 'ROLLBACK_COMPLETE') return undefined;
        return status;
      }
      if (status.endsWith('ROLLBACK_FAILED')) return undefined;
      await this.sleep(POLL_INTERVAL_MS);
    }
    return undefined;
  }

  private async currentResources(client: CloudFormationClient): Promise<TemplateResources> {
    const out = await client.send(new GetTemplateCommand({ StackName: this.stackId }));
    const body = out.TemplateBody;
    if (typeof body !== 'string') return {};
    const parsed = JSON.parse(body) as { Resources?: TemplateResources };
    const resources = { ...(parsed.Resources ?? {}) };
    delete resources[ANCHOR_ID];
    return resources;
  }

  private async update(
    client: CloudFormationClient,
    resources: TemplateResources
  ): Promise<boolean> {
    const body = receiverTemplateBody(resources);
    if (body.length > MAX_TEMPLATE_BODY_BYTES) {
      throw new Error(
        `the receiver template (${body.length} bytes of cfn-init metadata) exceeds the ${MAX_TEMPLATE_BODY_BYTES}-byte inline TemplateBody limit`
      );
    }
    try {
      await client.send(
        new UpdateStackCommand({
          StackName: this.stackId,
          TemplateBody: body,
          Tags: [{ Key: RECEIVER_TAG_KEY, Value: 'true' }],
        })
      );
      return true;
    } catch (error) {
      if (noUpdates(error)) return false;
      throw error;
    }
  }

  private async failureReasonOf(
    client: CloudFormationClient,
    logicalId: string,
    since: number
  ): Promise<string | undefined> {
    try {
      const out = await client.send(new DescribeStackEventsCommand({ StackName: this.stackId }));
      return out.StackEvents?.find(
        (e) =>
          e.LogicalResourceId === logicalId &&
          e.ResourceStatus === 'CREATE_FAILED' &&
          (e.Timestamp?.getTime() ?? 0) >= since
      )?.ResourceStatusReason;
    } catch {
      return undefined;
    }
  }

  private async awaitWaiting(
    client: CloudFormationClient,
    ids: ReadonlySet<string>
  ): Promise<void> {
    const deadline = this.now() + SETTLE_WAIT_MS;
    const pending = new Set(ids);
    while (pending.size > 0) {
      for (const id of [...pending]) {
        try {
          const out = await client.send(
            new DescribeStackResourceCommand({ StackName: this.stackId, LogicalResourceId: id })
          );
          if (out.StackResourceDetail?.ResourceStatus !== undefined) pending.delete(id);
        } catch (error) {
          if (!notFound(error)) throw error;
        }
      }
      if (pending.size === 0) return;
      if (this.now() >= deadline) throw new Error('the receiver waiters did not appear');
      await this.sleep(POLL_INTERVAL_MS / 2);
    }
  }
}

export async function deleteSignalReceiver(
  client: CloudFormationClient,
  stackId: string,
  logger: ReceiverLogger
): Promise<void> {
  try {
    const out = await client.send(new DescribeStacksCommand({ StackName: stackId }));
    const stack = out.Stacks?.[0];
    if (stack === undefined || stack.StackStatus === 'DELETE_COMPLETE') return;
    if (!isReceiver(stack)) return;
    // DeleteStack is refused while UPDATE_IN_PROGRESS: cancel the update first.
    if (stack.StackStatus === 'UPDATE_IN_PROGRESS') {
      await client.send(new CancelUpdateStackCommand({ StackName: stackId }));
      const deadline = Date.now() + SETTLE_WAIT_MS;
      for (;;) {
        const status = (await client.send(new DescribeStacksCommand({ StackName: stackId })))
          .Stacks?.[0]?.StackStatus;
        if (status === undefined || !status.endsWith('_IN_PROGRESS') || Date.now() >= deadline)
          break;
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      }
    }
    await client.send(new DeleteStackCommand({ StackName: stackId }));
    logger.info(
      safeMsg`Deleting the CloudFormation signal receiver stack ${stack.StackName ?? stackId}`
    );
  } catch (error) {
    if (notFound(error)) return;
    logger.warn(
      safeMsg`Could not delete the CloudFormation signal receiver stack (${describeAwsFailure(error).summary}); delete it with: aws cloudformation delete-stack --stack-name '${stackId}'`
    );
  }
}

export async function removeSignalReceiverNamed(
  client: CloudFormationClient,
  stackName: string,
  logger: ReceiverLogger,
  clock: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}
): Promise<void> {
  const sleep = clock.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = clock.now ?? Date.now;
  const out = await client
    .send(new DescribeStacksCommand({ StackName: stackName }))
    .catch((error: unknown) => {
      if (notFound(error)) return undefined;
      throw error;
    });
  const stack = out?.Stacks?.[0];
  if (
    stack?.StackId === undefined ||
    stack.StackStatus === 'DELETE_COMPLETE' ||
    !isReceiver(stack)
  ) {
    return;
  }
  const stackId = stack.StackId;
  logger.info(
    safeMsg`Deleting the CloudFormation signal receiver stack ${stackName} so the export can take its name`
  );
  await client.send(new DeleteStackCommand({ StackName: stackId }));
  const deadline = now() + SETTLE_WAIT_MS;
  for (;;) {
    const status = await client
      .send(new DescribeStacksCommand({ StackName: stackId }))
      .then((r) => r.Stacks?.[0]?.StackStatus)
      .catch((error: unknown) => {
        if (notFound(error)) return 'DELETE_COMPLETE';
        throw error;
      });
    if (status === undefined || status === 'DELETE_COMPLETE') return;
    if (status === 'DELETE_FAILED' || now() >= deadline) {
      throw new Error(
        safeMsg`The CloudFormation signal receiver stack ${stackName} could not be deleted (${status}); delete it, then re-run the export`
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }
}
