import { isDeepStrictEqual } from 'node:util';
import { isPlainRecord } from './shared.js';

/** Each clearing value reads back as sent, never as absent. AWS refuses an empty `CustomTimeZone`. */
const S3_MEMBER_CLEARS: Readonly<Record<string, string>> = {
  Prefix: '',
  ErrorOutputPrefix: '',
  FileExtension: '',
  CustomTimeZone: 'UTC',
};

const LOGGING_MEMBER_CLEARS: Readonly<Record<string, string>> = {
  LogGroupName: '',
  LogStreamName: '',
};

const LOGGING_KEY = 'CloudWatchLoggingOptions';
const PROCESSING_KEY = 'ProcessingConfiguration';

const S3_DESTINATION_KEYS: ReadonlySet<string> = new Set([
  'ExtendedS3DestinationConfiguration',
  'S3DestinationConfiguration',
]);

const NESTED_S3_KEYS = ['S3Configuration', 'S3BackupConfiguration'] as const;

type Bag = Record<string, unknown>;

function destinationEntries(properties: Bag): Array<[string, Bag]> {
  return Object.entries(properties).filter(
    (entry): entry is [string, Bag] =>
      entry[0].endsWith('DestinationConfiguration') && isPlainRecord(entry[1])
  );
}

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
 * Never clears a member the template (`declared`) names: a baseline captured before cdkd read
 * that member lacks it. An empty nested S3 block stays empty: it is no destination to write to.
 */
export function withClearedMembersForRevert(desired: Bag, live: Bag, declared: Bag): Bag {
  const out = { ...desired };
  for (const [key, dest] of destinationEntries(desired)) {
    const liveDest = live[key];
    if (!isPlainRecord(liveDest)) continue;
    const isS3 = S3_DESTINATION_KEYS.has(key);
    // AWS reads both S3 shapes back as ExtendedS3.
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
    // ExtendedS3 spells "no processing" as `{}`, converted where it is sent.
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

/** AWS adds these to a disabled block and cannot delete it, so such a block means never set. */
const DISABLED_BLOCK_FILLS: Readonly<Record<string, Readonly<Bag>>> = {
  [PROCESSING_KEY]: { Processors: [] },
  DataFormatConversionConfiguration: {},
  DynamicPartitioningConfiguration: { RetryOptions: { DurationInSeconds: 300 } },
};

/** Cloned first: a side whose secrets were resolved has no prototype, which strict equality compares. */
function sameValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(structuredClone(a), structuredClone(b));
}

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
 * Both sides must be unset: a declared `UTC` or `''` stays compared, so a change to it is reported.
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
