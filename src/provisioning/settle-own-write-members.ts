/**
 * Undeclared entries (sibling or out-of-band) never block settling, but entries this write removed
 * do, else a later re-add would not report as drift.
 */
import type { OwnWriteRemovals } from './own-write-removals.js';
import {
  type MemberRead,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
} from './settle-after-own-write.js';

export interface OwnWriteMember<T> {
  key: string;
  declared: T;
  matches: (value: T) => boolean;
  isAbsent?: (value: T) => boolean;
  whenUnsettled?: (newest: T) => T;
  read: () => Promise<MemberRead<T>>;
}

export async function settleOwnWriteMembers(
  result: Record<string, unknown>,
  members: readonly OwnWriteMember<unknown>[],
  delaysMs: readonly number[],
  unsettled: (memberKey: string) => void
): Promise<void> {
  await Promise.all(
    members.map(async (member) => {
      if (!Object.prototype.hasOwnProperty.call(result, member.key)) return;
      const classify = (answer: MemberRead<unknown>): MemberRead<unknown> =>
        typeof answer === 'object' &&
        !member.matches(answer.value) &&
        member.isAbsent?.(answer.value) === true
          ? 'absent'
          : answer;
      let spent = false;
      const settled = await settleDeclaredMember(
        classify({ value: result[member.key] }),
        async () => classify(await member.read()),
        member.matches,
        member.declared,
        delaysMs,
        () => {
          spent = true;
          unsettled(member.key);
        }
      );
      if (typeof settled !== 'object') return;
      result[member.key] =
        spent && member.whenUnsettled !== undefined
          ? member.whenUnsettled(settled.value)
          : settled.value;
    })
  );
}

export function declaredStringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? (value as string[])
    : undefined;
}

export function mergeDeclaredEntries<D>(
  read: unknown,
  declared: readonly D[],
  sameEntry: (readEntry: unknown, declaredEntry: D) => boolean,
  readbackOf: (declaredEntry: D) => unknown
): unknown[] {
  const entries = Array.isArray(read) ? [...(read as unknown[])] : [];
  const used = new Set<number>();
  const out: unknown[] = [];
  for (const entry of declared) {
    const index = entries.findIndex((value, i) => !used.has(i) && sameEntry(value, entry));
    if (index >= 0) {
      used.add(index);
      out.push(entries[index]);
      continue;
    }
    const added = readbackOf(entry);
    if (added !== undefined) out.push(added);
  }
  return [...out, ...entries.filter((_, i) => !used.has(i))];
}

export function removedNotDeclared(
  removed: ReadonlySet<string> | undefined,
  declared: readonly string[],
  fold: (entry: string) => string = (entry) => entry
): Set<string> {
  const keep = new Set(declared.map(fold));
  return new Set([...(removed ?? [])].map(fold).filter((entry) => !keep.has(entry)));
}

export function stringListMember(
  key: string,
  declared: readonly string[],
  read: () => Promise<MemberRead<unknown>>,
  removed?: ReadonlySet<string>,
  fold: (entry: string) => string = (entry) => entry
): OwnWriteMember<unknown> {
  const folded = removedNotDeclared(removed, declared, fold);
  const gone = { has: (entry: string): boolean => folded.has(fold(entry)) };
  const missing = (value: unknown): string[] => {
    const have = new Set(
      (Array.isArray(value) ? (value as unknown[]) : []).map((entry) =>
        typeof entry === 'string' ? fold(entry) : entry
      )
    );
    return declared.filter((entry) => !have.has(fold(entry)));
  };
  return {
    key,
    declared,
    matches: (value) =>
      Array.isArray(value) &&
      missing(value).length === 0 &&
      !(value as unknown[]).some((entry) => typeof entry === 'string' && gone.has(entry)),
    whenUnsettled: (newest) =>
      mergeDeclaredEntries(
        newest,
        declared,
        (entry, want) => typeof entry === 'string' && fold(entry) === fold(want),
        (want) => want
      ).filter((entry) => !(typeof entry === 'string' && gone.has(entry))),
    read,
  };
}

export interface DeclaredInlinePolicy {
  PolicyName: string;
  PolicyDocument: unknown;
}

export function declaredInlinePolicies(value: unknown): DeclaredInlinePolicy[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: DeclaredInlinePolicy[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const name = (entry as Record<string, unknown>)['PolicyName'];
    let document = (entry as Record<string, unknown>)['PolicyDocument'];
    if (typeof name !== 'string' || name === '') return undefined;
    if (typeof document === 'string') {
      try {
        document = JSON.parse(document) as unknown;
      } catch {
        // kept as declared
      }
    }
    out.push({ PolicyName: name, PolicyDocument: document });
  }
  return out;
}

