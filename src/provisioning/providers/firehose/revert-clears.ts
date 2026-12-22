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
 * and reads back as sent, never as absent, so the drift comparison folds it to
 * the unset member ({@link canonicalizeClearedMembers}). An empty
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

/** `block` with each member it lacks and `live` holds set to its clearing value. */
function withClears(block: Bag, live: Bag, clears: Readonly<Record<string, string>>): Bag {
  const out = { ...block };
  for (const [member, cleared] of Object.entries(clears)) {
    const held = live[member];
    if (out[member] === undefined && held !== undefined && held !== '' && held !== cleared) {
      out[member] = cleared;
    }
  }
  return out;
}

function withLoggingClears(block: Bag, live: Bag): Bag {
  const liveLogging = live[LOGGING_KEY];
  const logging = block[LOGGING_KEY] ?? {};
  if (!isPlainRecord(liveLogging) || !isPlainRecord(logging)) return block;
  const cleared = withClears(logging, liveLogging, LOGGING_MEMBER_CLEARS);
  if (cleared['Enabled'] === undefined && liveLogging['Enabled'] === true) {
    cleared['Enabled'] = false;
  }
  return Object.keys(cleared).length === 0 ? block : { ...block, [LOGGING_KEY]: cleared };
}

function withS3Clears(block: Bag, live: Bag): Bag {
  return withLoggingClears(withClears(block, live, S3_MEMBER_CLEARS), live);
}

/**
 * A revert's desired bag with the clearing value of every member it leaves out
 * and AWS holds (`live`, the read the revert was built from). A member the
 * bag names is never touched. An absent or empty nested S3 block stays as it
 * is: it is no destination to write to. Never mutates.
 */
export function withClearedMembersForRevert(desired: Bag, live: Bag): Bag {
  const out = { ...desired };
  for (const [key, dest] of destinationEntries(desired)) {
    const liveDest = live[key];
    if (!isPlainRecord(liveDest)) continue;
    const isS3 = S3_DESTINATION_KEYS.has(key);
    const next = isS3 ? withS3Clears(dest, liveDest) : { ...withLoggingClears(dest, liveDest) };
    for (const nestedKey of NESTED_S3_KEYS) {
      const nested = dest[nestedKey];
      const liveNested = liveDest[nestedKey];
      if (!isPlainRecord(nested) || !isPlainRecord(liveNested)) continue;
      if (Object.keys(nested).length > 0) next[nestedKey] = withS3Clears(nested, liveNested);
    }
    // ExtendedS3 spells "no processing" as `{}`, handled where it is sent (#7019).
    const liveProcessing = liveDest[PROCESSING_KEY];
    if (
      !isS3 &&
      dest[PROCESSING_KEY] === undefined &&
      isPlainRecord(liveProcessing) &&
      liveProcessing['Enabled'] === true
    ) {
      next[PROCESSING_KEY] = { Enabled: false };
    }
    out[key] = next;
  }
  return out;
}

/** `block` without the members holding their clearing value; by identity when none does. */
function withoutCleared(block: Bag, clears: Readonly<Record<string, string>>): Bag {
  const cleared = Object.entries(clears).filter(
    ([member, value]) => block[member] === value || block[member] === ''
  );
  if (cleared.length === 0) return block;
  const out = { ...block };
  for (const [member] of cleared) delete out[member];
  return out;
}

function foldLogging(block: Bag): Bag {
  const logging = block[LOGGING_KEY];
  if (!isPlainRecord(logging)) return block;
  const folded = withoutCleared(logging, LOGGING_MEMBER_CLEARS);
  return folded === logging ? block : { ...block, [LOGGING_KEY]: folded };
}

function foldS3(block: Bag): Bag {
  return foldLogging(withoutCleared(block, S3_MEMBER_CLEARS));
}

/**
 * The drift comparison's view of a cleared member, applied to BOTH sides: a
 * member holding its clearing value means what the never-set, absent one
 * means. On a destination other than S3, a disabled processing block without a
 * processor is the absent block (the S3 one is folded to its `{}` placeholder
 * by `canonicalizeDisabledExtendedS3Blocks`). Returns the input by identity
 * when nothing applies.
 */
export function canonicalizeClearedMembers(properties: Bag): Bag {
  let out: Bag | undefined;
  for (const [key, dest] of destinationEntries(properties)) {
    const isS3 = S3_DESTINATION_KEYS.has(key);
    let next = isS3 ? foldS3(dest) : foldLogging(dest);
    for (const nestedKey of NESTED_S3_KEYS) {
      const nested = next[nestedKey];
      if (!isPlainRecord(nested)) continue;
      const folded = foldS3(nested);
      if (folded !== nested) next = { ...next, [nestedKey]: folded };
    }
    const processing = next[PROCESSING_KEY];
    if (!isS3 && isPlainRecord(processing) && isDisabledWithoutProcessors(processing)) {
      const { [PROCESSING_KEY]: _disabled, ...rest } = next;
      next = rest;
    }
    if (next === dest) continue;
    out ??= { ...properties };
    out[key] = next;
  }
  return out ?? properties;
}

function isDisabledWithoutProcessors(block: Bag): boolean {
  return (
    block['Enabled'] === false &&
    Object.entries(block).every(
      ([member, value]) =>
        member === 'Enabled' ||
        (member === 'Processors' && Array.isArray(value) && value.length === 0)
    )
  );
}
