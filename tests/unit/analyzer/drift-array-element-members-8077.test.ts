/**
 * go-to-k/cdkd#8077: a list element's read-only members (registry schema
 * pointers through `*`) and its measured AWS-filled defaults leave every
 * element on both sides, so `cdkd drift` right after a clean deploy of an
 * `AWS::Route53Resolver::FirewallRuleGroup` is clean, while a real change to a
 * declared member of the same element (a rule's `Action`) is still drift.
 *
 * Driven through each entry point that compares a list this way: the drift
 * comparison (`compareDriftReadback`), the `--revert` verification
 * (`sentDiffPaths`), a deploy's settle proof after an update
 * (`unsettledAfterUpdate`) and the comparator core. The population-wide check over
 * every read-only `*` pointer is `drift-array-element-readonly-population-8077.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { stripArrayElementMembers } from '../../../src/analyzer/drift-array-element-members.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::Route53Resolver::FirewallRuleGroup';

/** {@link template} declaring the read-only member on every rule. */
const declaringTemplate = (): Record<string, unknown> => {
  const declared = template();
  for (const rule of declared.FirewallRules as Array<Record<string, unknown>>) {
    rule.FirewallThreatProtectionId = 'NOT_APPLICABLE';
  }
  return declared;
};

/** The template the issue deployed (no observed baseline). */
const template = (): Record<string, unknown> => ({
  Name: 'rg',
  FirewallRules: [
    { Priority: 100, Action: 'BLOCK', BlockResponse: 'NODATA', FirewallDomainListId: 'rslvr-fdl-e7fa' },
    { Priority: 200, Action: 'ALERT', FirewallDomainListId: 'rslvr-fdl-a0d0' },
  ],
});

/** The Cloud Control read the issue measured, in its order. */
const liveRead = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  Name: 'rg',
  Arn: 'arn:aws:route53resolver:us-east-1:123456789012:firewall-rule-group/rslvr-frg-1',
  FirewallRules: [
    {
      Action: 'ALERT',
      Priority: 200,
      FirewallDomainListId: 'rslvr-fdl-a0d0',
      FirewallThreatProtectionId: 'NOT_APPLICABLE',
      FirewallDomainRedirectionAction: 'INSPECT_REDIRECTION_DOMAIN',
    },
    {
      Action: 'BLOCK',
      Priority: 100,
      FirewallDomainListId: 'rslvr-fdl-e7fa',
      FirewallThreatProtectionId: 'NOT_APPLICABLE',
      BlockResponse: 'NODATA',
      FirewallDomainRedirectionAction: 'INSPECT_REDIRECTION_DOMAIN',
      ...overrides,
    },
  ],
});

async function driftPaths(
  properties: Record<string, unknown>,
  aws: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): Promise<string[]> {
  const outcomes: Array<{ kind: string; changes?: Array<{ path: string }> }> = [];
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  await compareDriftReadback({
    region: 'us-east-1',
    resolvePrincipalUniqueId: () => Promise.resolve(undefined),
    outcomes: outcomes as never,
    logger: logger as never,
    secretResolvers: {} as never,
    producerRegions: { regions: [], complete: true },
    stackSecretNames: new Map(),
    resource: {
      resourceType: TYPE,
      physicalId: 'rslvr-frg-1',
      properties,
      ...(observedProperties && { observedProperties }),
      attributes: {},
    } as never,
    logicalId: 'Rg',
    provider: {} as never,
    secrets: new Map(),
    printing: new Map(),
    aws,
    readOnlyPathsLookup: Promise.resolve(['Arn', 'CreationTime', 'CreatorRequestId']),
  });
  expect(outcomes).toHaveLength(1);
  return (outcomes[0]!.changes ?? []).map((c) => c.path);
}

describe('cdkd drift on a Route 53 Resolver firewall rule group (#8077)', () => {
  it('is clean right after a deploy whose template omitted both members', async () => {
    expect(await driftPaths(template(), liveRead())).toEqual([]);
  });

  it("still reports a rule's Action changed out of band in the same element", async () => {
    expect(await driftPaths(template(), liveRead({ Action: 'ALLOW' }))).toEqual(['FirewallRules']);
  });

  it('reports a redirection action other than the measured default', async () => {
    expect(
      await driftPaths(
        template(),
        liveRead({ FirewallDomainRedirectionAction: 'TRUST_REDIRECTION_DOMAIN' })
      )
    ).toEqual(['FirewallRules']);
  });

  it('on an observed baseline, ignores a read-only element member AWS changed', async () => {
    const observed = liveRead({ Status: 'UPDATING' });
    expect(await driftPaths(template(), liveRead({ Status: 'COMPLETE' }), observed)).toEqual([]);
  });

  it('keeps comparing a read-only element member the template declares', async () => {
    const declared = declaringTemplate();
    expect(await driftPaths(declared, liveRead())).toEqual([]);
    expect(
      await driftPaths(declared, liveRead({ FirewallThreatProtectionId: 'tp-1' }))
    ).toEqual(['FirewallRules']);
  });
});

