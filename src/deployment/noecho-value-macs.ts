/**
 * Neither a NoEcho value nor a MAC may reach a log line or error message; a failure logs only the
 * error name.
 */
import { timingSafeEqual } from 'node:crypto';
import { GenerateMacCommand, KMSClient } from '@aws-sdk/client-kms';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { safeMsg } from '../utils/display-safe.js';
import type { ResourceState } from '../types/state.js';
import {
  isWrittenFromDeployedTemplate,
  maskedPropertyInputFingerprintsOf,
} from './masked-property-fingerprints.js';
import type { PassedSecretMacSources } from './masked-property-fingerprints/input-walk.js';
import { noEchoParametersReadBy, type NoEchoPositionSources } from './secret-redaction.js';
import { declaresNoEcho } from './noecho-declared.js';

import {
  ensureNoEchoMacKeyForDeploy,
  noteNoEchoMacKeyUsed,
  NOECHO_MAC_KEY_ALIAS,
  type NoEchoMacKeyStatus,
} from './noecho-mac-key.js';

export { NOECHO_MAC_KEY_ALIAS };

const MAC_PREFIX = 'kms-hmac-sha256:';

const MAC_DOMAIN = 'cdkd-noecho-mac/v1';

const MAX_MESSAGE_BYTES = 4096;

const MAC_TIMEOUT_MS = 10_000;

const NEW_KEY_SETTLE_MS = 2_000;

export interface NoEchoMac {
  keyArn: string;
  mac: Buffer;
}

/** `resolvedFrom`: `value` is a reference's text, and what was sent is its value. */
export function noEchoMacMessage(
  binding: string,
  parameter: string,
  value: unknown,
  resolvedFrom = false
): Buffer | undefined {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return undefined;
  const kind = `${resolvedFrom ? 'r' : ''}${typeof value === 'string' ? 's' : 'j'}`;
  const message = Buffer.from(`${MAC_DOMAIN}\0${binding}\0${parameter}\0${kind}\0${text}`, 'utf8');
  return message.length > MAX_MESSAGE_BYTES ? undefined : message;
}

export function formatNoEchoMac(mac: NoEchoMac): string {
  return `${MAC_PREFIX}${mac.keyArn}:${mac.mac.toString('base64')}`;
}

export function parseNoEchoMac(text: unknown): NoEchoMac | undefined {
  if (typeof text !== 'string' || !text.startsWith(MAC_PREFIX)) return undefined;
  const rest = text.slice(MAC_PREFIX.length);
  const cut = rest.lastIndexOf(':');
  if (cut <= 0) return undefined;
  const keyArn = rest.slice(0, cut);
  const encoded = rest.slice(cut + 1);
  if (!keyArn.startsWith('arn:') || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const mac = Buffer.from(encoded, 'base64');
  return mac.length === 0 ? undefined : { keyArn, mac };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Must be an object under a non-alphanumeric name: older cdkd reads only string members, and no
 * CloudFormation parameter can spell it.
 */
export const NOECHO_MAC_INPUT_BINDING = 'cdkd:inputs';

export interface NoEchoMacInputBinding {
  fingerprint: string;
}

const BINDING_PREFIX = 'inputs-sha256:';

export function noEchoMacInputBindingsOf(record: unknown): Map<string, string> {
  const read = new Map<string, string>();
  if (!isPlainRecord(record)) return read;
  const field = (record as { noEchoValueMacs?: unknown }).noEchoValueMacs;
  if (!isPlainRecord(field)) return read;
  for (const [key, entry] of Object.entries(field)) {
    if (!isPlainRecord(entry) || !Object.hasOwn(entry, NOECHO_MAC_INPUT_BINDING)) continue;
    const member = entry[NOECHO_MAC_INPUT_BINDING];
    const fingerprint = isPlainRecord(member) ? member['fingerprint'] : undefined;
    if (typeof fingerprint === 'string' && fingerprint.startsWith(BINDING_PREFIX)) {
      read.set(key, fingerprint);
    }
  }
  return read;
}

/** Must be an object under a name no parameter can spell, so older cdkd never reads it as a MAC. */
export const PASSED_SECRET_MACS = 'cdkd:passed';

export interface PassedSecretMacsMember {
  fingerprint: string;
  macs: Record<string, string>;
}

export function passedSecretMacsOf(
  record: unknown
): Map<string, { fingerprint: string; macs: Map<string, string> }> {
  const read = new Map<string, { fingerprint: string; macs: Map<string, string> }>();
  if (!isPlainRecord(record)) return read;
  const field = (record as { noEchoValueMacs?: unknown }).noEchoValueMacs;
  if (!isPlainRecord(field)) return read;
  for (const [key, entry] of Object.entries(field)) {
    if (!isPlainRecord(entry) || !Object.hasOwn(entry, PASSED_SECRET_MACS)) continue;
    const member = entry[PASSED_SECRET_MACS];
    if (!isPlainRecord(member)) continue;
    const { fingerprint, macs } = member;
    if (typeof fingerprint !== 'string' || !fingerprint.startsWith(BINDING_PREFIX)) continue;
    if (!isPlainRecord(macs)) continue;
    const values = Object.entries(macs);
    if (values.length === 0 || values.some(([, mac]) => typeof mac !== 'string')) continue;
    read.set(key, { fingerprint, macs: new Map(values as Array<[string, string]>) });
  }
  return read;
}

/**
 * Reads as malformed, so a key whose passed-secret MACs were dropped never looks like one that had
 * none (which gets backfilled).
 */
export const DROPPED_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:dropped',
});

