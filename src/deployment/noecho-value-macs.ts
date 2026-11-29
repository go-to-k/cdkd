/**
 * go-to-k/cdkd#6146: a keyed MAC of each `NoEcho` parameter value a resource
 * property was last sent, so a write-only property fed by a `NoEcho` parameter
 * is re-sent only when the value changed, as CloudFormation compares the
 * previous parameter values.
 *
 * - The MAC is KMS `GenerateMac` (`HMAC_SHA_256`) under the cdkd-managed HMAC
 *   key ({@link NOECHO_MAC_KEY_ALIAS}) the first deploy needing one creates
 *   (go-to-k/cdkd#7270; `cdkd diff` never creates it). The key never
 *   leaves KMS, so a reader of the state file cannot test a guess against a
 *   stored MAC without `kms:GenerateMac` on that key: unlike a salted hash
 *   kept in state (rejected by #3729 as a confirm oracle), nothing in state
 *   verifies a value.
 * - The message is domain-separated and bound to the stack and the parameter
 *   ({@link noEchoMacMessage}), so a MAC from another stack or parameter never
 *   matches.
 * - One `GenerateMac` per `NoEcho` parameter per run, memoized, the first one
 *   resolving the key's ARN and the rest in parallel. Nothing runs until a
 *   resource that reads a `NoEcho` parameter asks.
 * - No key, no permission, a throttle, a timeout or an AWS Emulator target is
 *   NO MAC: the comparison answers `'none'` and the deploy behaves as before
 *   (the property is re-sent). A failure logs only the error `name`; neither a
 *   value nor a MAC ever reaches a log line or an error message.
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

/** The prefix of a persisted MAC: `kms-hmac-sha256:<keyArn>:<base64 mac>`. */
const MAC_PREFIX = 'kms-hmac-sha256:';

/** The domain tag of the MAC message, versioned so a future layout never collides. */
const MAC_DOMAIN = 'cdkd-noecho-mac/v1';

/** `GenerateMac` takes at most 4096 bytes of message. */
const MAX_MESSAGE_BYTES = 4096;

/** How long the run's MACs may take before the deploy goes on without them. */
const MAC_TIMEOUT_MS = 10_000;

/** How long to wait before the one retry on a key KMS has just created (go-to-k/cdkd#7270). */
const NEW_KEY_SETTLE_MS = 2_000;

/** One parameter value's MAC: the key that made it and the 32 MAC bytes. */
export interface NoEchoMac {
  keyArn: string;
  mac: Buffer;
}

/**
 * The bytes `GenerateMac` is asked to MAC for `parameter`'s `value` in the
 * stack `binding` names: `cdkd-noecho-mac/v1 \0 <binding> \0 <parameter> \0
 * <s|j> \0 <value>`: `s` and the string, or `j` and the JSON text of
 * anything else (a list parameter). `undefined` when it exceeds the 4096-byte
 * limit (no MAC: the property keeps the re-send).
 */
export function noEchoMacMessage(
  binding: string,
  parameter: string,
  value: unknown
): Buffer | undefined {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return undefined;
  // Type-tagged, so a list's JSON text never collides with an equal string.
  const kind = typeof value === 'string' ? 's' : 'j';
  const message = Buffer.from(`${MAC_DOMAIN}\0${binding}\0${parameter}\0${kind}\0${text}`, 'utf8');
  return message.length > MAX_MESSAGE_BYTES ? undefined : message;
}

/** The persisted spelling of `mac`. */
export function formatNoEchoMac(mac: NoEchoMac): string {
  return `${MAC_PREFIX}${mac.keyArn}:${mac.mac.toString('base64')}`;
}

/** A persisted MAC read back, or `undefined` for anything malformed. */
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
 * go-to-k/cdkd#6209: the member of a property's MAC entry that binds it to the
 * input fingerprint (`inputs-sha256:...`) of the deploy that sent the value,
 * stamped only for a property that reads more than `NoEcho` parameters and
 * whose every other input was resolved and hashed then. No parameter name can
 * spell it (CloudFormation parameter names are alphanumeric), and its value is
 * an OBJECT (`{ fingerprint }`): an older cdkd reads only string members of an
 * entry ({@link noEchoValueMacsOf}), so it never counts it, and every entry
 * it rebuilds or keeps drops it; a record it does not write keeps it beside
 * the MACs it describes.
 */
