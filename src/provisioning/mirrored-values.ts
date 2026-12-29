import { hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;

const DMS_CONNECTION_MEMBERS = {
  DatabaseName: 'DatabaseName',
  Port: 'Port',
  ServerName: 'ServerName',
  Username: 'Username',
};

/**
 * AWS reads one value back under a top-level property and as a member of another. Declared only at
 * the top, the member is that property's copy, so a baseline or a revert must not hold it apart.
 * By the containing property: each member, and the top-level property it copies.
 */
export const MIRRORED_TOP_LEVEL_VALUES: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>
> = {
  'AWS::Cognito::UserPool': {
    VerificationMessageTemplate: {
      EmailMessage: 'EmailVerificationMessage',
      EmailSubject: 'EmailVerificationSubject',
      SmsMessage: 'SmsVerificationMessage',
    },
  },
  'AWS::DMS::Endpoint': {
    MicrosoftSqlServerSettings: DMS_CONNECTION_MEMBERS,
    MongoDbSettings: DMS_CONNECTION_MEMBERS,
  },
};

const at = (bag: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      typeof value === 'object' && value !== null && hasOwnKey(value, key)
        ? (value as Bag)[key]
        : undefined,
    bag
  );

/**
 * A redacted read with the same value redacted at its other spelling. The template declares only
 * one of them, and a short secret is found by its declared position alone.
 */
export function withMirrorsRedacted<T>(
  resourceType: string | undefined,
  read: T,
  redacted: T,
  source: object
): T {
  if (resourceType === undefined || !hasOwnKey(MIRRORED_TOP_LEVEL_VALUES, resourceType)) {
    return redacted;
  }
  let out = redacted;
  for (const [parent, members] of Object.entries(MIRRORED_TOP_LEVEL_VALUES[resourceType]!)) {
    for (const [member, top] of Object.entries(members)) {
      const spellings = [[top], [parent, member]] as const;
      for (const [from, to] of [spellings, [spellings[1], spellings[0]]] as const) {
        const [was, copy] = [at(read, from), at(read, to)];
        const safe = at(redacted, from);
        if (
          typeof was === 'object' ||
          was === undefined ||
          copy === undefined ||
          copy === null ||
          safe === was ||
          String(copy) !== String(was)
        )
          continue;
        if (at(redacted, to) !== copy || (at(source, to) ?? '') !== '') continue;
        const bag = out as Bag;
        out = (
          to.length === 1
            ? { ...bag, [to[0]]: safe }
            : { ...bag, [to[0]]: { ...(bag[to[0]] as Bag), [to[1]]: safe } }
        ) as T;
      }
    }
  }
  return out;
}