export function rawPassedSecretMember(record: unknown, key: string): unknown {
  if (!isPlainRecord(record)) return undefined;
  const field = (record as { noEchoValueMacs?: unknown }).noEchoValueMacs;
  if (!isPlainRecord(field) || !Object.hasOwn(field, key)) return undefined;
  const entry = field[key];
  if (!isPlainRecord(entry)) return DROPPED_PASSED_SECRET_MACS;
  return Object.hasOwn(entry, PASSED_SECRET_MACS) ? entry[PASSED_SECRET_MACS] : undefined;
}

export type PassedSecretMacVerdict =
  | 'confirmed'
  | 'changed'
  | 'absent'
  | 'unavailable'
  | 'unusable';

export function passedSecretMacVerdict(
  record: unknown,
  key: string,
  parameters: readonly string[],
  fingerprint: string,
  current: ReadonlyMap<string, NoEchoMac> | undefined
): PassedSecretMacVerdict {
  if (rawPassedSecretMember(record, key) === undefined) return 'absent';
  if (current === undefined || parameters.some((parameter) => !current.has(parameter))) {
    return 'unavailable';
  }
  const member = passedSecretMacsOf(record).get(key);
  if (member === undefined || member.fingerprint !== fingerprint) return 'unusable';
  const verdict = noEchoMacVerdict(member.macs, parameters, current);
  return verdict === 'none' ? 'unusable' : verdict;
}

/** Binds the MACs of the secrets that are left to the fingerprints `settled` gives the keys. */
export function withReboundPassedSecrets(
  record: ResourceState,
  before: ReadonlyMap<string, string>,
  settled: Readonly<Record<string, string>>,
  passedPublic: ReadonlySet<string>
): ResourceState {
  const members: Record<string, PassedSecretMacsMember & { ofText: true }> = {};
  for (const [key, { fingerprint, macs }] of passedSecretMacsOf(record)) {
    if (!Object.hasOwn(settled, key) || fingerprint !== before.get(key)) continue;
    const left = [...macs].filter(([name]) => !passedPublic.has(name));
    if (left.length === 0) continue;
    members[key] = { fingerprint: settled[key]!, macs: Object.fromEntries(left), ofText: true };
  }
  return withPassedSecretBackfill(record, members);
}