export const NOECHO_MAC_INPUT_BINDING = 'cdkd:inputs';

/** The persisted spelling of a binding member. */
export interface NoEchoMacInputBinding {
  fingerprint: string;
}

/** The input-fingerprint prefix a binding must carry (`INPUT_FINGERPRINT_PREFIX`). */
const BINDING_PREFIX = 'inputs-sha256:';

/**
 * A record's MAC-entry input bindings by property (go-to-k/cdkd#6209), read
 * tolerantly: a malformed member is no binding (the property then settles
 * only as a key reading nothing but `NoEcho` parameters would).
 */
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

/**
 * go-to-k/cdkd#7050: the member of a property's MAC entry holding the MACs of
 * the nested-child parameters the parent passed as `secret` that the property
 * reads, with the input fingerprint of the deploy that sent the value, proven
 * over them (every other input resolved and hashed). Stamped only for a key
 * the record holds masked, beside the same save's input fingerprint. Like
 * {@link NOECHO_MAC_INPUT_BINDING}, an OBJECT no parameter name can spell: an
 * older cdkd never reads it and drops it from an entry it rebuilds, which the
 * next deploy reads as no MAC (backfilled while its input fingerprint holds).
 */
export const PASSED_SECRET_MACS = 'cdkd:passed';

/** The persisted spelling of a {@link PASSED_SECRET_MACS} member. */
export interface PassedSecretMacsMember {
  fingerprint: string;
  macs: Record<string, string>;
}

