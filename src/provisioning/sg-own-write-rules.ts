import { cfnIngressPortValue, sgCidrKey, sgProtocolKey } from './sg-rule-identity.js';
import { scalarText } from './comparable-scalars.js';
import { mergeDeclaredEntries, type OwnWriteMember } from './settle-own-write-members.js';
import type { MemberRead } from './settle-after-own-write.js';

type SgDirection = 'ingress' | 'egress';

/**
 * AWS drops ports for `-1` and adds a peer owner id; a name-only `SourceSecurityGroupName` peer
 * reads back as a group id, so it has no key.
 */
export function sgSettleRuleKey(
  rule: Record<string, unknown>,
  direction: SgDirection
): string | undefined {
  const present = (value: unknown): unknown =>
    value === undefined || value === null || value === '' ? null : scalarText(value);
  const peer =
    direction === 'egress' ? rule['DestinationSecurityGroupId'] : rule['SourceSecurityGroupId'];
  if (
    direction === 'ingress' &&
    present(rule['SourceSecurityGroupName']) !== null &&
    present(peer) === null
  ) {
    return undefined;
  }
  const protocol = sgProtocolKey(rule['IpProtocol']);
  const allTraffic = protocol === '-1';
  const port = (value: unknown): unknown => (allTraffic ? null : cfnIngressPortValue(value));
  return JSON.stringify({
    p: protocol,
    f: port(rule['FromPort']),
    t: port(rule['ToPort']),
    c4: sgCidrKey(present(rule['CidrIp'])),
    c6: sgCidrKey(present(rule['CidrIpv6'])),
    peer: present(peer),
    pl: present(
      direction === 'egress' ? rule['DestinationPrefixListId'] : rule['SourcePrefixListId']
    ),
    d: present(rule['Description']),
  });
}

/** Omits the description because a revoke removes the rule whatever description it carries. */
export function sgRemovalRuleKey(
  rule: Record<string, unknown>,
  direction: SgDirection
): string | undefined {
  return sgSettleRuleKey({ ...rule, Description: undefined }, direction);
}

/**
 * A revoked peer-group rule matching a declared name-only rule's protocol and ports may be that
 * rule re-added by name, so it is not waited on.
 */
export function sgRemovedNotDeclared(
  removed: ReadonlySet<string> | undefined,
  declared: readonly unknown[],
  direction: SgDirection
): Set<string> {
  const keep = new Set<string | undefined>();
  const namedPeerPorts = new Set<string>();
  for (const rule of declared) {
    if (typeof rule !== 'object' || rule === null) continue;
    const key = sgRemovalRuleKey(rule as Record<string, unknown>, direction);
    keep.add(key);
    if (key !== undefined) continue;
    const asPeer = sgRemovalRuleKey(
      {
        ...(rule as Record<string, unknown>),
        SourceSecurityGroupName: undefined,
        SourceSecurityGroupId: 'named',
      },
      direction
    );
    const ports = asPeer === undefined ? undefined : protocolAndPorts(asPeer);
    if (ports !== undefined) namedPeerPorts.add(ports);
  }
  return new Set(
    [...(removed ?? [])].filter((key) => {
      if (keep.has(key)) return false;
      if (namedPeerPorts.size === 0) return true;
      let parsed: { peer?: unknown };
      try {
        parsed = JSON.parse(key) as { peer?: unknown };
      } catch {
        return false;
      }
      return !(parsed.peer !== null && namedPeerPorts.has(protocolAndPorts(key) ?? ''));
    })
  );
}

function protocolAndPorts(key: string): string | undefined {
  try {
    const { p, f, t } = JSON.parse(key) as { p?: unknown; f?: unknown; t?: unknown };
    return JSON.stringify([p, f, t]);
  } catch {
    return undefined;
  }
}

export function sgRuleIsRemoved(
  rule: unknown,
  gone: ReadonlySet<string>,
  direction: SgDirection
): boolean {
  if (gone.size === 0 || typeof rule !== 'object' || rule === null) return false;
  const key = sgRemovalRuleKey(rule as Record<string, unknown>, direction);
  return key !== undefined && gone.has(key);
}

