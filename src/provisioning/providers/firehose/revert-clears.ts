import { isDeepStrictEqual } from 'node:util';
import { isPlainRecord } from './shared.js';

/**
 * go-to-k/cdkd#8845: the destination members `UpdateDestination` keeps when a
 * request omits them (it merges), and the value that clears each one. A deploy
 * omits a removed member, as CloudFormation keeps it live too (#1160); a
 * `cdkd drift --revert` has to clear a member set outside cdkd, so it sends
 * the clearing value.
 *
 * Measured in us-east-1 on 2026-12-22 on an ExtendedS3 destination, its S3
 * backup and a Splunk destination's S3 configuration: each value is accepted
 * and reads back as sent, never as absent, so the drift comparison reads both as
 * unset ({@link withUnsetSpelledAsBaseline}). An empty
 * `CustomTimeZone` is refused; `UTC` is the service default.
 */
const S3_MEMBER_CLEARS: Readonly<Record<string, string>> = {
  Prefix: '',
  ErrorOutputPrefix: '',
  FileExtension: '',
  CustomTimeZone: 'UTC',
};

/** The members of `CloudWatchLoggingOptions`, at the destination and inside each S3 block. */
const LOGGING_MEMBER_CLEARS: Readonly<Record<string, string>> = {
  LogGroupName: '',
  LogStreamName: '',
};

const LOGGING_KEY = 'CloudWatchLoggingOptions';
const PROCESSING_KEY = 'ProcessingConfiguration';

/** The destinations whose own block has the S3 members. */
const S3_DESTINATION_KEYS: ReadonlySet<string> = new Set([
  'ExtendedS3DestinationConfiguration',
  'S3DestinationConfiguration',
]);

/** The S3 blocks a destination nests. */
const NESTED_S3_KEYS = ['S3Configuration', 'S3BackupConfiguration'] as const;

type Bag = Record<string, unknown>;

/** A destination block of a Firehose property bag, by key. */
function destinationEntries(properties: Bag): Array<[string, Bag]> {
  return Object.entries(properties).filter(
    (entry): entry is [string, Bag] =>
      entry[0].endsWith('DestinationConfiguration') && isPlainRecord(entry[1])
  );
}

/** `block` with each member it lacks, `live` holds and `declared` does not name cleared. */
function withClears(
  block: Bag,
  live: Bag,
  declared: unknown,
  clears: Readonly<Record<string, string>>
): Bag {
  const out = { ...block };
  for (const [member, cleared] of Object.entries(clears)) {
    if (out[member] !== undefined || declaredAt(declared, member) !== undefined) continue;
    if (!isUnsetMember(live[member], cleared)) out[member] = cleared;
  }
  return out;
}

function withLoggingClears(block: Bag, live: Bag, declared: unknown): Bag {
  const liveLogging = live[LOGGING_KEY];
  const logging = block[LOGGING_KEY] ?? {};
  if (!isPlainRecord(liveLogging) || !isPlainRecord(logging)) return block;
  const declaredLogging = declaredAt(declared, LOGGING_KEY);
  const cleared = withClears(logging, liveLogging, declaredLogging, LOGGING_MEMBER_CLEARS);
  if (
    cleared['Enabled'] === undefined &&
    declaredAt(declaredLogging, 'Enabled') === undefined &&
    liveLogging['Enabled'] === true
  ) {
    cleared['Enabled'] = false;
  }
  return Object.keys(cleared).length === 0 ? block : { ...block, [LOGGING_KEY]: cleared };
}

function withS3Clears(block: Bag, live: Bag, declared: unknown): Bag {
  return withLoggingClears(withClears(block, live, declared, S3_MEMBER_CLEARS), live, declared);
}

/**
 * A revert's desired bag with the clearing value of every member it leaves out
 * and AWS holds (`live`, the read the revert was built from). A member the
 * bag names is never touched, nor one the recorded template (`declared`)
 * names: a baseline captured before cdkd read that member lacks it although
 * the deploy set it. An absent or empty nested S3 block stays as it is: it is
 * no destination to write to. Never mutates.
 */
export function withClearedMembersForRevert(desired: Bag, live: Bag, declared: Bag): Bag {
  const out = { ...desired };
  for (const [key, dest] of destinationEntries(desired)) {
    const liveDest = live[key];
    if (!isPlainRecord(liveDest)) continue;
    const isS3 = S3_DESTINATION_KEYS.has(key);
    // AWS reads both S3 shapes back as ExtendedS3 (go-to-k/cdkd#8448).
    const declaredDest =
      declared[key] ??
      (isS3 ? [...S3_DESTINATION_KEYS].map((k) => declared[k]).find(isPlainRecord) : undefined);
    const next = {
      ...(isS3
        ? withS3Clears(dest, liveDest, declaredDest)
        : withLoggingClears(dest, liveDest, declaredDest)),
    };
    for (const nestedKey of NESTED_S3_KEYS) {
      const nested = dest[nestedKey];
      const liveNested = liveDest[nestedKey];
      if (!isPlainRecord(nested) || !isPlainRecord(liveNested)) continue;
      if (Object.keys(nested).length > 0) {
        next[nestedKey] = withS3Clears(nested, liveNested, declaredAt(declaredDest, nestedKey));
      }
    }
    // ExtendedS3 spells "no processing" as `{}`, handled where it is sent (#7019).
    const liveProcessing = liveDest[PROCESSING_KEY];
    if (
      !isS3 &&
      dest[PROCESSING_KEY] === undefined &&
      declaredAt(declaredDest, PROCESSING_KEY) === undefined &&
      isPlainRecord(liveProcessing) &&
      liveProcessing['Enabled'] === true
    ) {
      next[PROCESSING_KEY] = { Enabled: false };
    }
    out[key] = next;
  }
  return out;
}

