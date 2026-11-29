/**
 * go-to-k/cdkd#7270: which NoEcho value MAC keys a state's records name, and
 * the command that retires one. `cdkd bootstrap` and `cdkd destroy` (of a
 * stack that used one) print it for a key no stack of the state bucket in the
 * region uses; neither ever deletes the key, which every stack and state
 * bucket of the account and region shares.
 */
import { storedRecordsOf, type StackState, type StoredRecordHolder } from '../types/state.js';
import type { StackStateRef } from '../state/s3-state-backend/shared.js';
import { withPasteableAwsProfile } from '../utils/pasteable-aws-profile.js';
import { noEchoValueMacsOf, parseNoEchoMac } from './noecho-value-macs.js';

/** A KMS key ARN, strictly: the only shape a retire command renders. */
const KEY_ARN = /^arn:aws(?:-[a-z]+)*:kms:([a-z]{2}(?:-[a-z]+)+-\d):\d{12}:key\/[0-9a-f-]{1,64}$/;

/** The key ARNs the MACs of `state`'s records were made with. */
export function noEchoMacKeyArnsOf(state: StoredRecordHolder): Set<string> {
  const arns = new Set<string>();
  for (const record of storedRecordsOf(state)) {
    for (const macs of noEchoValueMacsOf(record).values()) {
      for (const text of macs.values()) {
        const keyArn = parseNoEchoMac(text)?.keyArn;
        if (keyArn !== undefined) arns.add(keyArn);
      }
    }
  }
  return arns;
}

/**
 * `aws kms schedule-key-deletion` for `keyArn` (7-day window, cancellable
 * meanwhile), or `undefined` for anything but a plain KMS key ARN: the value
 * can come from state, and only that shape is inert pasted into a shell.
 */
export function noEchoMacKeyDeleteCommand(keyArn: string): string | undefined {
  const region = KEY_ARN.exec(keyArn)?.[1];
  if (region === undefined) return undefined;
  // `withPasteableAwsProfile` is for cdkd-authored text: safe here only
  // because KEY_ARN admits no whitespace, so the ARN cannot spell `aws `.
  return withPasteableAwsProfile(
    `aws kms schedule-key-deletion --key-id ${keyArn} --pending-window-in-days 7 --region ${region}`
  );
}

/** How many state files a count reads at once. */
const READ_CONCURRENCY = 32;

/** A state bucket's stacks, as a count reads them. */
export interface NoEchoMacKeyUserSource {
  list: () => Promise<StackStateRef[]>;
  /** `undefined`: no record there (any more). */
  read: (stackName: string, region: string) => Promise<StackState | undefined>;
}

/**
 * How many stacks of a state bucket in `region` hold MACs made with each of
 * `keyArns`, and how many state files could not be read (each may be a user).
 * Only the stacks of that bucket and prefix are seen: the key is shared by the
 * whole account and region. Throws when the listing fails.
 */
export async function countNoEchoMacKeyUsers(
  source: NoEchoMacKeyUserSource,
  region: string,
  keyArns: ReadonlySet<string>,
  /** Stops the reads between batches (a caller that gave up waiting). */
  signal?: AbortSignal
): Promise<{ users: Map<string, number>; unreadable: number }> {
  const users = new Map<string, number>([...keyArns].map((arn) => [arn, 0]));
  let unreadable = 0;
  const refs = (await source.list()).filter((ref) => ref.region === region);
  for (let i = 0; i < refs.length; i += READ_CONCURRENCY) {
    if (signal?.aborted === true) break;
    const reads = await Promise.allSettled(
      refs.slice(i, i + READ_CONCURRENCY).map((ref) => source.read(ref.stackName, region))
    );
    for (const read of reads) {
      if (read.status === 'rejected') {
        unreadable++;
        continue;
      }
      if (read.value === undefined) continue;
      for (const arn of noEchoMacKeyArnsOf(read.value)) {
        const count = users.get(arn);
        if (count !== undefined) users.set(arn, count + 1);
      }
    }
  }
  return { users, unreadable };
}

/** Keys already announced by this process (a nested tree's records share one). */
const announced = new Set<string>();

/**
 * What `cdkd destroy` prints after deleting a stack whose records held MACs:
 * for each key no other stack of the state bucket in the region still uses,
 * that it is kept and how to retire it (each key once per process). A key
 * another stack uses, a failed listing or an unreadable state file says
 * nothing: the count could not show the key unused. Never throws.
 */
export async function noEchoMacKeyRetireNotes(
  destroyed: StoredRecordHolder,
  region: string,
  source: NoEchoMacKeyUserSource,
  debug: (message: string) => void
): Promise<string[]> {
  const keyArns = new Set(
    [...noEchoMacKeyArnsOf(destroyed)].filter(
      (arn) => !announced.has(arn) && noEchoMacKeyDeleteCommand(arn) !== undefined
    )
  );
  if (keyArns.size === 0) return [];
  let counted: Awaited<ReturnType<typeof countNoEchoMacKeyUsers>>;
  try {
    counted = await countNoEchoMacKeyUsers(source, region, keyArns);
  } catch (error) {
    debug(`NoEcho value MAC key users not counted (${errorName(error)} listing the state bucket)`);
    return [];
  }
  if (counted.unreadable > 0) {
    debug(`NoEcho value MAC key users not counted: ${counted.unreadable} state file(s) unreadable`);
    return [];
  }
  const notes: string[] = [];
  for (const [keyArn, users] of counted.users) {
    if (users > 0) continue;
    announced.add(keyArn);
    notes.push(
      `No stack of this state bucket in ${region} uses the NoEcho value MAC key ${keyArn} any ` +
        'more. It is kept: stacks of another state bucket or prefix may share it. If none does, ' +
        `delete it to stop its monthly charge: ${noEchoMacKeyDeleteCommand(keyArn)!}`
    );
  }
  return notes;
}

/** An error's `name` when it is a plain identifier, never its message. */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}

/** Test seam: forget the keys already announced. */
export function resetNoEchoMacKeyRetireNotes(): void {
  announced.clear();
}