export function inlinePoliciesMember(
  declared: readonly DeclaredInlinePolicy[],
  read: () => Promise<MemberRead<unknown>>,
  removed?: ReadonlySet<string>
): OwnWriteMember<unknown> {
  const gone = removedNotDeclared(
    removed,
    declared.map((policy) => policy.PolicyName)
  );
  const isGone = (entry: unknown): boolean =>
    typeof entry === 'object' &&
    entry !== null &&
    gone.has((entry as Record<string, unknown>)['PolicyName'] as string);
  const entries = (value: unknown): Array<Record<string, unknown>> =>
    Array.isArray(value)
      ? (value as unknown[]).filter(
          (entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null
        )
      : [];
  const byName = (value: unknown, name: string): Record<string, unknown> | undefined =>
    entries(value).find((entry) => entry['PolicyName'] === name);
  return {
    key: 'Policies',
    declared,
    matches: (value) =>
      Array.isArray(value) &&
      !(value as unknown[]).some(isGone) &&
      declared.every((policy) => {
        const entry = byName(value, policy.PolicyName);
        return (
          entry !== undefined &&
          policyDocumentMatchesDeclared(entry['PolicyDocument'], policy.PolicyDocument)
        );
      }),
    whenUnsettled: (newest) =>
      mergeDeclaredEntries(
        newest,
        declared,
        (entry, want) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as Record<string, unknown>)['PolicyName'] === want.PolicyName,
        (want) => ({ PolicyName: want.PolicyName, PolicyDocument: want.PolicyDocument })
      ).filter((entry) => !isGone(entry)),
    read,
  };
}

export function stringListIsDeclared(live: unknown, declared: readonly string[]): boolean {
  if (!Array.isArray(live) || !live.every((entry) => typeof entry === 'string')) return false;
  const have = new Set(live as string[]);
  const want = new Set(declared);
  return have.size === want.size && [...want].every((entry) => have.has(entry));
}

export function inlinePoliciesAreDeclared(
  live: unknown,
  declared: readonly DeclaredInlinePolicy[]
): boolean {
  if (!Array.isArray(live)) return false;
  const names = (live as unknown[]).map((entry) =>
    typeof entry === 'object' && entry !== null
      ? (entry as Record<string, unknown>)['PolicyName']
      : undefined
  );
  if (!names.every((name): name is string => typeof name === 'string')) return false;
  if (
    !stringListIsDeclared(
      names,
      declared.map((policy) => policy.PolicyName)
    )
  )
    return false;
  return declared.every((policy) =>
    (live as Array<Record<string, unknown>>).some(
      (entry) =>
        entry['PolicyName'] === policy.PolicyName &&
        policyDocumentMatchesDeclared(entry['PolicyDocument'], policy.PolicyDocument)
    )
  );
}

export interface PrincipalMemberReads {
  boundary?: () => Promise<MemberRead<unknown>>;
  managedPolicyArns: () => Promise<MemberRead<unknown>>;
  policies: () => Promise<MemberRead<unknown>>;
  groups?: () => Promise<MemberRead<unknown>>;
}

export function principalOwnWriteMembers(
  properties: Record<string, unknown>,
  reads: PrincipalMemberReads,
  removed?: OwnWriteRemovals
): OwnWriteMember<unknown>[] {
  const members: OwnWriteMember<unknown>[] = [];
  const boundary = properties['PermissionsBoundary'];
  if (reads.boundary !== undefined && typeof boundary === 'string' && boundary !== '') {
    members.push({
      key: 'PermissionsBoundary',
      declared: boundary,
      matches: (value) => value === boundary,
      isAbsent: (value) => value === '',
      read: reads.boundary,
    });
  } else if (reads.boundary !== undefined && (removed?.get('PermissionsBoundary')?.size ?? 0) > 0) {
    members.push({
      key: 'PermissionsBoundary',
      declared: '',
      matches: (value) => value === '',
      whenUnsettled: () => '',
      read: reads.boundary,
    });
  }
  const lists: Array<[string, (() => Promise<MemberRead<unknown>>) | undefined]> = [
    ['ManagedPolicyArns', reads.managedPolicyArns],
    ['Groups', reads.groups],
  ];
  for (const [key, read] of lists) {
    if (read === undefined) continue;
    const declared = declaredStringList(properties[key]);
    const gone = removed?.get(key);
    if (declared !== undefined || (gone?.size ?? 0) > 0) {
      members.push(
        stringListMember(
          key,
          declared ?? [],
          read,
          gone,
          key === 'Groups' ? (entry) => entry.toLowerCase() : undefined
        )
      );
    }
  }
  const policies = declaredInlinePolicies(properties['Policies']);
  const gonePolicies = removed?.get('Policies');
  if (policies !== undefined || (gonePolicies?.size ?? 0) > 0) {
    members.push(inlinePoliciesMember(policies ?? [], reads.policies, gonePolicies));
  }
  return members;
}