export function declaredSgRulesRead(
  value: unknown,
  declared: readonly unknown[],
  direction: SgDirection
): boolean {
  if (!Array.isArray(value)) return false;
  const have = (value as unknown[]).map((rule) =>
    typeof rule === 'object' && rule !== null
      ? sgSettleRuleKey(rule as Record<string, unknown>, direction)
      : undefined
  );
  for (const rule of declared) {
    if (typeof rule !== 'object' || rule === null) continue;
    const key = sgSettleRuleKey(rule as Record<string, unknown>, direction);
    if (key === undefined) continue;
    const index = have.indexOf(key);
    if (index < 0) return false;
    have.splice(index, 1);
  }
  return true;
}

export function sgRulesAreDeclared(
  live: unknown,
  declared: unknown,
  direction: SgDirection
): boolean {
  if (!Array.isArray(live) || !Array.isArray(declared)) return false;
  const keys = (rules: unknown[]): Set<string> | undefined => {
    const out = new Set<string>();
    for (const rule of rules) {
      const key =
        typeof rule === 'object' && rule !== null
          ? sgSettleRuleKey(rule as Record<string, unknown>, direction)
          : undefined;
      if (key === undefined) return undefined;
      out.add(key);
    }
    return out;
  };
  const have = keys(live as unknown[]);
  const want = keys(declared as unknown[]);
  return (
    have !== undefined &&
    want !== undefined &&
    have.size === want.size &&
    [...want].every((key) => have.has(key))
  );
}

export function sgRuleReadbackShape(
  rule: Record<string, unknown>,
  direction: SgDirection
): Record<string, unknown> | undefined {
  if (
    rule['IpProtocol'] === undefined ||
    rule['IpProtocol'] === null ||
    rule['IpProtocol'] === ''
  ) {
    return undefined;
  }
  if (sgSettleRuleKey(rule, direction) === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rule)) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  const protocol = sgProtocolKey(rule['IpProtocol']);
  out['IpProtocol'] = protocol;
  if (protocol === '-1') {
    delete out['FromPort'];
    delete out['ToPort'];
  } else {
    for (const key of ['FromPort', 'ToPort']) {
      if (out[key] !== undefined) out[key] = cfnIngressPortValue(out[key]);
    }
  }
  return out;
}

export function mergeDeclaredSgRules(
  read: unknown,
  declared: readonly unknown[],
  direction: SgDirection
): unknown[] {
  const keyOf = (rule: unknown): string | undefined =>
    typeof rule === 'object' && rule !== null
      ? sgSettleRuleKey(rule as Record<string, unknown>, direction)
      : undefined;
  return mergeDeclaredEntries(
    read,
    declared,
    (entry, want) => {
      const key = keyOf(want);
      return key !== undefined && keyOf(entry) === key;
    },
    (want) =>
      typeof want === 'object' && want !== null
        ? sgRuleReadbackShape(want as Record<string, unknown>, direction)
        : undefined
  );
}

export function sgRuleListMember(
  key: string,
  direction: SgDirection,
  declared: readonly unknown[],
  revoked: ReadonlySet<string> | undefined,
  reorder: (rules: unknown[]) => unknown,
  read: () => Promise<MemberRead<unknown>>
): OwnWriteMember<unknown> {
  const gone = sgRemovedNotDeclared(revoked, declared, direction);
  return {
    key,
    declared,
    matches: (value) =>
      declaredSgRulesRead(value, declared, direction) &&
      !(value as unknown[]).some((rule) => sgRuleIsRemoved(rule, gone, direction)),
    whenUnsettled: (newest) =>
      reorder(
        mergeDeclaredSgRules(newest, declared, direction).filter(
          (rule) => !sgRuleIsRemoved(rule, gone, direction)
        )
      ),
    read,
  };
}