export function withPassedSecretBackfill(
  record: ResourceState,
  members: Readonly<Record<string, PassedSecretMacsMember & { ofText?: true }>>
): ResourceState {
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const field = isPlainRecord(record.noEchoValueMacs) ? record.noEchoValueMacs : {};
  const next: Array<[string, unknown]> = Object.entries(field);
  let changed = false;
  for (const [key, member] of Object.entries(members)) {
    if (member.ofText !== true && rawPassedSecretMember(record, key) !== undefined) continue;
    if (inputs.get(key) !== member.fingerprint) continue;
    const at = next.findIndex(([k]) => k === key);
    const entry = at >= 0 && isPlainRecord(next[at]![1]) ? next[at]![1] : {};
    const stamped: [string, unknown] = [
      key,
      {
        ...entry,
        [PASSED_SECRET_MACS]: { fingerprint: member.fingerprint, macs: { ...member.macs } },
      },
    ];
    if (at >= 0) next[at] = stamped;
    else next.push(stamped);
    changed = true;
  }
  return changed
    ? ({ ...record, noEchoValueMacs: Object.fromEntries(next) } as ResourceState)
    : record;
}

export function passedSecretMacSources(
  parameters: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  macs: () => Promise<ReadonlyMap<string, NoEchoMac> | undefined>,
  /** MACs of the reference texts an earlier cdkd handed down in place of the values. */
  textMacs?: (parameters: readonly string[]) => Promise<ReadonlyMap<string, NoEchoMac> | undefined>
): PassedSecretMacSources {
  return {
    readBy: (templateValue) =>
      noEchoParametersReadBy(templateValue, {
        parameters,
        ...(conditions !== undefined && { conditions }),
      }).sort(),
    verdict: async ({ record, key, parameters: read, fingerprint }) => {
      const current = await macs();
      const verdict = passedSecretMacVerdict(record, key, read, fingerprint, current);
      if (verdict !== 'changed') return verdict;
      const texts = await textMacs?.(read);
      if (texts === undefined) return verdict;
      const sent = macsOfSentTexts(
        passedSecretMacsOf(record).get(key)?.macs,
        read,
        new Map([...(current ?? []), ...texts])
      );
      return sent !== undefined &&
        passedSecretMacVerdict(record, key, read, fingerprint, sent) === 'confirmed'
        ? 'text'
        : verdict;
    },
    member: async (read, fingerprint) => {
      const made = noEchoValueMacsFor(read, await macs());
      return made === undefined ? undefined : { fingerprint, macs: made };
    },
  };
}

export function passedSecretParametersOf(args: {
  template: { Parameters?: unknown };
  parameterValues: Readonly<Record<string, unknown>>;
  passedClasses: ReadonlyMap<string, string> | undefined;
  inheritedNoEcho: ReadonlySet<string>;
  nestedChild: boolean;
}): ReadonlySet<string> {
  const names = new Set<string>();
  const declared = args.template.Parameters;
  if (!args.nestedChild || args.passedClasses === undefined || !isPlainRecord(declared)) {
    return names;
  }
  for (const [name, passed] of args.passedClasses) {
    if ((passed !== 'secret' && passed !== 'held') || !Object.hasOwn(declared, name)) continue;
    if (declaresNoEcho(declared[name]) || args.inheritedNoEcho.has(name)) continue;
    if (!Object.hasOwn(args.parameterValues, name) || args.parameterValues[name] === undefined) {
      continue;
    }
    names.add(name);
  }
  return names;
}

export function noEchoValueMacsOf(record: unknown): Map<string, Map<string, string>> {
  const read = new Map<string, Map<string, string>>();
  if (!isPlainRecord(record)) return read;
  const field = (record as { noEchoValueMacs?: unknown }).noEchoValueMacs;
  if (!isPlainRecord(field)) return read;
  for (const [key, entry] of Object.entries(field)) {
    if (!isPlainRecord(entry)) continue;
    const macs = new Map<string, string>();
    for (const [parameter, mac] of Object.entries(entry)) {
      if (typeof mac === 'string') macs.set(parameter, mac);
    }
    if (macs.size > 0) read.set(key, macs);
  }
  return read;
}

