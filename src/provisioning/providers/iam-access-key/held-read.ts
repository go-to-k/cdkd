import {
  GetAccessKeyLastUsedCommand,
  GetUserCommand,
  ListAccessKeysCommand,
  ListUsersCommand,
  type ListAccessKeysCommandOutput,
  NoSuchEntityException,
  type IAMClient,
} from '@aws-sdk/client-iam';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../types/resource.js';

/** The listed user does not exist: the key may live on under a renamed user. */
const USER_GONE = Symbol('user gone');

type Iam = Pick<IAMClient, 'send'>;
type Listed = { userName: string; status: string | undefined };

/** IAM user names are 1-64 of [\w+=,.@-]; a redaction or an intrinsic names no user. */
export function recordedOwner(properties: Record<string, unknown> | undefined): string | undefined {
  const userName = properties?.['UserName'];
  return typeof userName === 'string' && /^[\w+=,.@-]{1,64}$/.test(userName) ? userName : undefined;
}

/**
 * Why a `ListAccessKeys` page cannot complete a listing; every key listing reads it, so an entry
 * without an id or a truncated page without a marker never reads as a full listing.
 */
export function accessKeyPageGap(
  page: Pick<ListAccessKeysCommandOutput, 'AccessKeyMetadata' | 'IsTruncated' | 'Marker'>
): string | undefined {
  if (!Array.isArray(page.AccessKeyMetadata)) return 'the page carries no key list';
  if (page.AccessKeyMetadata.some((key) => !key.AccessKeyId)) {
    return 'an entry names no access key id';
  }
  return page.IsTruncated === true && !page.Marker
    ? 'a truncated page carries no marker'
    : undefined;
}

