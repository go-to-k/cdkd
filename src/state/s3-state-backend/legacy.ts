import { renameSnapshotKeysOnLoad } from '../../provisioning/readback-key-aliases.js';
import { settleRecordedPolicies } from '../recorded-policies.js';
import type { S3StateBackend } from '../s3-state-backend.js';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  STATE_SCHEMA_VERSIONS_READABLE,
  classifyStateRecordAccess,
  describeRegionValueKind,
  markReadOnlyState,
  stackInstanceIdCarriedFrom,
  type StackState,
} from '../../types/state.js';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, verboseAwareText } from '../../utils/aws-failure-text.js';
import { describeJsonParseFailure, utf8ByteLength } from '../../utils/json-parse-failure.js';
import { UNRENDERABLE } from '../lock-contention-message.js';
import { StateError } from '../../utils/error-handler.js';
import { type LegacyStateProbe, legacyProbeBelongsTo, isNoSuchKey } from './shared.js';

/**
 * The S3 key's region is authoritative over the body's. Replace, never refuse: recovery commands
 * share this read path.
 */
export function adoptKeyRegion(
  this: S3StateBackend,
  state: StackState,
  region: string,
  shownStackName: string,
  shownRegionName: string
): { state: StackState; divergentBodyRegion?: unknown } {
  const raw = (state as { region?: unknown }).region;
  if (raw === region) return { state };
  if (raw === undefined) {
    return { state: { ...state, ...stackInstanceIdCarriedFrom(state), region } };
  }

  // Never print the body's region value above debug: it could steer a destructive command to a
  // wrong region.
  const kind = describeRegionValueKind(raw);
  this.logger.warn(
    `State record for stack ${shownStackName} carries a 'region' of its own (${kind}) that ` +
      `is not the region of the S3 key it was read from (${shownRegionName}). cdkd stamps ` +
      `the key's region into every record it writes, so this record was not written by cdkd. ` +
      `Continuing against ${shownRegionName} — the key is authoritative. ` +
      safeMsg`${verboseAwareText('Re-run with --verbose to see the recorded value, where it has one to show.', 'The recorded value is in the debug output, where it has one to show.')}`
  );
  this.logger.debug(
    `State record for stack ${shownStackName} carries body region ` +
      (displaySafe(raw, { asciiOnly: true }) === ''
        ? `${kind}, which renders as nothing — its kind above is the whole of it.`
        : `${displayIdent(raw)}.`)
  );
  return {
    state: { ...state, ...stackInstanceIdCarriedFrom(state), region },
    divergentBodyRegion: raw,
  };
}

export async function probeLegacyState(
  this: S3StateBackend,
  stackName: string
): Promise<LegacyStateProbe> {
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: this.getLegacyStateKey(stackName),
      })
    );
    if (!response.Body) {
      this.logger.debug(
        `Legacy state probe for ${this.displayName(stackName)}: response carried no body`
      );
      return { kind: 'unreadable', reason: 'the response carried no body' };
    }
    const bodyString = await response.Body.transformToString();
    const state = JSON.parse(bodyString) as Partial<StackState>;
    // Must mirror `tryGetLegacy`'s gate: falsy region is readable anywhere; a truthy non-string is
    // refused everywhere.
    const raw = (state as { region?: unknown }).region;
    if (!raw) return { kind: 'no-region' };
    if (typeof raw !== 'string') {
      this.logger.debug(
        `Legacy state probe for ${this.displayName(stackName)}: ` +
          `'region' is ${typeof raw}, not a string`
      );
      return { kind: 'unreadable', reason: `its 'region' field is ${typeof raw}, not a string` };
    }
    return { kind: 'region', region: raw };
  } catch (error) {
    if (isNoSuchKey(error)) return { kind: 'absent' };
    // `reason` must be a class name, never a message: a `JSON.parse` error quotes the body.
    const { detail } = describeAwsFailure(error);
    this.logger.debug(
      `Could not read legacy state region for ${this.displayName(stackName)}: ` +
        `${displaySafe(detail, { asciiOnly: true }) || UNRENDERABLE}`
    );
    const cls = error instanceof Error && error.name ? error.name : 'an unknown error';
    return { kind: 'unreadable', reason: displaySafe(cls, { asciiOnly: true }) || UNRENDERABLE };
  }
}

export async function readLegacyRegion(
  this: S3StateBackend,
  stackName: string
): Promise<string | undefined> {
  const probe = await this.probeLegacyState(stackName);
  return probe.kind === 'region' ? probe.region : undefined;
}