/** A record's {@link PASSED_SECRET_MACS} members by property, read tolerantly (malformed: absent). */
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
 * The member a save leaves for a key whose passed-secret MACs it drops (a
 * failed update, a record written with no template): it reads as malformed,
 * so the key never reads as a record that never had one (and is never
 * backfilled, go-to-k/cdkd#7050 review).
 */
export const DROPPED_PASSED_SECRET_MACS: Readonly<{ fingerprint: string }> = Object.freeze({
  fingerprint: 'cdkd:dropped',
});

/** The record's raw {@link PASSED_SECRET_MACS} member of `key`, whatever its shape (`undefined`: none). */
export function rawPassedSecretMember(record: unknown, key: string): unknown {
  if (!isPlainRecord(record)) return undefined;
  const field = (record as { noEchoValueMacs?: unknown }).noEchoValueMacs;
  if (!isPlainRecord(field) || !Object.hasOwn(field, key)) return undefined;
  const entry = field[key];
  // An entry of any other shape is malformed: a member it may have held is unreadable.
  if (!isPlainRecord(entry)) return DROPPED_PASSED_SECRET_MACS;
  return Object.hasOwn(entry, PASSED_SECRET_MACS) ? entry[PASSED_SECRET_MACS] : undefined;
}

/**
 * go-to-k/cdkd#7050: what `key`'s passed-secret MACs say. `'absent'`: the
 * record holds no member for it (a record written before they existed, or
 * with no MAC key), whatever this run's MACs. `'unavailable'`: a member, and
 * no MAC this run for a parameter it reads. `'unusable'`: a member not bound
 * to `fingerprint` (today's input fingerprint, proven over `parameters`), not
 * naming exactly `parameters`, malformed or under another key. Else whether
 * every MAC is equal.
 */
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

/**
 * go-to-k/cdkd#7050 review: `record` with each of `members` (the plan's
 * backfill of a key whose record held no passed-secret member) written into
 * its `noEchoValueMacs` entry, beside the entry's other members. Only for a
 * key still holding none, and only bound to the input fingerprint the record
 * holds for it. A new record object; `record` is not touched.
 */
export function withPassedSecretBackfill(
  record: ResourceState,
  members: Readonly<Record<string, PassedSecretMacsMember>>
): ResourceState {
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const field = isPlainRecord(record.noEchoValueMacs) ? record.noEchoValueMacs : {};
  const next: Array<[string, unknown]> = Object.entries(field);
  let changed = false;
  for (const [key, member] of Object.entries(members)) {
    if (rawPassedSecretMember(record, key) !== undefined) continue;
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

/**
 * The plan's and the deploy's {@link PassedSecretMacSources}: `parameters`
 * (the passed-secret names, `passedSecretParametersOf`) read by a template
 * value under `conditions`, and the verdict against `macs` (the run's MACs,
 * made on the first verdict asked; `undefined` when the run has none).
 */
export function passedSecretMacSources(
  parameters: ReadonlySet<string>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  macs: () => Promise<ReadonlyMap<string, NoEchoMac> | undefined>
): PassedSecretMacSources {
  return {
    readBy: (templateValue) =>
      noEchoParametersReadBy(templateValue, {
        parameters,
        ...(conditions !== undefined && { conditions }),
      }).sort(),
    verdict: async ({ record, key, parameters: read, fingerprint }) =>
      passedSecretMacVerdict(record, key, read, fingerprint, await macs()),
    member: async (read, fingerprint) => {
      const made = noEchoValueMacsFor(read, await macs());
      return made === undefined ? undefined : { fingerprint, macs: made };
    },
  };
}

/**
 * go-to-k/cdkd#7050: the parameters of a nested child the parent passed as
 * `secret` (`passedParameterClasses`) and bound: the ones the input walk keeps
 * as written for that class alone. A `NoEcho` one (declared, or `inherited`
 * from the parent's) is left to the `NoEcho` MACs. Empty outside a nested child.
 */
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
    if (passed !== 'secret' || !Object.hasOwn(declared, name)) continue;
    if (declaresNoEcho(declared[name]) || args.inheritedNoEcho.has(name)) continue;
    if (!Object.hasOwn(args.parameterValues, name) || args.parameterValues[name] === undefined) {
      continue;
    }
    names.add(name);
  }
  return names;
}

/**
 * A record's `noEchoValueMacs`, read tolerantly: a malformed field, entry or
 * value is absent (no MAC: the property keeps the re-send). Only string
 * members are read: the input binding ({@link NOECHO_MAC_INPUT_BINDING}) is
 * an object, read by {@link noEchoMacInputBindingsOf}; a STRING member of
 * that name is malformed and counts here, so the entry names another
 * parameter set and gives no verdict.
 */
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

/**
 * What the recorded MACs of one property say about today's values:
 *
 * - `'confirmed'` — every parameter the property reads has a recorded MAC
 *   under the same key, equal (constant time) to today's: the value it was
 *   last sent is the value it would be sent now.
 * - `'changed'` — the same, with at least one MAC different: a value moved.
 * - `'none'` — no verdict (no MAC on either side, another key after a key
 *   change, or a different parameter set): the caller keeps its behaviour
 *   without one.
 */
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
    if (before.mac.length !== now.mac.length || !timingSafeEqual(before.mac, now.mac)) {
      differs = true;
    }
  }
  return differs ? 'changed' : 'confirmed';
}

/** The persisted entry for a property reading `parameters`, or `undefined` unless every one has a MAC. */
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

/** The slice of a KMS client this module calls (a test double implements it). */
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

/** What {@link NoEchoValueMacs} needs from its caller. */
export interface NoEchoValueMacsOptions {
  /** The stack's region: the key lives where the stack is bootstrapped. */
  region: string;
  /** The stack the MAC is bound to (read when the first MAC is made). */
  binding: () => string;
  /** The bound parameter values, by name. */
  values: Readonly<Record<string, unknown>>;
  /** The `NoEcho` parameter names (a nested child's inherited ones too). */
  parameters: ReadonlySet<string>;
  logger: { debug(message: string): void; info(message: string): void };
  /** Builds the KMS client; a real one in the stack's region by default. */
  client?: () => NoEchoMacClient;
  /**
   * go-to-k/cdkd#7270: creates the key when the first `GenerateMac` finds
   * none (a deploy only); {@link ensureNoEchoMacKeyForDeploy} by default.
   */
  ensureKey?: () => Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }>;
  /** `'diff'`: a failure is logged at debug in the preview's words, not the deploy's. */
  purpose?: 'deploy' | 'diff';
}