/** One full listing of `userName`'s keys; `undefined` when it is incomplete. */
async function listUserForKey(
  iam: Iam,
  userName: string,
  accessKeyId: string
): Promise<Listed | ResourceNotFound | typeof USER_GONE | undefined> {
  let marker: string | undefined;
  let firstPage = true;
  do {
    let page;
    try {
      page = await iam.send(
        new ListAccessKeysCommand({ UserName: userName, ...(marker && { Marker: marker }) })
      );
    } catch (err) {
      // A user gone after the first page leaves the listing incomplete.
      if (firstPage && err instanceof NoSuchEntityException) return USER_GONE;
      throw err;
    }
    firstPage = false;
    for (const key of page.AccessKeyMetadata ?? []) {
      if (key.AccessKeyId === accessKeyId) return { userName, status: key.Status };
    }
    if (accessKeyPageGap(page) !== undefined) return undefined;
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return RESOURCE_NOT_FOUND;
}

/** GetAccessKeyLastUsed's owner name; AccessDenied (also IAM's answer for a deleted id) throws. */
async function ownerById(
  iam: Iam,
  accessKeyId: string
): Promise<string | ResourceNotFound | undefined> {
  try {
    const lastUsed = await iam.send(new GetAccessKeyLastUsedCommand({ AccessKeyId: accessKeyId }));
    return lastUsed.UserName ? lastUsed.UserName : undefined;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

/** The key by its id's owner, as the AWS CDK CLI reads it: gone only when IAM says so. */
export async function findAccessKey(
  iam: Iam,
  accessKeyId: string
): Promise<Listed | ResourceNotFound | undefined> {
  const owner = await ownerById(iam, accessKeyId);
  if (owner === RESOURCE_NOT_FOUND || owner === undefined) return owner;
  const listed = await listUserForKey(iam, owner, accessKeyId);
  return listed === USER_GONE ? RESOURCE_NOT_FOUND : listed;
}

/** `userName`'s IAM UserId; `undefined` when unreadable, `USER_GONE` when no such user. */
async function readUserId(
  iam: Iam,
  userName: string
): Promise<string | typeof USER_GONE | undefined> {
  try {
    const { User: user } = await iam.send(new GetUserCommand({ UserName: userName }));
    return user?.UserId ? user.UserId : undefined;
  } catch (err) {
    return err instanceof NoSuchEntityException ? USER_GONE : undefined;
  }
}

/**
 * The UserId of the user whose full listing holds the key, read on both sides of the listing so a
 * rename in between binds nothing.
 */
export async function boundOwnerId(
  iam: Iam,
  userName: string,
  accessKeyId: string
): Promise<string | undefined> {
  const before = await readUserId(iam, userName);
  if (typeof before !== 'string') return undefined;
  let listed;
  try {
    listed = await listUserForKey(iam, userName, accessKeyId);
  } catch {
    return undefined;
  }
  if (listed === undefined || listed === RESOURCE_NOT_FOUND || listed === USER_GONE) {
    return undefined;
  }
  return (await readUserId(iam, userName)) === before ? before : undefined;
}

/** The name of the user with `userId`, from one complete ListUsers; `null` when none has it. */
async function userNameById(iam: Iam, userId: string): Promise<string | null | undefined> {
  let marker: string | undefined;
  try {
    do {
      const page = await iam.send(new ListUsersCommand({ ...(marker && { Marker: marker }) }));
      if (!Array.isArray(page.Users)) return undefined;
      for (const user of page.Users) {
        if (user.UserId === userId) return user.UserName ? user.UserName : undefined;
        // An entry without an id may be the owner.
        if (!user.UserId) return undefined;
      }
      marker = page.IsTruncated ? page.Marker : undefined;
      if (page.IsTruncated && !marker) return undefined;
    } while (marker);
  } catch {
    return undefined;
  }
  return null;
}

/**
 * A kept key's read. Gone only when IAM reports the id unknown, or the owner bound to the key (its
 * recorded UserId) lacks it or no longer exists; without a bound owner a miss is unknown, as a
 * name can be reused. A present key returns the owner's UserId when none is bound yet.
 */
export async function readHeldKey(
  iam: Iam,
  accessKeyId: string,
  recordedUserName: string | undefined,
  ownerUserId: string | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (recordedUserName === undefined) {
    // The owner by the key's id, then read as if recorded: a miss there proves only what it would.
    const owner = await ownerById(iam, accessKeyId);
    if (owner === RESOURCE_NOT_FOUND || owner === undefined) return owner;
    return readHeldKey(iam, accessKeyId, owner, ownerUserId);
  }
  if (ownerUserId === undefined) {
    const listed = await listUserForKey(iam, recordedUserName, accessKeyId);
    if (listed === RESOURCE_NOT_FOUND || listed === USER_GONE || listed === undefined) {
      return undefined;
    }
    const bound = await boundOwnerId(iam, recordedUserName, accessKeyId);
    return { UserName: listed.userName, ...(bound !== undefined && { ownerUserId: bound }) };
  }
  const before = await readUserId(iam, recordedUserName);
  const listed = await listUserForKey(iam, recordedUserName, accessKeyId);
  if (listed !== RESOURCE_NOT_FOUND && listed !== USER_GONE && listed !== undefined) {
    return { UserName: listed.userName };
  }
  if (listed === undefined) return undefined;
  const after = await readUserId(iam, recordedUserName);
  if (before === undefined || after === undefined) return undefined;
  if (before === ownerUserId && after === ownerUserId) {
    return listed === RESOURCE_NOT_FOUND ? RESOURCE_NOT_FOUND : undefined;
  }
  // The name is free or another user's: find the owner by its id.
  const ownerName = await userNameById(iam, ownerUserId);
  if (ownerName === undefined) return undefined;
  if (ownerName === null) return RESOURCE_NOT_FOUND;
  const moved = await listUserForKey(iam, ownerName, accessKeyId);
  if (moved === RESOURCE_NOT_FOUND) {
    return (await readUserId(iam, ownerName)) === ownerUserId ? RESOURCE_NOT_FOUND : undefined;
  }
  return moved === undefined || moved === USER_GONE ? undefined : { UserName: moved.userName };
}