const SENT_TEXT = 'cdkd:text:';
const UNTRIMMED = 'cdkd:untrimmed:';

/**
 * `current` with the MAC of the text in place of the value's, for each parameter whose text the
 * record shows was sent. `undefined` where there is none. Comparing with it tells whether another
 * parameter of the property changed.
 */
export function macsOfSentTexts(
  recorded: ReadonlyMap<string, string> | undefined,
  parameters: readonly string[],
  current: ReadonlyMap<string, NoEchoMac> | undefined
): ReadonlyMap<string, NoEchoMac> | undefined {
  const sent = parameters.flatMap((name) => {
    const text = current?.get(`${SENT_TEXT}${name}`);
    const before = parseNoEchoMac(recorded?.get(name));
    return text !== undefined &&
      before !== undefined &&
      before.mac.length === text.mac.length &&
      timingSafeEqual(before.mac, text.mac)
      ? [[name, text] as const]
      : [];
  });
  return sent.length === 0 ? undefined : new Map([...(current ?? []), ...sent]);
}

/** MACs of `texts` as an earlier cdkd made them, each under `cdkd:text:<parameter>`. */
export async function noEchoMacsOfTexts(
  texts: ReadonlyMap<string, unknown>,
  args: Omit<
    Parameters<typeof createNoEchoValueMacs>[0],
    'template' | 'parameterValues' | 'inherited' | 'heldTexts' | 'passedSecret' | 'purpose'
  >
): Promise<ReadonlyMap<string, NoEchoMac> | undefined> {
  const macs = await createNoEchoValueMacs({
    ...args,
    template: {},
    parameterValues: Object.fromEntries(texts),
    inherited: new Set(texts.keys()),
    // Compared with what is recorded, so no key is made for it.
    purpose: 'diff',
  })?.macs();
  return macs && new Map([...macs].map(([name, mac]) => [`${SENT_TEXT}${name}`, mac]));
}

export type NoEchoMacVerdict = 'confirmed' | 'changed' | 'none';

export function noEchoMacVerdict(
  recorded: ReadonlyMap<string, string> | undefined,
  parameters: readonly string[],
  current: ReadonlyMap<string, NoEchoMac> | undefined
): NoEchoMacVerdict {
  if (recorded === undefined || current === undefined || parameters.length === 0) return 'none';
  if (recorded.size !== new Set(parameters).size) return 'none';
  let differs = false;
  for (const parameter of parameters) {
    const before = parseNoEchoMac(recorded.get(parameter));
    const now = current.get(parameter);
    if (before === undefined || now === undefined || before.keyArn !== now.keyArn) return 'none';
    // A record an earlier cdkd wrote holds the MAC of the value it bound untrimmed.
    const same = [now, current.get(`${UNTRIMMED}${parameter}`)].some(
      (mac) =>
        mac !== undefined &&
        mac.keyArn === before.keyArn &&
        before.mac.length === mac.mac.length &&
        timingSafeEqual(before.mac, mac.mac)
    );
    if (!same) differs = true;
  }
  return differs ? 'changed' : 'confirmed';
}

