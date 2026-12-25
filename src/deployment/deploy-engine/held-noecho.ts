import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import type { ResourceState } from '../../types/state.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { DeployEngine } from '../deploy-engine.js';
import {
  heldNoEchoReadBy,
  readsHeldTextAlone,
  recordPassedHeldTexts,
  secureHeldKeys,
} from '../held-noecho-references.js';
import { referenceTextsPassed } from '../encoded-reference-text.js';
import type { ResolverContext } from '../intrinsic-resolver/context.js';
import {
  macsOfSentTexts,
  noEchoMacParametersOf,
  noEchoValueMacsFor,
  noEchoValueMacsOf,
} from '../noecho-value-macs.js';
import type { NoEchoPositionSources } from '../secret-redaction.js';
import { markNonRetryable } from '../retryable-errors.js';
import { noEchoMacVerdicts } from './update/noecho-macs.js';

type Engine = Pick<DeployEngine, 'noEchoRun' | 'resolver' | 'options'>;

/** Hands a nested stack the texts, never written anywhere, behind the values it is given. */
export async function passHeldTexts(
  engine: Engine,
  bag: object,
  parameters: unknown,
  context: ResolverContext
): Promise<void> {
  const { texts, secure } = engine.noEchoRun.heldReferences;
  const inherited = engine.options.passedHeldTexts?.references;
  const passed = {
    texts: new Map<string, unknown>(),
    secure: new Set<string>(),
    references: await referenceTextsPassed(parameters, {
      template: context.template,
      conditions: context.conditions,
      parameter: (name) => inherited?.get(name) ?? context.parameters?.[name],
    }),
  };
  if (texts.size > 0 && parameters !== null && typeof parameters === 'object') {
    for (const [name, node] of Object.entries(parameters)) {
      const read = heldNoEchoReadBy(node, texts, context.conditions);
      if (read.length === 0) continue;
      const text = await engine.resolver
        .resolve(structuredClone(node), {
          ...context,
          recordedSecretValues: new Map(),
          skipDynamicReferences: true,
          keepHeldText: true,
          heldNoEcho: { own: texts, texts, failed: new Map(), secure },
        })
        .catch(() => undefined);
      if (text === undefined) continue;
      passed.texts.set(name, text);
      if (read.some((parameter) => secure.has(parameter))) passed.secure.add(name);
    }
  }
  recordPassedHeldTexts(bag, passed);
}

/** Whether AWS holds the value of the reference a key reads out of a NoEcho parameter. */
export type HeldKeyVerdict =
  /** It was sent the value of the same reference; the secret may have been rotated since. */
  | 'sent'
  /** An earlier cdkd sent the text of the reference. */
  | 'text'
  /** The parameter, or another NoEcho input, changed. */
  | 'changed'
  /** The record holds nothing to compare. */
  | 'unrecorded'
  /** This deploy could not compute a MAC. */
  | 'no-mac';

export function heldKeyVerdicts(
  engine: Engine,
  args: Omit<
    Parameters<typeof noEchoMacVerdicts>[0],
    'candidates' | 'current' | 'inputBindings'
  > & { logicalId: string }
): Map<string, HeldKeyVerdict> {
  const verdicts = new Map<string, HeldKeyVerdict>();
  const { texts } = engine.noEchoRun.heldReferences;
  if (texts.size === 0) return verdicts;
  const current = engine.noEchoRun.noEchoMacs?.settled();
  const recorded = noEchoValueMacsOf(args.record);
  for (const key of args.pendingParameterLeaves.keys()) {
    const node = args.templateProperties[key];
    const read = heldNoEchoReadBy(node, texts, args.sources?.conditions);
    if (read.length === 0) continue;
    if (read.some((name) => current?.has(name) !== true)) {
      verdicts.set(key, 'no-mac');
      continue;
    }
    const sentTexts = macsOfSentTexts(recorded.get(key), read, current);
    const { confirmed, changed } = noEchoMacVerdicts({
      ...args,
      candidates: new Set([key]),
      current: sentTexts ?? current,
      inputBindings: engine.noEchoRun.noEchoMacInputBindings.get(args.logicalId),
    });
    if (changed.has(key)) verdicts.set(key, 'changed');
    else if (sentTexts !== undefined && readsHeldTextAlone(node, texts)) verdicts.set(key, 'text');
    else verdicts.set(key, confirmed.has(key) ? 'sent' : 'unrecorded');
  }
  return verdicts;
}

export const heldTextCreateOnlyWarning = (logicalId: string, key: string, text: boolean): string =>
  safeMsg`${logicalId}.${key} is a create-only property fed by a NoEcho parameter that holds a {{resolve:...}} reference, and AWS ${text ? 'holds the text of the reference instead of its value, because an earlier cdkd sent the text' : 'holds a different value, which may be the text of the reference that an earlier cdkd sent'}. cdkd does not replace the resource. To give it the value, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}, which deletes the resource with its data.`;