/** `unreadable` is not `no-region`: a failed read must never authorise a delete. */
export async function legacyBelongsToRegion(
  this: S3StateBackend,
  stackName: string,
  region: string
): Promise<boolean> {
  return legacyProbeBelongsTo(await this.probeLegacyState(stackName), region);
}

export async function tryGetLegacy(
  this: S3StateBackend,
  stackName: string,
  region: string,
  options: StateReadOptions = {}
): Promise<{ state: StackState; etag: string } | null> {
  try {
    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: this.getLegacyStateKey(stackName),
      })
    );

    if (!response.Body || !response.ETag) {
      return null;
    }

    const bodyString = await response.Body.transformToString();
    const state = this.parseStateBody(bodyString, stackName, options);

    if (state.region && state.region !== region) {
      this.logger.debug(
        `Legacy state for stack ${this.displayName(stackName)} has region ` +
          `${displayIdent(state.region)}, not ${displayIdent(region)} — skipping legacy fallback.`
      );
      return null;
    }

    // Drop a falsy or non-string region rather than adopt the caller's: the legacy key names none.
    const legacyRegion = (state as { region?: unknown }).region;
    if (legacyRegion !== undefined && (typeof legacyRegion !== 'string' || legacyRegion === '')) {
      this.logger.debug(
        `Legacy state for stack ${this.displayName(stackName)} names no usable region ` +
          `(${describeRegionValueKind(legacyRegion)}); reading it as region-less.`
      );
      const { region: _dropped, ...withoutRegion } = state;
      return { state: withoutRegion, etag: response.ETag };
    }

    return { state, etag: response.ETag };
  } catch (error) {
    if (isNoSuchKey(error)) return null;
    throw this.wrapS3Failure(
      error,
      (text) =>
        new StateError(
          `Failed to get legacy state for stack ${this.displayName(stackName)}: ${text}`,
          error instanceof Error ? error : undefined
        )
    );
  }
}

export interface StateReadOptions {
  readOnly?: boolean;
  /** Never log or persist `bodyText`. */
  retainBodyText?: boolean;
}

export function parseStateBody(
  this: S3StateBackend,
  bodyString: string,
  stackName: string,
  options: StateReadOptions = {}
): StackState {
  let root: unknown;
  try {
    root = JSON.parse(bodyString);
  } catch (error) {
    this.logger.debug(
      safeMsg`State file for stack ${this.displayName(stackName)} failed to parse: ${displaySafe(describeAwsFailure(error).detail, { asciiOnly: true }) || UNRENDERABLE}`
    );
    // No `cause`: the `SyntaxError` quotes the body. `scripts/check-docs-error-strings.ts` derives
    // the docs' message from here.
    throw new StateError(
      `State file for stack ${this.displayName(stackName)} is not valid JSON: ` +
        `${describeJsonParseFailure(error, utf8ByteLength(bodyString))}`
    );
  }

  // Beyond the root shape and schema version, do not validate or normalize the record here:
  // recovery commands must still read broken records.
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    const got = root === null ? 'null' : Array.isArray(root) ? 'an array' : `a ${typeof root}`;
    throw new StateError(
      `State file for stack ${this.displayName(stackName)} is not a JSON object (it parses to ${got}), ` +
        `so cdkd cannot read it as a state record.`
    );
  }
  const parsed = root as StackState;

  const v = parsed.version;
  const access = classifyStateRecordAccess(
    v,
    (parsed as { minReaderVersion?: unknown }).minReaderVersion
  );
  if (access.kind === 'read-only') {
    if (options.readOnly === true) return markReadOnlyState(parsed, access.version);
    throw new StateError(
      `State for stack ${this.displayName(stackName)} was written by a newer cdkd ` +
        `(state schema version ${access.version}). This cdkd binary can read it but must not ` +
        `write it: a write would drop the fields it does not know. ` +
        `Upgrade cdkd to a version that supports schema ${access.version}.`
    );
  }
  if (access.kind === 'unsupported') {
    const vShown: unknown = v;
    const shown =
      displaySafe(vShown === null ? 'null' : vShown, { asciiOnly: true }) || UNRENDERABLE;
    throw new StateError(
      `Unsupported state schema version ${shown} for stack ${this.displayName(stackName)}. ` +
        `This cdkd binary supports versions ${STATE_SCHEMA_VERSIONS_READABLE.join(', ')}. ` +
        `Upgrade cdkd to a version that supports schema ${shown}.`
    );
  }

  renameSnapshotKeysOnLoad(parsed);
  settleRecordedPolicies(parsed);
  return parsed;
}