export function noEchoValueMacsFor(
  parameters: readonly string[],
  current: ReadonlyMap<string, NoEchoMac> | undefined
): Record<string, string> | undefined {
  if (current === undefined || parameters.length === 0) return undefined;
  const entries: Array<[string, string]> = [];
  for (const parameter of parameters) {
    const mac = current.get(parameter);
    if (mac === undefined) return undefined;
    entries.push([parameter, formatNoEchoMac(mac)]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export interface NoEchoMacClient {
  send(
    command: GenerateMacCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<{
    Mac?: Uint8Array;
    KeyId?: string;
  }>;
  destroy(): void;
}

export interface NoEchoValueMacsOptions {
  region: string;
  binding: () => string;
  values: Readonly<Record<string, unknown>>;
  parameters: ReadonlySet<string>;
  /** Texts of parameters that hold a reference: their MAC names the reference, not its value. */
  heldTexts?: ReadonlyMap<string, unknown>;
  /** The same for parameters a parent passes, whose earlier MACs are made only where asked for. */
  passedTexts?: ReadonlyMap<string, unknown>;
  /** The whitespace every cdkd before #9422 kept around a value: a record may hold that MAC. */
  untrimmed?: ReadonlyMap<string, { lead: string; trail: string }>;
  logger: { debug(message: string): void; info(message: string): void };
  client?: () => NoEchoMacClient;
  ensureKey?: () => Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }>;
  purpose?: 'deploy' | 'diff';
}

export class NoEchoValueMacs {
  private pending: Promise<ReadonlyMap<string, NoEchoMac> | undefined> | undefined;
  private result: ReadonlyMap<string, NoEchoMac> | undefined;
  private readonly options: NoEchoValueMacsOptions;
  private keyMissing = false;
  private createChained = false;

  constructor(options: NoEchoValueMacsOptions) {
    this.options = options;
  }

  /**
   * Never rejects. Pass createKey only when about to create or update a resource, never from the
   * plan, --dry-run or diff.
   */
  macs(options: { createKey?: boolean } = {}): Promise<ReadonlyMap<string, NoEchoMac> | undefined> {
    const createKey = options.createKey === true;
    this.pending ??= this.track(this.compute(createKey));
    if (createKey && !this.createChained) {
      this.createChained = true;
      this.pending = this.pending.then((macs) =>
        macs === undefined && this.keyMissing ? this.track(this.compute(true)) : macs
      );
    }
    return this.pending;
  }

  private track(
    computed: Promise<ReadonlyMap<string, NoEchoMac> | undefined>
  ): Promise<ReadonlyMap<string, NoEchoMac> | undefined> {
    return computed.then(
      (macs) => {
        this.result = macs;
        return macs;
      },
      () => undefined
    );
  }

  settled(): ReadonlyMap<string, NoEchoMac> | undefined {
    return this.result;
  }

  private async compute(createKey: boolean): Promise<ReadonlyMap<string, NoEchoMac> | undefined> {
    const { values, parameters, logger, region } = this.options;
    const names = [...parameters]
      .filter((name) => Object.hasOwn(values, name) && values[name] !== undefined)
      .sort();
    if (names.length === 0) return undefined;
    if (awsEndpointOverrideActive()) {
      logger.debug(
        'NoEcho value MACs: not made against an AWS Emulator target; a write-only property a NoEcho parameter feeds is re-sent on every deploy'
      );
      return undefined;
    }
    const binding = this.options.binding();
    const messages: Array<[string, Buffer]> = [];
    for (const name of names) {
      const held = this.options.heldTexts?.has(name) === true;
      const passed = !held && this.options.passedTexts?.has(name) === true;
      const value = held
        ? this.options.heldTexts?.get(name)
        : passed
          ? this.options.passedTexts?.get(name)
          : values[name];
      const message = noEchoMacMessage(binding, name, value, held || passed);
      if (message !== undefined) messages.push([name, message]);
      const text = held ? noEchoMacMessage(binding, name, value) : undefined;
      if (text !== undefined) messages.push([`${SENT_TEXT}${name}`, text]);
      const padding = this.options.untrimmed?.get(name);
      const untrimmed =
        padding === undefined || typeof value !== 'string'
          ? undefined
          : noEchoMacMessage(
              binding,
              name,
              `${padding.lead}${value}${padding.trail}`,
              held || passed
            );
      if (untrimmed !== undefined) messages.push([`${UNTRIMMED}${name}`, untrimmed]);
    }
    if (messages.length === 0) return undefined;
    let failure = await this.attempt(NOECHO_MAC_KEY_ALIAS, messages);
    if (!('error' in failure)) {
      if (failure.macs !== undefined)
        for (const mac of failure.macs.values()) noteNoEchoMacKeyUsed(mac.keyArn);
      return failure.macs;
    }
    // KMSInvalidStateException: the alias names a key pending deletion.
    const noUsableKey =
      failure.error === 'NotFoundException' || failure.error === 'KMSInvalidStateException';
    if (this.options.purpose !== 'diff' && noUsableKey) {
      if (!createKey) {
        this.keyMissing = true;
        return undefined;
      }
      const ensured = await (
        this.options.ensureKey ??
        (() => ensureNoEchoMacKeyForDeploy({ region, report: (m) => logger.info(m) }))
      )();
      if (ensured.status !== 'created' && ensured.status !== 'exists') return undefined;
      const keyId = ensured.keyArn ?? NOECHO_MAC_KEY_ALIAS;
      failure = await this.attempt(keyId, messages);
      if (
        'error' in failure &&
        failure.error === 'NotFoundException' &&
        ensured.status === 'created'
      ) {
        // A key KMS has just created can answer NotFound for a moment.
        await new Promise((resolve) => setTimeout(resolve, NEW_KEY_SETTLE_MS));
        failure = await this.attempt(keyId, messages);
      }
      if (!('error' in failure)) {
        if (failure.macs !== undefined)
          for (const mac of failure.macs.values()) noteNoEchoMacKeyUsed(mac.keyArn);
        return failure.macs;
      }
    }
    const name = failure.error;
    if (this.options.purpose === 'diff') {
      logger.debug(
        safeMsg`cdkd diff: NoEcho value MACs unavailable (${name} from kms:GenerateMac on ${NOECHO_MAC_KEY_ALIAS} in ${region}); the preview does not compare them`
      );
    } else {
      logger.info(
        safeMsg`NoEcho value MACs unavailable (${name} from kms:GenerateMac on ${NOECHO_MAC_KEY_ALIAS} in ${region}): a write-only property a NoEcho parameter feeds is re-sent on every deploy. Grant the deploying identity kms:GenerateMac on that key to compare the values instead.`
      );
    }
    return undefined;
  }

  private async attempt(
    keyId: string,
    messages: ReadonlyArray<[string, Buffer]>
  ): Promise<{ macs: ReadonlyMap<string, NoEchoMac> | undefined } | { error: string }> {
    const { logger, region } = this.options;
    const client =
      this.options.client?.() ??
      (new KMSClient({ ...ambientClientDefaults(), region }) as unknown as NoEchoMacClient);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), MAC_TIMEOUT_MS);
    timer.unref?.();
    const generate = async (id: string, message: Buffer): Promise<NoEchoMac | undefined> => {
      const out = await client.send(
        new GenerateMacCommand({ KeyId: id, Message: message, MacAlgorithm: 'HMAC_SHA_256' }),
        { abortSignal: abort.signal }
      );
      if (out.Mac === undefined || out.Mac.length === 0 || typeof out.KeyId !== 'string') {
        return undefined;
      }
      return { keyArn: out.KeyId, mac: Buffer.from(out.Mac) };
    };
    try {
      const [first, ...rest] = messages;
      const head = await generate(keyId, first![1]);
      if (head === undefined) return { macs: undefined };
      // allSettled: one failed (throttled) call must cost only that parameter's MAC.
      const tail = await Promise.allSettled(
        rest.map(([, message]) => generate(head.keyArn, message))
      );
      const macs = new Map<string, NoEchoMac>([[first![0], head]]);
      let failure: unknown;
      rest.forEach(([name], i) => {
        const settled = tail[i]!;
        if (settled.status === 'rejected') {
          failure ??= settled.reason;
          return;
        }
        if (settled.value !== undefined && settled.value.keyArn === head.keyArn) {
          macs.set(name, settled.value);
        }
      });
      if (failure !== undefined) {
        const missing = `${rest.length + 1 - macs.size} of ${rest.length + 1}`;
        const name = errorNameOf(failure, abort.signal.aborted);
        if (this.options.purpose === 'diff') {
          logger.debug(
            safeMsg`cdkd diff: ${missing} NoEcho value MACs unavailable (${name} from kms:GenerateMac); the preview cannot compare a property reading one`
          );
        } else {
          logger.info(
            safeMsg`NoEcho value MACs: ${missing} unavailable (${name} from kms:GenerateMac); a write-only property reading one is re-sent.`
          );
        }
      }
      return { macs };
    } catch (error) {
      return { error: errorNameOf(error, abort.signal.aborted) };
    } finally {
      clearTimeout(timer);
      client.destroy();
    }
  }
}

function errorNameOf(error: unknown, aborted: boolean): string {
  if (aborted) return 'TimeoutError';
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}

export function noEchoMacBinding(
  stackInstanceId: string | undefined,
  stackName: string,
  region: string
): string {
  return stackInstanceId !== undefined
    ? `instance\0${stackInstanceId}`
    : `legacy\0${stackName}\0${region}`;
}

export function createNoEchoValueMacs(args: {
  template: { Parameters?: unknown };
  parameterValues: Readonly<Record<string, unknown>>;
  inherited?: ReadonlySet<string>;
  heldTexts?: ReadonlyMap<string, unknown>;
  passedTexts?: ReadonlyMap<string, unknown>;
  passedSecret?: ReadonlySet<string>;
  untrimmed?: ReadonlyMap<string, { lead: string; trail: string }>;
  stackName: string;
  region: string;
  stackInstanceId: () => string | undefined;
  logger: { debug(message: string): void; info(message: string): void };
  client?: () => NoEchoMacClient;
  purpose?: 'deploy' | 'diff';
}): NoEchoValueMacs | undefined {
  const declared = args.template.Parameters;
  const parameters = new Set<string>([...(args.inherited ?? []), ...(args.passedSecret ?? [])]);
  if (declared !== null && typeof declared === 'object') {
    for (const [name, definition] of Object.entries(declared)) {
      if (declaresNoEcho(definition)) parameters.add(name);
    }
  }
  if (parameters.size === 0) return undefined;
  return new NoEchoValueMacs({
    region: args.region,
    binding: () => noEchoMacBinding(args.stackInstanceId(), args.stackName, args.region),
    values: args.parameterValues,
    parameters,
    ...(args.heldTexts !== undefined && { heldTexts: args.heldTexts }),
    ...(args.passedTexts !== undefined && { passedTexts: args.passedTexts }),
    ...(args.untrimmed !== undefined && args.untrimmed.size > 0 && { untrimmed: args.untrimmed }),
    logger: args.logger,
    ...(args.client !== undefined && { client: args.client }),
    ...(args.purpose !== undefined && { purpose: args.purpose }),
  });
}

export function noEchoMacParametersOf(
  templateValue: unknown,
  sources: NoEchoPositionSources | undefined
): string[] {
  if (sources === undefined || sources.parameters.size === 0) return [];
  return noEchoParametersReadBy(templateValue, sources).sort();
}

/**
 * Stamp a binding only if it equals the record's input fingerprint, which is never hashed from
 * secret-bearing template text.
 */
export function withNoEchoValueMacs(
  persisted: ResourceState,
  writtenBag: unknown,
  templateProps: Record<string, unknown> | undefined,
  sources: NoEchoPositionSources | undefined,
  current: ReadonlyMap<string, NoEchoMac> | undefined,
  kept?: ReadonlySet<string>,
  inputBindings?: ReadonlyMap<string, string>,
  passedSecrets?: ReadonlyMap<string, PassedSecretMacsMember>
): ResourceState {
  if (!isWrittenFromDeployedTemplate(writtenBag)) return persisted;
  const droppedPassed = (field: unknown): Array<[string, Record<string, unknown>]> =>
    isPlainRecord(field)
      ? Object.keys(field)
          .filter((key) => rawPassedSecretMember(persisted, key) !== undefined)
          .map((key) => [key, { [PASSED_SECRET_MACS]: { ...DROPPED_PASSED_SECRET_MACS } }])
      : [];
  if (templateProps === undefined) {
    if (persisted.noEchoValueMacs === undefined) return persisted;
    const { noEchoValueMacs: _dropped, ...without } = persisted;
    const tombstones = droppedPassed(_dropped);
    return (
      tombstones.length > 0
        ? { ...without, noEchoValueMacs: Object.fromEntries(tombstones) }
        : without
    ) as ResourceState;
  }
  const previous = noEchoValueMacsOf(persisted);
  let previousBindings: Map<string, string> | undefined;
  let stamped: ReadonlyMap<string, string> | undefined;
  type Entry = Record<string, string | NoEchoMacInputBinding | PassedSecretMacsMember>;
  const entries: Array<[string, Entry]> = [];
  const withBinding = (entry: Record<string, string>, fingerprint: string | undefined): Entry =>
    fingerprint === undefined ? entry : { ...entry, [NOECHO_MAC_INPUT_BINDING]: { fingerprint } };
  for (const key of Object.keys(templateProps)) {
    const passed = passedSecrets?.get(key);
    const previousPassed = rawPassedSecretMember(persisted, key);
    if (passed !== undefined || previousPassed !== undefined) {
      stamped ??= maskedPropertyInputFingerprintsOf(persisted);
    }
    const carriedPassed: Entry =
      previousPassed === undefined
        ? {}
        : { [PASSED_SECRET_MACS]: previousPassed as PassedSecretMacsMember };
    // Carry the old member only if bound to this save's fingerprint: a stale one reads unusable on
    // every deploy, while none gets backfilled.
    const sentCarried: Entry =
      isPlainRecord(previousPassed) &&
      typeof previousPassed['fingerprint'] === 'string' &&
      previousPassed['fingerprint'] === stamped?.get(key)
        ? carriedPassed
        : {};
    const passedMember: Entry =
      passed !== undefined && passed.fingerprint === stamped?.get(key)
        ? { [PASSED_SECRET_MACS]: { fingerprint: passed.fingerprint, macs: { ...passed.macs } } }
        : sentCarried;
    const parameters = noEchoMacParametersOf(templateProps[key], sources);
    if (parameters.length === 0) {
      if (Object.keys(passedMember).length > 0) entries.push([key, passedMember]);
      continue;
    }
    if (kept?.has(key) === true) {
      const before = previous.get(key);
      if (before !== undefined) {
        previousBindings ??= noEchoMacInputBindingsOf(persisted);
        entries.push([
          key,
          {
            ...withBinding(Object.fromEntries(before), previousBindings.get(key)),
            ...carriedPassed,
          },
        ]);
      } else if (Object.keys(carriedPassed).length > 0) {
        entries.push([key, carriedPassed]);
      }
      continue;
    }
    const entry = noEchoValueMacsFor(parameters, current);
    const binding = inputBindings?.get(key);
    if (entry !== undefined && binding !== undefined) {
      stamped ??= maskedPropertyInputFingerprintsOf(persisted);
      entries.push([
        key,
        {
          ...withBinding(entry, binding === stamped.get(key) ? binding : undefined),
          ...passedMember,
        },
      ]);
    } else if (entry !== undefined) {
      entries.push([key, { ...entry, ...passedMember }]);
    } else if (Object.keys(passedMember).length > 0) {
      entries.push([key, passedMember]);
    }
  }
  const { noEchoValueMacs: _previous, ...rest } = persisted;
  if (entries.length === 0) return _previous === undefined ? persisted : (rest as ResourceState);
  return { ...rest, noEchoValueMacs: Object.fromEntries(entries) } as ResourceState;
}