/**
 * One deploy's (or diff's) MACs of its `NoEcho` parameter values, made on the
 * first {@link macs} call and memoized for the run.
 */
export class NoEchoValueMacs {
  private pending: Promise<ReadonlyMap<string, NoEchoMac> | undefined> | undefined;
  private result: ReadonlyMap<string, NoEchoMac> | undefined;
  private readonly options: NoEchoValueMacsOptions;
  /** A round found no key and was not allowed to create one. */
  private keyMissing = false;
  private createChained = false;

  constructor(options: NoEchoValueMacsOptions) {
    this.options = options;
  }

  /**
   * The run's MACs by parameter name, or `undefined` when there are none.
   * Never rejects. go-to-k/cdkd#7270: only a caller about to create or update
   * a resource passes `createKey` (never the plan, a `--dry-run` or `cdkd
   * diff`), so a missing key is created by a deploy that provisions: a round
   * that found no key without it is made again once such a caller asks.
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

  /** The MACs once {@link macs} has settled (the save reads them synchronously). */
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
      const message = noEchoMacMessage(binding, name, values[name]);
      if (message !== undefined) messages.push([name, message]);
    }
    if (messages.length === 0) return undefined;
    let failure = await this.attempt(NOECHO_MAC_KEY_ALIAS, messages);
    if (!('error' in failure)) {
      if (failure.macs !== undefined)
        for (const mac of failure.macs.values()) noteNoEchoMacKeyUsed(mac.keyArn);
      return failure.macs;
    }
    // NotFound: no alias. KMSInvalidState: it names a key pending deletion.
    const noUsableKey =
      failure.error === 'NotFoundException' || failure.error === 'KMSInvalidStateException';
    if (this.options.purpose !== 'diff' && noUsableKey) {
      // go-to-k/cdkd#7270: no key in this account and region yet. Only a
      // provisioning caller creates it; the plan's round says nothing.
      if (!createKey) {
        this.keyMissing = true;
        return undefined;
      }
      // `ensureNoEchoMacKey` reports its own failure. The MACs are made with
      // the key it names, not through an alias just created.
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
      // A read-only diff role often lacks the permission the deploy role
      // has: the preview says so at debug and compares as before.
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

  /**
   * One round of MACs under `keyId`: the first call resolves it to the key's
   * ARN, the rest name that ARN, so every MAC of the run comes from the same
   * key. `error` (a name, never a message) when the first call failed.
   */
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
      // Settled one by one: a parameter whose call failed (a throttle) has no
      // MAC, and only a property reading it loses its verdict and its entry.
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

/** An error's `name` when it is a plain identifier, never its message. */
function errorNameOf(error: unknown, aborted: boolean): string {
  if (aborted) return 'TimeoutError';
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}

/**
 * What the MAC message binds a stack by: its stack instance id when the record
 * has one, else its name and region (a legacy stack, forever). The deploy and
 * `cdkd diff` derive it alike, so a MAC one stamps the other can compare.
 */
export function noEchoMacBinding(
  stackInstanceId: string | undefined,
  stackName: string,
  region: string
): string {
  return stackInstanceId !== undefined
    ? `instance\0${stackInstanceId}`
    : `legacy\0${stackName}\0${region}`;
}

/**
 * The run's {@link NoEchoValueMacs}, or `undefined` when the template declares
 * no `NoEcho` parameter (and no nested-child parameter inherits one): such a
 * stack never builds a KMS client.
 */
export function createNoEchoValueMacs(args: {
  template: { Parameters?: unknown };
  parameterValues: Readonly<Record<string, unknown>>;
  inherited?: ReadonlySet<string>;
  /**
   * go-to-k/cdkd#7050: a nested child's passed-secret parameters
   * ({@link passedSecretParametersOf}): MACed with the same key and message,
   * read only by a masked key's passed-secret verdict and stamp.
   */
  passedSecret?: ReadonlySet<string>;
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
    logger: args.logger,
    ...(args.client !== undefined && { client: args.client }),
    ...(args.purpose !== undefined && { purpose: args.purpose }),
  });
}

