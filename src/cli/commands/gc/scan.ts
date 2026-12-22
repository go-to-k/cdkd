import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { Logger } from '../../../types/config.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { BootstrapMarker } from '../../../assets/asset-storage.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  parseStateKey,
  isPasteableIdent,
  STATE_KEY_MAX_CODE_POINTS,
  STATE_FILE_SUFFIX,
  DEFAULT_STATE_PREFIX,
  assetSourceSuffixOf,
  unsettledDuringScan,
  listKeysForRefusal,
  type ListedStateObject,
} from '../state-file-keys.js';
import { displayIdent, displaySafe, safeMsg, UNRENDERABLE } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { accountArgs, withheldAccountClause } from '../../../state/malformed-resources-bag.js';
import { collectAssetReferences, type AssetReferences } from './asset-references.js';
import {
  collectRetainedSignalReferences,
  collectSignalReferences,
} from './wait-condition-signals.js';

const RETAINED_FILE_SUFFIX = '/retained.json';

function sourceScanRefusal(key: string): CdkdError {
  return new CdkdError(
    `${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} is not valid JSON — ` +
      `aborting: a pending 'cdkd rollback' restores the assets it names, and gc must know every ` +
      `referenced asset before deleting anything. Repair it, or remove it to discard that ` +
      `stack's pending rollback (inspect the object at that key), then re-run.`,
    'GC_STATE_UNREADABLE'
  );
}

function otherAssetSourceKeys(keys: string[]): string[] {
  return keys.filter((k) => {
    const suffix = assetSourceSuffixOf(k);
    return suffix !== undefined && suffix !== STATE_FILE_SUFFIX;
  });
}

async function collectOtherSourceReferences(
  stateBackend: Pick<S3StateBackend, 'getRawObject'>,
  keys: string[],
  marker: BootstrapMarker,
  refs: AssetReferences
): Promise<void> {
  for (const key of keys) {
    const body = await stateBackend.getRawObject(key);
    if (body === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // No cause: V8's SyntaxError quotes the body.
      throw sourceScanRefusal(key);
    }
    collectAssetReferences(parsed, marker, refs);
  }
}

function sourcesUnsettledRefusal(changed: string[], locked: string[]): CdkdError {
  return new CdkdError(
    `A deploy or rollback ran while gc scanned the state bucket (${locked.length} lock(s), ` +
      `${changed.length} state file(s) or rollback journal(s) changed) — aborting before ` +
      `deleting anything: it can move an asset between a stack's state.json and its rollback ` +
      `journal, and a scan that read them at different times can miss it. Re-run gc once it ` +
      `finished.\n${listKeysForRefusal([...changed, ...locked])}`,
    changed.length === 0 ? 'GC_LOCKED' : 'GC_STATE_CHANGED'
  );
}

/** Name the key and container, never a value: the state document is untrusted and may hold secrets. */
function signalScanRefusal(key: string, reason: string): CdkdError {
  return new CdkdError(
    `${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} cannot be read for ` +
      `wait condition handle references (${reason}) — aborting: gc must know every handle ` +
      `that references a signal object before deleting any, and one could be hidden there. ` +
      `Repair or remove the malformed file (inspect the object at that key), then re-run.`,
    'GC_STATE_UNREADABLE'
  );
}

async function collectRetainedReferences(
  stateBackend: Pick<S3StateBackend, 'listRawKeys' | 'getRawObject'>,
  bucket: string,
  referenced: Set<string>,
  logger: Logger
): Promise<void> {
  const keys = (await stateBackend.listRawKeys('')).filter((k) => k.endsWith(RETAINED_FILE_SUFFIX));
  for (const key of keys) {
    const body = await stateBackend.getRawObject(key);
    if (body === null) {
      logger.debug(
        safeMsg`Retained record ${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} disappeared during the scan — skipping`
      );
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // No cause: V8's SyntaxError quotes the body.
      throw signalScanRefusal(key, 'not valid JSON');
    }
    const malformed = collectRetainedSignalReferences(parsed, bucket, referenced);
    if (malformed !== undefined) throw signalScanRefusal(key, malformed);
  }
}

/**
 * An unparseable state file must abort the run: a reference that is not read is a live asset
 * deleted.
 */