function declaredAt(declared: unknown, member: string): unknown {
  return isPlainRecord(declared) ? declared[member] : undefined;
}

function isUnsetMember(value: unknown, cleared: string): boolean {
  return value === undefined || value === '' || value === cleared;
}

/** No logging: absent, `{}`, or not enabled and naming no group or stream. */
function isUnsetLogging(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(([member, held]) =>
      member === 'Enabled'
        ? held === false
        : Object.hasOwn(LOGGING_MEMBER_CLEARS, member) && held === ''
    )
  );
}

/**
 * The members AWS adds to a DISABLED block once it has ever been written
 * (go-to-k/cdkd#7019, measured): `ProcessingConfiguration: { Enabled: false }`
 * reads back with `Processors: []`, and `DynamicPartitioningConfiguration`
 * gains `RetryOptions.DurationInSeconds: 300`. AWS cannot delete a block, so
 * this is what a block switched off means: the never-set one.
 */
const DISABLED_BLOCK_FILLS: Readonly<Record<string, Readonly<Bag>>> = {
  [PROCESSING_KEY]: { Processors: [] },
  DataFormatConversionConfiguration: {},
  DynamicPartitioningConfiguration: { RetryOptions: { DurationInSeconds: 300 } },
};

/** Equal by content: a side whose secrets were resolved is rebuilt without a prototype. */
function sameValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(structuredClone(a), structuredClone(b));
}

/** Absent, `{}`, or `Enabled: false` with nothing but AWS's fills. */
function isUnsetBlock(value: unknown, fills: Readonly<Bag>): boolean {
  if (value === undefined) return true;
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).length === 0) return true;
  return (
    value['Enabled'] === false &&
    Object.entries(value).every(
      ([member, held]) =>
        member === 'Enabled' || (Object.hasOwn(fills, member) && sameValue(held, fills[member]))
    )
  );
}

/** Give `aws[key]` the baseline's spelling when `isUnset` holds for both sides. */
function align(baseline: Bag, aws: Bag, key: string, isUnset: (value: unknown) => boolean): Bag {
  const recorded = baseline[key];
  if (!isUnset(recorded) || !isUnset(aws[key]) || sameValue(recorded, aws[key])) return aws;
  const out = { ...aws };
  if (recorded === undefined) delete out[key];
  else out[key] = recorded;
  return out;
}

function alignMembers(baseline: Bag, aws: Bag, clears: Readonly<Record<string, string>>): Bag {
  let out = aws;
  for (const [member, cleared] of Object.entries(clears)) {
    out = align(baseline, out, member, (value) => isUnsetMember(value, cleared));
  }
  return out;
}

function alignLogging(baseline: Bag, aws: Bag): Bag {
  const out = align(baseline, aws, LOGGING_KEY, isUnsetLogging);
  const recorded = baseline[LOGGING_KEY];
  const live = out[LOGGING_KEY];
  if (!isPlainRecord(recorded) || !isPlainRecord(live)) return out;
  const aligned = alignMembers(recorded, live, LOGGING_MEMBER_CLEARS);
  return aligned === live ? out : { ...out, [LOGGING_KEY]: aligned };
}

function alignS3(baseline: Bag, aws: Bag): Bag {
  return alignLogging(baseline, alignMembers(baseline, aws, S3_MEMBER_CLEARS));
}

/**
 * `aws` with every member that is unset there AND in `baseline` spelled as the
 * baseline spells it, so a cleared member compares equal to a never-set one.
 * Both sides decide: a value the baseline declares, `UTC` or `''` included,
 * stays compared, so a change to it outside cdkd is reported on a template
 * baseline too, where only the baseline's own members are walked. The baseline
 * is never rewritten. Returns `aws` by identity when nothing applies.
 */
export function withUnsetSpelledAsBaseline(baseline: Bag, aws: Bag): Bag {
  let out = aws;
  for (const [key, liveDest] of destinationEntries(aws)) {
    const recorded = baseline[key];
    if (!isPlainRecord(recorded)) continue;
    const isS3 = S3_DESTINATION_KEYS.has(key);
    let next = isS3 ? alignS3(recorded, liveDest) : alignLogging(recorded, liveDest);
    for (const nestedKey of NESTED_S3_KEYS) {
      const recordedNested = recorded[nestedKey];
      const nested = next[nestedKey];
      if (!isPlainRecord(recordedNested) || !isPlainRecord(nested)) continue;
      const aligned = alignS3(recordedNested, nested);
      if (aligned !== nested) next = { ...next, [nestedKey]: aligned };
    }
    for (const [blockKey, fills] of Object.entries(DISABLED_BLOCK_FILLS)) {
      next = align(recorded, next, blockKey, (value) => isUnsetBlock(value, fills));
    }
    if (next !== liveDest) out = { ...out, [key]: next };
  }
  return out;
}