/**
 * The NoEcho parameters `templateValue` reads, sorted, or `[]` with no
 * sources. The ONE answer to "which MACs does this property need", for the
 * save, the deploy's comparison and `cdkd diff`.
 */
export function noEchoMacParametersOf(
  templateValue: unknown,
  sources: NoEchoPositionSources | undefined
): string[] {
  if (sources === undefined || sources.parameters.size === 0) return [];
  return noEchoParametersReadBy(templateValue, sources).sort();
}

/**
 * The save's stamp (go-to-k/cdkd#6146): `persisted` with its `noEchoValueMacs`
 * rebuilt when `writtenBag` (the in-memory record's `properties`) was written
 * by this deploy, one entry per top-level property of `templateProps` that
 * reads a `NoEcho` parameter and has every MAC in `current`. A property in
 * `kept` (the provider left it unsent, go-to-k/cdkd#6140's stop-gap) keeps
 * its previous entry, which still describes what AWS holds, its input
 * binding included. A record this deploy did not write (a skip, a failed
 * update) carries its field as it was.
 *
 * `inputBindings` (go-to-k/cdkd#6209): per property, the input fingerprint
 * THIS deploy resolved it with, present only when every non-`NoEcho` input
 * was resolved and hashed; a rebuilt entry carries it beside its MACs, so the
 * binding is always the one of the deploy whose value the MACs describe. It
 * is stamped only while equal to the input fingerprint `persisted` itself
 * holds for the key (`maskedPropertyInputFingerprints`, stamped by the same
 * save): that stamp refuses a template whose text holds a secret's value, so
 * the binding never hashes one either.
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
  // go-to-k/cdkd#7050 review: a key whose record held a passed-secret member
  // never reads as one that held none (the backfill fires once per record):
  // with no new member, the save carries the previous one, or a dropped one.
  const droppedPassed = (field: unknown): Array<[string, Record<string, unknown>]> =>
    isPlainRecord(field)
      ? Object.keys(field)
          .filter((key) => rawPassedSecretMember(persisted, key) !== undefined)
          .map((key) => [key, { [PASSED_SECRET_MACS]: { ...DROPPED_PASSED_SECRET_MACS } }])
      : [];
  if (templateProps === undefined) {
    // Written, with no template to read: nothing vouches for a carried entry.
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
  // Read only when a kept entry or a binding needs them.
  let previousBindings: Map<string, string> | undefined;
  let stamped: ReadonlyMap<string, string> | undefined;
  type Entry = Record<string, string | NoEchoMacInputBinding | PassedSecretMacsMember>;
  const entries: Array<[string, Entry]> = [];
  const withBinding = (entry: Record<string, string>, fingerprint: string | undefined): Entry =>
    fingerprint === undefined ? entry : { ...entry, [NOECHO_MAC_INPUT_BINDING]: { fingerprint } };
  for (const key of Object.keys(templateProps)) {
    // go-to-k/cdkd#7050: this deploy's passed-secret MACs of the key, only
    // while bound to the input fingerprint this same save stamps for it (so
    // only for a key it records masked, its inputs hashed from no secret).
    const passed = passedSecrets?.get(key);
    const previousPassed = rawPassedSecretMember(persisted, key);
    if (passed !== undefined || previousPassed !== undefined) {
      stamped ??= maskedPropertyInputFingerprintsOf(persisted);
    }
    // Unsent, the previous member (still what AWS was last sent with, or
    // unusable: never read as absent, go-to-k/cdkd#7050 review).
    const carriedPassed: Entry =
      previousPassed === undefined
        ? {}
        : { [PASSED_SECRET_MACS]: previousPassed as PassedSecretMacsMember };
    // Sent with no new member (no MAC this run): the previous member only
    // while bound to the input fingerprint this save stamps, so still what
    // was sent. One bound to an older fingerprint would read unusable on
    // every deploy; the key is left with none, which the next run holding
    // the MACs backfills once (go-to-k/cdkd#7050 review).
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
      // Unsent: today's passed-secret MACs describe nothing AWS holds, so the
      // key carries its previous member, as its `NoEcho` MACs (go-to-k/cdkd#7050).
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