export async function scanReferencedAssets(
  stateBackend: Pick<S3StateBackend, 'listRawKeys' | 'listRawObjects' | 'getRawObject'>,
  marker: BootstrapMarker | null,
  logger: Logger,
  account: { profile?: string | undefined; stateBucket: string },
  signals?: { referenced: Set<string> },
  /** Receives the listing taken before the reads, for the re-list before deleting. */
  listing?: { before?: ListedStateObject[] }
): Promise<AssetReferences> {
  const refs: AssetReferences = {
    s3Keys: new Set(),
    imageTags: new Set(),
    imageDigests: new Set(),
  };
  const before = marker === null ? null : await stateBackend.listRawObjects('');
  const allKeys = before?.map((o) => o.key) ?? (await stateBackend.listRawKeys(''));
  const stateKeys = allKeys.filter((k) => k.endsWith(STATE_FILE_SUFFIX));
  const otherSourceKeys = marker === null ? [] : otherAssetSourceKeys(allKeys);
  const purpose =
    marker !== null && signals !== undefined
      ? 'asset and wait condition handle references'
      : marker !== null
        ? 'asset references'
        : 'wait condition handle references';
  const journals =
    otherSourceKeys.length === 0 ? '' : ` and ${otherSourceKeys.length} rollback journal(s)`;
  logger.info(safeMsg`Scanning ${stateKeys.length} state file(s)${journals} for ${purpose}...`);
  for (const key of stateKeys) {
    const body = await stateBackend.getRawObject(key);
    if (body === null) {
      logger.debug(
        `State file ${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} disappeared during the scan — skipping`
      );
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      // Offer the command only for pasteable names: quoting does not stop a name like
      // `--state-bucket=x` acting as an option.
      const { stack, region } = parseStateKey(key, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX);
      const pasteable =
        isPasteableIdent(stack) && (region === undefined || isPasteableIdent(region));
      // Keep isPasteableIdent with the shared gate: the gate alone admits `=`, spaces and quotes.
      const recovery = {
        ...account,
        statePrefix: keyPrefixOf(key, stack, region),
      };
      const inspectHint = pasteable
        ? pasteableCommand('cdkd state show', [
            ...(region === undefined
              ? [{ value: stack, hole: 'stack' }]
              : [
                  { value: stack, hole: 'stack' },
                  { flag: '--stack-region', value: region, hole: 'region' },
                ]),
            ...accountArgs(recovery),
          ]).command
        : undefined;
      const accountClause =
        inspectHint === undefined
          ? ''
          : [
              withheldAccountClause(
                { ...recovery, statePrefix: undefined },
                'the command below prints'
              ).trimEnd(),
              keyPrefixHoleSentence(recovery.statePrefix),
            ]
              .filter((part) => part !== '')
              .join(' ');
      const inspect =
        inspectHint === undefined
          ? `its stack name is not safe to paste into a command, so inspect the ` +
            `object at that key directly`
          : `see the command below`;
      logger.debug(
        safeMsg`State file ${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} failed to parse: ${displaySafe(describeAwsFailure(error).detail, { asciiOnly: true }) || UNRENDERABLE}`
      );
      throw new CdkdError(
        `State file ${displayIdent(key, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })} is not valid JSON — aborting: gc must know every ` +
          `referenced asset before deleting anything, and this file's references ` +
          `are unreadable. Repair or remove the corrupt state file ` +
          `(${inspect}), then re-run.` +
          (accountClause === '' ? '' : ` ${accountClause}`) +
          (inspectHint === undefined ? '' : `\nInspect it with: ${inspectHint}`),
        'GC_STATE_UNREADABLE'
        // No `cause`: V8's SyntaxError quotes the state body, which can hold plaintext secrets.
      );
    }
    if (marker !== null) collectAssetReferences(parsed, marker, refs);
    if (signals !== undefined) {
      const malformed = collectSignalReferences(parsed, account.stateBucket, signals.referenced);
      if (malformed !== undefined) throw signalScanRefusal(key, malformed);
    }
  }
  if (marker !== null && before !== null) {
    await collectOtherSourceReferences(stateBackend, otherSourceKeys, marker, refs);
    // A deploy or rollback that ran mid-scan rewrote a state.json; any such run can hide an asset.
    const { changed, locked } = unsettledDuringScan(before, await stateBackend.listRawObjects(''));
    if (changed.length > 0 || locked.length > 0) throw sourcesUnsettledRefusal(changed, locked);
    if (listing !== undefined) listing.before = before;
  }
  if (signals !== undefined) {
    await collectRetainedReferences(stateBackend, account.stateBucket, signals.referenced, logger);
    logger.debug(safeMsg`Referenced: ${signals.referenced.size} wait condition signal key(s)`);
  }
  logger.debug(
    `Referenced: ${refs.s3Keys.size} S3 key(s), ${refs.imageTags.size} image tag(s), ` +
      `${refs.imageDigests.size} image digest(s)`
  );
  return refs;
}

function keyPrefixOf(key: string, stack: string, region: string | undefined): string | undefined {
  const tail = `/${stack}${region === undefined ? '' : `/${region}`}/${STATE_FILE_SUFFIX.replace(/^\//, '')}`;
  return key.endsWith(tail) ? key.slice(0, -tail.length) : undefined;
}

function keyPrefixHoleSentence(prefix: string | undefined): string {
  const withheld = pasteableCommand('cdkd', accountArgs({ statePrefix: prefix })).withheld;
  const reason = withheld.find((w) => w.hole === 'prefix')?.reason;
  if (reason === undefined) return '';
  const why =
    reason === 'option-shaped'
      ? `begins with a '-'`
      : reason === 'altered'
        ? 'does not render exactly'
        : reason === 'too-long'
          ? 'is too long to print'
          : prefix !== undefined && prefix.includes('/')
            ? `has a '/'-separated part that is not a plain identifier`
            : 'is not a plain identifier';
  return (
    `The state prefix of the key above ${why}, so the command below prints '<prefix>' in its ` +
    `place: replace it whole, quotes included, with that prefix shell-quoted -- the part of ` +
    `the key before '/<stack>/<region>/state.json' ('/<stack>/state.json' for a legacy key), ` +
    `since 'cdkd gc' takes no --state-prefix.`
  );
}