describe('declarations and ordering (#8077)', () => {
  it('keeps a read-only member compared when only ONE rule declares it', async () => {
    const partial = template();
    (partial.FirewallRules as Array<Record<string, unknown>>)[0]!.FirewallThreatProtectionId =
      'NOT_APPLICABLE';
    // The declaring rule (BLOCK, priority 100) changed out of band: not hidden.
    expect(
      calculateResourceDrift(partial, liveRead({ FirewallThreatProtectionId: 'tp-1' }), {
        resourceType: TYPE,
        declaredProperties: partial,
      }).map((c) => c.path)
    ).toEqual(['FirewallRules']);
  });

  it('compares an explicitly declared measured default clean', async () => {
    const explicit = template();
    for (const rule of explicit.FirewallRules as Array<Record<string, unknown>>) {
      rule.FirewallDomainRedirectionAction = 'INSPECT_REDIRECTION_DOMAIN';
    }
    expect(await driftPaths(explicit, liveRead())).toEqual([]);
  });

  it('strips before the unordered sort, so a read-only value cannot reorder the pairing', () => {
    // Identical rules but Priority; the read-only member sorts BEFORE Priority
    // and its values run opposite to it, so a sort over unstripped members
    // pairs priority 1 with priority 2.
    const rule = { Action: 'BLOCK', BlockResponse: 'NODATA', FirewallDomainListId: 'fdl' };
    const declared = { FirewallRules: [{ ...rule, Priority: 1 }, { ...rule, Priority: 2 }] };
    const live = {
      FirewallRules: [
        { ...rule, Priority: 1, FirewallThreatProtectionId: 'b' },
        { ...rule, Priority: 2, FirewallThreatProtectionId: 'a' },
      ],
    };
    expect(
      calculateResourceDrift(declared, live, { resourceType: TYPE, declaredProperties: declared })
    ).toEqual([]);
  });
});

describe('cdkd drift --revert verification (#8077)', () => {
  it('passes a reverted rule list AWS echoes with its read-only and default members', () => {
    const sent = template();
    expect(sentDiffPaths(sent, liveRead(), ['FirewallRules'], {}, TYPE, template())).toEqual([]);
  });

  it('compares a read-only member the template declares', () => {
    const live = liveRead({ FirewallThreatProtectionId: 'tp-1' });
    expect(
      sentDiffPaths(declaringTemplate(), live, ['FirewallRules'], {}, TYPE, declaringTemplate())
    ).toEqual(['FirewallRules']);
  });

  it('still fails a rule AWS did not take as sent', () => {
    const sent = template();
    expect(
      sentDiffPaths(sent, liveRead({ Action: 'ALLOW' }), ['FirewallRules'], {}, TYPE, template())
    ).toEqual(['FirewallRules']);
  });
});

describe("a deploy's settle proof after an update (#8077)", () => {
  const settle = (
    live: Record<string, unknown>,
    desired: Record<string, unknown> = template()
  ): Promise<string[]> =>
    unsettledAfterUpdate({
      provider: { readCurrentState: () => Promise.resolve(live) } as never,
      logicalId: 'Rg',
      physicalId: 'rslvr-frg-1',
      resourceType: TYPE,
      recordedProperties: desired,
      names: new Set(['FirewallRules']),
      desired,
    });

  it('proves the rule list settled when AWS holds it with its read-only and default members', async () => {
    expect(await settle(liveRead())).toEqual([]);
  });

  it('keeps it unsettled while a declared member differs', async () => {
    expect(await settle(liveRead({ Action: 'ALLOW' }))).toEqual(['FirewallRules']);
  });

  it('compares a read-only member the template declares', async () => {
    expect(
      await settle(liveRead({ FirewallThreatProtectionId: 'tp-1' }), declaringTemplate())
    ).toEqual(['FirewallRules']);
  });
});

describe('stripArrayElementMembers', () => {
  it('returns its input by identity when no member applies', () => {
    const bag = template();
    expect(stripArrayElementMembers(bag, TYPE, bag)).toBe(bag);
    const other = { FirewallRules: [{ Status: 'x' }] };
    expect(stripArrayElementMembers(other, 'AWS::S3::Bucket', {})).toBe(other);
  });

  it('leaves a shape the pointer does not describe as it is', () => {
    const notAList = { FirewallRules: { Status: 'x' } };
    expect(stripArrayElementMembers(notAList, TYPE, {})).toBe(notAList);
    const scalars = { FirewallRules: ['a', 'b'] };
    expect(stripArrayElementMembers(scalars, TYPE, {})).toBe(scalars);
  });

  it('does not mutate the bag it strips', () => {
    const read = liveRead();
    const before = JSON.stringify(read);
    stripArrayElementMembers(read, TYPE, template());
    expect(JSON.stringify(read)).toBe(before);
  });

  it('the comparator core strips only with a resource type', () => {
    expect(calculateResourceDrift(template(), liveRead(), { resourceType: TYPE })).toEqual([]);
    expect(calculateResourceDrift(template(), liveRead()).map((c) => c.path)).toEqual([
      'FirewallRules',
    ]);
  });
});