export const heldRotationNote = (logicalId: string, keys: readonly string[]): string =>
  safeMsg`  ${logicalId}: AWS holds a different value for ${keys.join(', ')} than the {{resolve:...}} reference in its NoEcho parameter has now (the secret was rotated, or the resource was edited). An unchanged reference is not sent again; a deploy that changes the resource sends the current value.`;

/** One line per deploy, whatever number of properties it is about. */
export function warnUnprovenHeldKeys(
  engine: Pick<DeployEngine, 'noEchoRun' | 'logger' | 'stackRegion'>,
  stackName: string
): void {
  const keys = [...engine.noEchoRun.unprovenHeldKeys].sort();
  if (keys.length === 0) return;
  engine.logger.warn(
    safeMsg`Stack ${stackName}: cdkd cannot tell whether AWS holds the current value of ${keys.join(', ')}, fed by a NoEcho parameter that holds a {{resolve:...}} reference, so it sends the value on every deploy. To have it sent only when the parameter changes, allow the deploying identity to use the KMS key alias/cdkd-noecho-mac in ${engine.stackRegion} (kms:GenerateMac; to create the key also kms:DescribeKey, kms:CreateKey, kms:PutKeyPolicy and kms:CreateAlias).`
  );
}

const CUSTOM_RESOURCE_ADVICE =
  "Pass the secret's name or ARN instead and have the handler read it.";

/**
 * CloudFormation gives no custom resource a secret, so a deployed one whose own properties did not
 * change keeps what it was given. True when the caller must leave it as it is.
 */
export function leavesCustomResource(
  engine: Pick<DeployEngine, 'noEchoRun' | 'logger'>,
  args: {
    logicalId: string;
    record: ResourceState;
    properties: Record<string, unknown>;
    conditions: Record<string, boolean> | undefined;
    unchanged: boolean;
    verdicts: ReadonlyMap<string, HeldKeyVerdict>;
    /** Every key whose NoEcho input changed, whatever it holds. */
    changedKeys: ReadonlySet<string>;
  }
): boolean {
  if (!isCustomResourceType(args.record.resourceType)) return false;
  const keys = secureHeldKeys(
    args.properties,
    engine.noEchoRun.heldReferences.secure,
    args.conditions
  );
  if (keys.length === 0) return false;
  const changed = [...args.changedKeys].some((key) => args.verdicts.get(key) !== 'text');
  if (!args.unchanged || changed) {
    throw markNonRetryable(
      new CdkdError(
        safeMsg`${args.logicalId}: ${keys.join(', ')} read a NoEcho parameter that holds a secure dynamic reference ({{resolve:secretsmanager:...}}, {{resolve:ssm-secure:...}}, or {{resolve:ssm:...}} of a SecureString), which CloudFormation does not support in custom resources. ${CUSTOM_RESOURCE_ADVICE}`,
        'CUSTOM_RESOURCE_SECURE_REFERENCE'
      )
    );
  }
  const told = keys.filter((key) => args.verdicts.get(key) !== 'sent');
  if (told.length > 0) {
    engine.logger.warn(
      safeMsg`${args.logicalId}: an earlier cdkd gave this custom resource the text of a {{resolve:...}} reference to a secret (${told.join(', ')}). cdkd does not send a secret's value to a custom resource, as CloudFormation does not, so it leaves the resource as it is. ${CUSTOM_RESOURCE_ADVICE}`
    );
  }
  return true;
}

/**
 * Records, for keys that were not sent, that AWS holds what their reference stands for. Only a
 * send records it otherwise.
 */
export function withHeldMacs(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  record: ResourceState,
  properties: Record<string, unknown>,
  sources: NoEchoPositionSources | undefined,
  keys: Iterable<string>
): ResourceState {
  const current = engine.noEchoRun.noEchoMacs?.settled();
  const macs: Record<string, unknown> = { ...(record.noEchoValueMacs as object | undefined) };
  let changed = false;
  for (const key of keys) {
    const entry = noEchoValueMacsFor(noEchoMacParametersOf(properties[key], sources), current);
    if (entry === undefined) continue;
    macs[key] = { ...(macs[key] as object | undefined), ...entry };
    changed = true;
  }
  return changed ? ({ ...record, noEchoValueMacs: macs } as ResourceState) : record;
}

/** The first parameter a resource reads whose reference could not be read, and its keys. */
export function unreadHeldNoEcho(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  properties: Record<string, unknown>,
  conditions: Record<string, boolean> | undefined
): { error: Error; keys: Set<string> } | undefined {
  const { own, failed } = engine.noEchoRun.heldReferences;
  if (failed.size === 0) return undefined;
  const unread = new Map([...own].filter(([name]) => failed.has(name)));
  let error: Error | undefined;
  const keys = new Set<string>();
  for (const [key, node] of Object.entries(properties)) {
    const [name] = heldNoEchoReadBy(node, unread, conditions);
    if (name === undefined) continue;
    error ??= failed.get(name);
    keys.add(key);
  }
  return error === undefined ? undefined : { error, keys };
}
