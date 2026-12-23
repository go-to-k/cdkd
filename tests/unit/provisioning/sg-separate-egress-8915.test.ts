/** The first block is the property twin of `specs/tla/sg-default-egress` (`OnlyDeclaredEgress`). */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const h = vi.hoisted(() => ({ ec2Send: vi.fn(), ccSend: vi.fn() }));
const log = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...log, child: () => ({ ...log, child: () => log }) }),
}));
const region = { region: () => Promise.resolve('us-east-1') };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: h.ec2Send, config: region },
    ec2SingleSend: { send: h.ec2Send, config: region },
    cloudControl: { send: h.ccSend, config: region },
  }),
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  legacyIpv6EgressGroups,
  legacySeparateEgressGroups,
  legacySeparateEgressWarning,
} from '../../../src/deployment/sg-ipv6-egress-advisory.js';
import {
  deployStackRecordsView,
  dropPendingObservedEntries,
  withStackRecords,
  type InFlightWrite,
} from '../../../src/deployment/stack-records-scope.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { injectiveKey } from '../../../src/state/record-keys.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { createSeparateEgressRule } from '../../../src/provisioning/cloud-control/sg-default-egress.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import type { ResourceState } from '../../../src/types/state.js';

const SG = 'AWS::EC2::SecurityGroup';
const EGRESS = 'AWS::EC2::SecurityGroupEgress';
const INGRESS = 'AWS::EC2::SecurityGroupIngress';
const G = 'sg-0123456789abcdef0';
const V4 = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
const V6 = { IpProtocol: '-1', CidrIpv6: '::/0' };
const HTTPS = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' };

type Rule = Record<string, unknown>;
const record = (resourceType: string, properties: Rule, physicalId: string): ResourceState =>
  ({
    resourceType,
    physicalId,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: resourceType === EGRESS ? 'cc-api' : 'sdk',
  }) as unknown as ResourceState;
const group = (egress?: Rule[], observed?: Rule[]): ResourceState => ({
  ...record(SG, { GroupDescription: 'd', ...(egress && { SecurityGroupEgress: egress }) }, G),
  ...(observed && { observedProperties: { SecurityGroupEgress: observed } }),
});
const egress = (rule: Rule, id = 'sgr-0aaaaaaaaaaaaaaaa'): ResourceState =>
  record(EGRESS, { GroupId: G, ...rule }, id);

/** Rules by identity; the value is the description. */
let live: Map<string, string>;
const slot = (r: Rule): string =>
  String([r['IpProtocol'], r['FromPort'] ?? -1, r['CidrIp'] ?? r['CidrIpv6']]);
const permissions = () =>
  [...live].map(([key, description]) => {
    const [protocol, port, cidr] = key.split(',') as [string, string, string];
    const d = description === '' ? {} : { Description: description };
    return {
      IpProtocol: protocol,
      ...(port !== '-1' && { FromPort: Number(port), ToPort: Number(port) }),
      ...(cidr.includes(':')
        ? { Ipv6Ranges: [{ CidrIpv6: cidr, ...d }] }
        : { IpRanges: [{ CidrIp: cidr, ...d }] }),
    };
  });
const tick = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));
const sent = (name: string) =>
  h.ec2Send.mock.calls.map((c) => c[0]).filter((c) => c.constructor.name === `${name}Command`);

type Command = { constructor: { name: string }; input: { IpPermissions?: Rule[] } };
function fakeEc2(delay: () => number = () => 0) {
  h.ec2Send.mockImplementation(async (command: Command) => {
    await tick(delay());
    const p = command.input.IpPermissions?.[0] as
      | { IpProtocol: string; FromPort?: number; IpRanges?: Rule[]; Ipv6Ranges?: Rule[] }
      | undefined;
    const range = p?.IpRanges?.[0] ?? p?.Ipv6Ranges?.[0] ?? {};
    const key = slot({ ...range, IpProtocol: p?.IpProtocol, FromPort: p?.FromPort });
    switch (command.constructor.name) {
      case 'DescribeSecurityGroupsCommand':
        return { SecurityGroups: [{ GroupId: G, IpPermissionsEgress: permissions() }] };
      case 'RevokeSecurityGroupEgressCommand':
        if (!live.delete(key)) {
          throw Object.assign(new Error('The specified rule does not exist'), { name: 'InvalidPermission.NotFound' });
        }
        return {};
      case 'AuthorizeSecurityGroupEgressCommand':
      case 'AuthorizeSecurityGroupIngressCommand':
        if (live.has(key)) throw new Error('the specified rule already exists');
        live.set(key, String(range['Description'] ?? ''));
        return {};
      case 'UpdateSecurityGroupRuleDescriptionsEgressCommand':
      case 'UpdateSecurityGroupRuleDescriptionsIngressCommand':
        if (!live.has(key)) {
          throw Object.assign(new Error('no such rule'), { name: 'InvalidPermission.NotFound' });
        }
        live.set(key, String(range['Description'] ?? ''));
        return { Return: true };
      default:
        return {};
    }
  });
}

const provider = {
  logger: log,
  ec2ClientInCcRegion: async () => ({ send: h.ec2Send }),
} as unknown as CloudControlProvider;

interface World {
  records: Record<string, ResourceState>;
  writes: Map<string, InFlightWrite>;
  view: ReturnType<typeof deployStackRecordsView>;
}
const world = (records: Record<string, ResourceState>): World => {
  const writes = new Map<string, InFlightWrite>();
  const view = deployStackRecordsView(records, {}, new Set(), undefined, () => writes.values());
  return { records, writes, view };
};
/** One separate rule's create, as the engine runs it: in flight, then recorded. */
async function deployRule(w: World, id: string, rule: Rule, delay = 0): Promise<void> {
  const properties = { GroupId: G, ...rule };
  w.writes.set(id, {
    logicalId: id,
    resourceType: EGRESS,
    properties: () => properties,
    settled: Promise.resolve(true),
  });
  const result = await withStackRecords(w.view, () =>
    createSeparateEgressRule(provider, id, properties, async () => {
      await tick(delay);
      if (!live.has(slot(rule))) live.set(slot(rule), String(rule['Description'] ?? ''));
      return { physicalId: `sgr-${id}` };
    })
  );
  w.records[id] = record(EGRESS, properties, result.physicalId);
  w.writes.delete(id);
}

beforeEach(() => {
  vi.clearAllMocks();
  live = new Map([
    [slot(V4), ''],
    [slot(V6), ''],
  ]);
  fakeEc2();
});

describe('separate egress rules replace the default (specs/tla/sg-default-egress)', () => {
  const pool: Rule[] = [
    HTTPS,
    { ...HTTPS, FromPort: 80, ToPort: 80 },
    { ...V4, Description: 'all v4' },
    { ...V6, Description: 'all v6' },
  ];
  it('leaves exactly the declared rules, whatever the order and timing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(pool, { minLength: 1 }),
        fc.array(fc.nat(3), { minLength: 12, maxLength: 12 }),
        async (rules, delays) => {
          live = new Map([
            [slot(V4), ''],
            [slot(V6), ''],
          ]);
          let n = 0;
          fakeEc2(() => delays[n++ % delays.length]!);
          const w = world({ Sg: group() });
          await Promise.all(
            rules.map(async (rule, i) => {
              await tick(delays[i]!);
              await deployRule(w, `R${i}`, rule, delays[i + 4]!);
            })
          );
          expect(live).toEqual(
            new Map(rules.map((r) => [slot(r), String(r['Description'] ?? '')]))
          );
        }
      ),
      { numRuns: 60, seed: 8915 }
    );
  });

  it('reads the group once and revokes each family once for many rules', async () => {
    const w = world({ Sg: group() });
    await Promise.all(
      [1, 2, 3, 4].map((p) => deployRule(w, `R${p}`, { ...HTTPS, FromPort: p, ToPort: p }))
    );
    expect(sent('DescribeSecurityGroups')).toHaveLength(1);
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(2);
  });

  it('drops the default from the group baseline, recorded or still being captured', async () => {
    const records = { Sg: group(undefined, [V4, { ...V6, Description: 'ops' }]) };
    await deployRule(world(records), 'R', HTTPS);
    expect(records.Sg.observedProperties).toEqual({
      SecurityGroupEgress: [{ ...V6, Description: 'ops' }],
    });
    const tasks = new Map([['Sg', Promise.resolve({ SecurityGroupEgress: [V4, HTTPS] })]]);
    dropPendingObservedEntries(
      { observedCaptureTasks: tasks, recapturedBaselines: new WeakMap() },
      'Sg',
      'SecurityGroupEgress',
      (rule) => (rule as Rule)['IpProtocol'] === '-1'
    );
    expect(await tasks.get('Sg')).toEqual({ SecurityGroupEgress: [HTTPS] });
  });

  it('does not revoke an allow-all rule whose separate record is being renamed', async () => {
    live = new Map([[slot(V4), '']]);
    const Old = egress(V4);
    const view = deployStackRecordsView({ Sg: group(), Old }, { Old }, new Set(['Old']));
    await deployRule({ records: {}, writes: new Map(), view }, 'Narrow', HTTPS);
    expect(h.ec2Send.mock.calls.filter((c) => c[0].constructor.name.startsWith('Revoke'))).toEqual(
      []
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('drops the default from the baseline when it is already gone', async () => {
    live = new Map();
    const records = { Sg: group(undefined, [V4, V6]) };
    await deployRule(world(records), 'R', HTTPS);
    expect(records.Sg.observedProperties).toEqual({ SecurityGroupEgress: [] });
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(0);
  });

  it('finds the group while its own update is still running', async () => {
    const records = { Sg: group() };
    const view = deployStackRecordsView(records, {}, new Set(), () => true);
    await deployRule({ records: {}, writes: new Map(), view }, 'R', HTTPS);
    expect([...live.keys()]).toEqual([slot(HTTPS)]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('passes a dropped entry on to a baseline capture still running', async () => {
    const pending = vi.fn();
    const view = deployStackRecordsView(
      { Sg: group() }, {}, new Set(), undefined, undefined, undefined, undefined, undefined, undefined,
      pending
    );
    await deployRule({ records: {}, writes: new Map(), view }, 'R', HTTPS);
    expect(pending.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ['Sg', 'SecurityGroupEgress'],
      ['Sg', 'SecurityGroupEgress'],
    ]);
  });

  it('ignores a rule of another group when it looks for a holder', async () => {
    const Other = record(EGRESS, { GroupId: 'sg-0fffffffffffffff0', ...V4 }, 'sgr-0ccccccccccccccc');
    await deployRule(world({ Sg: group(), Other }), 'R', HTTPS);
    expect(live.has(slot(V4))).toBe(false);
  });

  it('warns about a group outside the stack it cannot read', async () => {
    const real = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'DescribeSecurityGroupsCommand') throw new Error('denied');
      return real(command);
    });
    await deployRule(world({}), 'R', HTTPS);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(String(log.warn.mock.calls[0]![0])).toContain('could not read whether');
    expect(live.has(slot(V4))).toBe(true);
  });

  it('leaves the default when a masked rule of the stack may be it', async () => {
    const Masked = egress({ ...V4, CidrIp: '***' }, 'sgr-0ddddddddddddddd');
    await deployRule(world({ Sg: group(), Masked }), 'R', HTTPS);
    expect(live.has(slot(V4))).toBe(true);
    expect(String(log.warn.mock.calls[0]?.[0])).toContain('because Masked declares its address');
  });

  it('adopts an allow-all rule a masked record may already hold', async () => {
    const Masked = egress({ ...V4, CidrIp: '***' }, 'sgr-0ddddddddddddddd');
    await deployRule(world({ Sg: group(), Masked }), 'R', V4);
    expect(sent('RevokeSecurityGroupEgress').map((c) => JSON.stringify(c.input))).toEqual([
      expect.stringContaining('::/0'),
    ]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('still revokes the default of the family a masked rule is not in', async () => {
    const Masked = egress({ IpProtocol: '-1', CidrIpv6: '***' }, 'sgr-0ddddddddddddddd');
    await deployRule(world({ Sg: group(), Masked }), 'R', HTTPS);
    expect(live.has(slot(V4))).toBe(false);
    expect(live.has(slot(V6))).toBe(true);
  });

  it('waits for a revoke already running before it resumes an allow-all create', async () => {
    const view = world({ Sg: group() }).view;
    const events: string[] = [];
    fakeEc2(() => 5);
    const ec2 = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      const answer = await ec2(command);
      if (command.constructor.name.startsWith('Revoke')) events.push('revoked');
      return answer;
    });
    await withStackRecords(view, async () => {
      let created!: () => void;
      const started = new Promise<void>((r) => (created = r));
      const sibling = createSeparateEgressRule(provider, 'S', { GroupId: G, ...HTTPS }, async () => {
        created();
        return { physicalId: 'sgr-s' };
      });
      await started;
      await tick(0);
      await createSeparateEgressRule(
        provider, 'R', { GroupId: G, ...V4 },
        async () => (events.push('resumed'), { physicalId: 'sgr-r' }),
        true
      );
      await sibling;
    });
    expect(events[0]).toBe('revoked');
  });

  it('ignores the inline rules of another group', async () => {
    const Other = { ...group([V4]), physicalId: 'sg-0fffffffffffffff0' };
    await deployRule(world({ Sg: group(), Other }), 'R', HTTPS);
    expect(live.has(slot(V4))).toBe(false);
  });

  it('accepts a family that is not there when it revokes blind', async () => {
    live = new Map([[slot(V4), '']]);
    const real = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'DescribeSecurityGroupsCommand') throw new Error('denied');
      return real(command);
    });
    await deployRule(world({ Sg: group() }), 'R', HTTPS);
    expect([...live.keys()]).toEqual([slot(HTTPS)]);
  });

  it('does not revoke the allow-all rule a resumed create already made', async () => {
    live = new Map([[slot(V4), '']]);
    h.ccSend.mockResolvedValue({
      ResourceDescription: { Properties: JSON.stringify({ GroupId: G, ...V4 }) },
    });
    await withStackRecords(world({ Sg: group() }).view, () =>
      new CloudControlProvider().resumeCreatedResource('R', EGRESS, 'sgr-x', { GroupId: G, ...V4 })
    );
    expect(live.has(slot(V4))).toBe(true);
  });

  it('makes no EC2 call for a group that declares its egress inline', async () => {
    await deployRule(world({ Sg: group([V4]) }), 'R', HTTPS);
    expect(h.ec2Send).not.toHaveBeenCalled();
  });

  it('leaves a group outside the stack alone, and says so once', async () => {
    const w = world({});
    await deployRule(w, 'R', HTTPS);
    await deployRule(w, 'S', { ...HTTPS, FromPort: 80, ToPort: 80 });
    expect(live.has(slot(V4))).toBe(true);
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(0);
    const warned = log.warn.mock.calls.map((c) => String(c[0]));
    expect(warned).toHaveLength(2);
    expect(warned.filter((line) => line.includes('CidrIp=0.0.0.0/0'))).toHaveLength(1);
    expect(warned.filter((line) => line.includes('CidrIpv6=::/0'))).toHaveLength(1);
    expect(warned[0]).toContain('is not in this stack');
    expect(warned[0]).toContain(`revoke-security-group-egress --group-id ${G}`);
  });

  it('keeps an allow-all rule someone described, and warns', async () => {
    live = new Map([[slot(V4), 'another stack']]);
    await deployRule(world({ Sg: group() }), 'R', HTTPS);
    expect(live.get(slot(V4))).toBe('another stack');
    expect(String(log.warn.mock.calls[0]?.[0])).toContain('with a description');
  });

  it('revokes both families blind when the group cannot be read', async () => {
    const real = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'DescribeSecurityGroupsCommand') throw new Error('denied');
      return real(command);
    });
    await deployRule(world({ Sg: group() }), 'R', HTTPS);
    expect([...live.keys()]).toEqual([slot(HTTPS)]);
  });

  it('fails the create, naming the rule it made, when the revoke is refused', async () => {
    const real = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'RevokeSecurityGroupEgressCommand') {
        throw Object.assign(new Error('no'), { name: 'UnauthorizedOperation' });
      }
      return real(command);
    });
    const error = await deployRule(world({ Sg: group() }), 'R', HTTPS).catch((e: unknown) => e);
    expect(String(error)).toContain('default allow-all egress rule for R');
    expect(createdBeforeFailure(error, 'R', EGRESS)).toBe('sgr-R');
  });

  it.each([
    ['UnauthorizedOperation', 'You are not authorized to perform this operation', 1],
    ['RequestLimitExceeded', 'Request limit exceeded', 2],
  ])('a revoke refused with %s before its own rule exists: %s', async (name, message, attempts) => {
    const real = h.ec2Send.getMockImplementation()!;
    h.ec2Send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'RevokeSecurityGroupEgressCommand') {
        throw Object.assign(new Error(message), { name });
      }
      return real(command);
    });
    const w = world({ Sg: group() });
    const create = vi.fn();
    const error = await withStackRecords(w.view, () =>
      withRetry(() => createSeparateEgressRule(provider, 'R', { GroupId: G, ...V4 }, create), 'R', {
        maxRetries: 1,
        sleep: async () => {},
      })
    ).catch((e: unknown) => e);
    expect(String(error)).toContain('default allow-all egress rule for R');
    expect(createdBeforeFailure(error, 'R', EGRESS)).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(attempts);
  });

  it('also runs when a deploy resumes a create an earlier one made', async () => {
    h.ccSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'GetResourceCommand'
        ? { ResourceDescription: { Properties: JSON.stringify({ GroupId: G, ...HTTPS }) } }
        : {}
    );
    await withStackRecords(world({ Sg: group() }).view, () =>
      new CloudControlProvider().resumeCreatedResource('R', EGRESS, 'sgr-x', { GroupId: G, ...HTTPS })
    );
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(2);
  });

  it('is what CloudControlProvider.create runs for this type', async () => {
    const cc = new CloudControlProvider();
    vi.spyOn(cc, 'createInIdLogScope').mockResolvedValue({ physicalId: 'sgr-x' });
    await withStackRecords(world({ Sg: group() }).view, () =>
      cc.create('R', EGRESS, { GroupId: G, ...HTTPS })
    );
    expect(sent('RevokeSecurityGroupEgress')).toHaveLength(2);
  });
});

describe('a rule another record declares outlives the separate record (#8916)', () => {
  const remove = async (records: Record<string, ResourceState>, rule: Rule) => {
    const old = egress(rule);
    const view = deployStackRecordsView({ ...records, Old: old }, { Old: old }, new Set(['Old']));
    const cc = new CloudControlProvider();
    vi.spyOn(cc, 'deleteThroughCloudControl').mockImplementation(async () => {
      live.delete(slot(rule));
    });
    return withStackRecords(view, () => cc.delete('Old', old.physicalId, EGRESS, old.properties));
  };

  it.each([
    ['inline in the group', { Sg: group([{ ...HTTPS, Description: 'new' }]) }, true],
    ['in another separate record', { New: egress(HTTPS) }, true],
    ['in another record under another rule id', { New: egress(HTTPS, 'sgr-0bbbbbbbbbbbbbbbb') }, false],
    ['nowhere', { Sg: group() }, false],
    ['only at another port', { Sg: group([{ ...HTTPS, FromPort: 80, ToPort: 80 }]) }, false],
  ])('declared %s: kept=%s', async (_name, records, kept) => {
    live = new Map([[slot(HTTPS), '']]);
    await remove(records as Record<string, ResourceState>, HTTPS);
    expect(live.has(slot(HTTPS))).toBe(kept);
  });

  const SECRET = { ...HTTPS, CidrIp: '{{resolve:ssm:/cidr}}' };
  const MASKED = { ...HTTPS, CidrIp: '***' };
  const liveRule = (peer: Rule = { CidrIpv4: '10.0.0.0/8' }) => ({
    SecurityGroupRules: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, ...peer }],
  });
  const other = liveRule({ CidrIpv4: '10.9.0.0/16' });
  const notFound = Object.assign(new Error('gone'), { name: 'InvalidSecurityGroupRuleId.NotFound' });
  const denied = new Error('denied');
  const { CidrIp: _cidr, ...TCP443 } = HTTPS;
  const TO_GROUP = { ...TCP443, DestinationSecurityGroupId: 'sg-0eeeeeeeeeeeeeeee' };
  const TO_LIST = { ...TCP443, DestinationPrefixListId: 'pl-0123' };
  const TO_V6 = { ...TCP443, CidrIpv6: '2001:db8::/32' };
  const ALL_MASKED = { IpProtocol: '-1', CidrIp: '***' };
  type Verdict = 'kept' | 'deleted' | 'skipped';
  it.each<[string, Rule, Record<string, ResourceState>, unknown, Verdict]>([
    ['the same reference inline', SECRET, { Sg: group([SECRET]) }, other, 'kept'],
    ['a reference, its live rule inline', SECRET, { Sg: group([HTTPS]) }, liveRule(), 'kept'],
    ['a reference, its live rule not inline', SECRET, { Sg: group([HTTPS]) }, other, 'deleted'],
    ['a reference, its rule gone', SECRET, { Sg: group([HTTPS]) }, notFound, 'deleted'],
    ['a reference on a group declaring nothing', SECRET, { Sg: group() }, undefined, 'deleted'],
    ['a reference it cannot read', SECRET, { Sg: group([HTTPS]) }, denied, 'skipped'],
    ['a mask beside another mask inline', MASKED, { Sg: group([MASKED]) }, other, 'skipped'],
    ['a mask beside a mask under another protocol spelling', MASKED, { Sg: group([{ ...MASKED, IpProtocol: '6' }]) }, other, 'skipped'],
    ['a readable rule beside a mask inline', HTTPS, { Sg: group([MASKED]) }, liveRule(), 'skipped'],
    ['a readable rule beside a mask on another port', HTTPS, { Sg: group([{ ...MASKED, FromPort: 80, ToPort: 80 }]) }, liveRule(), 'deleted'],
    ['a readable rule beside a masked IPv6 range', HTTPS, { Sg: group([{ ...TCP443, CidrIpv6: '***' }]) }, liveRule(), 'deleted'],
    ['an all-protocols mask beside one that spells its ports', ALL_MASKED, { Sg: group([{ ...ALL_MASKED, FromPort: -1, ToPort: -1 }]) }, liveRule({ IpProtocol: '-1', FromPort: -1, ToPort: -1, CidrIpv4: '10.9.0.0/16' }), 'skipped'],
    ['a rule moved off the port of a mask inline', HTTPS, { Sg: group([MASKED]) }, liveRule({ FromPort: 80, ToPort: 80, CidrIpv4: '10.0.0.0/8' }), 'deleted'],
    ['a rule moved onto the port of a mask inline', { ...HTTPS, FromPort: 80, ToPort: 80 }, { Sg: group([MASKED]) }, liveRule(), 'skipped'],
    ['a readable rule beside a mask, its rule gone', HTTPS, { Sg: group([MASKED]) }, notFound, 'deleted'],
    ['a mask beside another masked record', MASKED, { Sg: group(), Kept: egress(MASKED, 'sgr-0b') }, undefined, 'deleted'],
    ['a rule edited outside cdkd', HTTPS, { Sg: group([HTTPS]) }, other, 'deleted'],
    ['an edit the group now declares', HTTPS, { Sg: group([{ ...HTTPS, CidrIp: '10.9.0.0/16' }]) }, other, 'kept'],
    ['a readable rule it cannot read live', HTTPS, { Sg: group([HTTPS]) }, denied, 'kept'],
    ['a group destination', TO_GROUP, { Sg: group([TO_GROUP]) }, liveRule({ ReferencedGroupInfo: { GroupId: 'sg-0eeeeeeeeeeeeeeee' } }), 'kept'],
    ['a prefix list', TO_LIST, { Sg: group([TO_LIST]) }, liveRule({ PrefixListId: 'pl-0123' }), 'kept'],
    ['an IPv6 range', TO_V6, { Sg: group([TO_V6]) }, liveRule({ CidrIpv6: '2001:db8::/32' }), 'kept'],
  ])('delete of %s', async (_name, rule, records, answer, verdict) => {
    h.ec2Send.mockImplementation(async () => {
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error('unexpected read');
      return answer;
    });
    live = new Map([[slot(rule), '']]);
    const result = await remove(records, rule);
    expect(live.has(slot(rule))).toBe(verdict !== 'deleted');
    expect((result as { outcome?: string } | undefined)?.outcome).toBe(
      verdict === 'skipped' ? 'skipped' : undefined
    );
    expect(log.warn).toHaveBeenCalledTimes(verdict === 'skipped' ? 1 : 0);
  });

  it.each<[string, Rule, string, boolean]>([
    ['keeps a masked rule the group wrote inline', MASKED, '10.0.0.0/8', false],
    ['keeps a readable rule the group wrote inline behind a mask', HTTPS, '10.0.0.0/8', false],
    ['asks about a reference whose value changed since', SECRET, '10.9.0.0/16', true],
  ])('%s earlier in the same deploy', async (_name, recorded, address, skipped) => {
    live = new Map([[slot(HTTPS), '']]);
    const old = egress(recorded);
    const records = { Sg: group([recorded === HTTPS ? MASKED : recorded]), Old: old };
    const view = deployStackRecordsView(records, { Old: old }, new Set(['Old']));
    const cc = new CloudControlProvider();
    const through = vi.spyOn(cc, 'deleteThroughCloudControl').mockResolvedValue(undefined);
    await withStackRecords(view, async () => {
      await new EC2Provider().update('Sg', G, SG, { SecurityGroupEgress: [HTTPS] }, {});
      h.ec2Send.mockResolvedValue(liveRule({ CidrIpv4: address }));
      const result = await cc.delete('Old', old.physicalId, EGRESS, old.properties);
      expect((result as { outcome?: string } | undefined)?.outcome).toBe(
        skipped ? 'skipped' : undefined
      );
    });
    expect(through).not.toHaveBeenCalled();
  });

  const update = (records: Record<string, ResourceState>, next: Rule, previous: Rule) =>
    withStackRecords(deployStackRecordsView(records, records, new Set(['Old'])), () =>
      new EC2Provider().update('Sg', G, SG, next, previous)
    );

  it.each([
    ['SecurityGroupEgress', EGRESS, 'new'],
    ['SecurityGroupEgress', EGRESS, undefined],
    ['SecurityGroupIngress', INGRESS, 'new'],
    ['SecurityGroupIngress', INGRESS, undefined],
  ])('%s takes over the rule it replaces, with its own description (%s, %s)', async (key, type, Description) => {
    live = new Map([[slot(HTTPS), 'old']]);
    const Old = record(type, { GroupId: G, ...HTTPS, Description: 'old' }, 'sgr-0aaaaaaaaaaaaaaaa');
    await update({ Old }, { [key]: [{ ...HTTPS, ...(Description && { Description }) }] }, {});
    expect(live.get(slot(HTTPS))).toBe(Description ?? '');
  });

  it.each([
    ['adds', {}],
    ['re-describes', { SecurityGroupEgress: [{ ...HTTPS, Description: 'before' }] }],
  ])('leaves the description to a surviving separate rule when it %s the same one', async (_name, previous) => {
    live = new Map([[slot(HTTPS), 'theirs']]);
    await update(
      { Kept: egress({ ...HTTPS, Description: 'theirs' }) },
      { SecurityGroupEgress: [{ ...HTTPS, Description: 'mine' }] },
      previous
    );
    expect(live.get(slot(HTTPS))).toBe('theirs');
  });

  it('keeps an inline rule it drops while a separate record declares it', async () => {
    live = new Map([[slot(HTTPS), '']]);
    await update({ Kept: egress(HTTPS) }, {}, { SecurityGroupEgress: [HTTPS] });
    expect(live.has(slot(HTTPS))).toBe(true);
  });

  it.each([['kept'], [undefined]])(
    'gives a rule it leaves back the description its holder declares (%s)',
    async (Description) => {
      live = new Map([[slot(HTTPS), 'inline']]);
      await update(
        { Kept: egress({ ...HTTPS, ...(Description && { Description }) }) },
        {},
        { SecurityGroupEgress: [{ ...HTTPS, Description: 'inline' }] }
      );
      expect(live.get(slot(HTTPS))).toBe(Description ?? '');
    }
  );

  it('keeps a separate ::/0 rule when the group first declares egress', async () => {
    await update({ Kept: egress(V6) }, { SecurityGroupEgress: [HTTPS] }, {});
    expect([...live.keys()].sort()).toEqual([slot(HTTPS), slot(V6)].sort());
  });

  it('leaves the default when a masked separate rule may be it', async () => {
    const Kept = egress({ ...V4, CidrIp: '***' });
    await update({ Kept }, { SecurityGroupEgress: [HTTPS] }, {});
    expect(live.has(slot(V4))).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('never sends a redacted description', async () => {
    live = new Map([[slot(HTTPS), 'inline']]);
    await update(
      { Kept: egress({ ...HTTPS, Description: '***' }) },
      {},
      { SecurityGroupEgress: [{ ...HTTPS, Description: 'inline' }] }
    );
    await update({}, { SecurityGroupEgress: [{ ...HTTPS, Description: '***' }] }, {});
    expect(live.get(slot(HTTPS))).toBe('inline');
  });

  it('keeps a separate allow-all rule when the group first declares egress', async () => {
    live = new Map([
      [slot(V4), 'mine'],
      [slot(V6), ''],
    ]);
    await update(
      { Kept: egress({ ...V4, Description: 'mine' }) },
      { SecurityGroupEgress: [HTTPS] },
      {}
    );
    expect([...live.keys()].sort()).toEqual([slot(HTTPS), slot(V4)].sort());
  });
});

describe('a stack deployed before the fix (#8915)', () => {
  /** No `sgr-` id: the comparison, not the readback, leaves these rules out. */
  const byIdentity = (rule: Rule) => egress(rule, 'no-rule-id');
  const siblings = { R: byIdentity(HTTPS) };
  const drift = (observed: Rule[], liveRules: Rule[], context: object, declared?: Rule[]) =>
    computeDriftChanges({
      resource: group(declared, observed),
      logicalId: 'Sg',
      provider: { canonicalizeDriftPair: undefined } as never,
      comparisonBaseline: { SecurityGroupEgress: observed },
      aws: { SecurityGroupEgress: liveRules },
      resolvePrincipalUniqueId: async () => undefined,
      readContext: context,
    } as never);

  it.each([
    ['the recorded default still live', [V4], [V4, HTTPS], { siblings }, 1],
    ['the default revoked', [V4], [HTTPS], { siblings }, 0],
    ['an empty baseline, the default put back', [], [V4, HTTPS], { siblings }, 1],
    ['an empty baseline, nothing added', [], [HTTPS], { siblings }, 0],
    ['no separate rule, default live', [V4], [V4], { siblings: {} }, 0],
    ['no separate rule, a baseline older than the readback', [], [V4], { siblings: {} }, 0],
    ['the default declared separately', [V4], [V4], { siblings: { R: byIdentity(V4) } }, 0],
    ['only another stack\'s rule', [V4], [V4], { siblings: { [injectiveKey('B', 'R')]: siblings.R } }, 0],
    [
      'the default declared by another stack',
      [V4],
      [V4, HTTPS],
      { siblings: { ...siblings, [injectiveKey('B', 'R')]: byIdentity(V4) } },
      0,
    ],
    [
      'a masked address, left out while the default put back is reported',
      [],
      [V4, HTTPS],
      { ccApiRead: true, siblings: { R: byIdentity({ ...HTTPS, CidrIp: '***' }) } },
      1,
    ],
    [
      'a masked address and nothing added',
      [],
      [HTTPS],
      { ccApiRead: true, siblings: { R: byIdentity({ ...HTTPS, CidrIp: '***' }) } },
      0,
    ],
    [
      'a masked address on an all-traffic rule, which may be the default',
      [],
      [V4],
      { siblings: { R: byIdentity({ ...V4, CidrIp: '***' }) } },
      0,
    ],
  ] as Array<[string, Rule[], Rule[], object, number]>)(
    'drift with %s',
    async (_name, observed, liveRules, context, count) => {
      const changes = await drift(observed, liveRules, context);
      expect(changes).toHaveLength(count);
      if (JSON.stringify(context).includes('***')) {
        expect(JSON.stringify(changes)).not.toContain(HTTPS['CidrIp']);
      }
    }
  );

  const V6_HTTPS: Rule = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv6: '::/0' };
  const ICMP6: Rule = { IpProtocol: '58', FromPort: -1, ToPort: -1, DestinationSecurityGroupId: 'sg-1' };
  const separateAll = { siblings: { R: byIdentity(V4) } };
  const separateV6 = { siblings: { R: byIdentity(V6_HTTPS) } };

  // AWS adds `::/0` to a group allowing all IPv4 egress when its VPC gains an IPv6 block (#8911).
  it.each([
    ['a separate allow-all IPv4 rule', [], [V4, V6], separateAll, undefined, 0],
    ['the same, recorded with ::/0', [V6], [V4, V6], separateAll, undefined, 0],
    ['the same, another rule added by hand', [], [V4, V6, HTTPS], separateAll, undefined, 1],
    [
      'a separate allow-all IPv4 rule beside one that limits IPv6',
      [],
      [V4, V6, V6_HTTPS],
      { siblings: { ...separateAll.siblings, S: byIdentity(V6_HTTPS) } },
      undefined,
      1,
    ],
    ['only a narrow separate rule', [V4], [V6, HTTPS], { siblings }, undefined, 1],
    [
      'only a narrow rule of another stack',
      [V4],
      [V4, V6, HTTPS],
      { siblings: { [injectiveKey('B', 'R')]: siblings.R } },
      undefined,
      0,
    ],
    ['inline rules limiting IPv4, a separate allow-all IPv4 rule', [HTTPS], [HTTPS, V4, V6], separateAll, [HTTPS], 1],
    [
      'inline rules limiting IPv4, an allow-all IPv4 rule of another stack',
      [HTTPS],
      [HTTPS, V4, V6],
      { siblings: { [injectiveKey('B', 'R')]: separateAll.siblings.R } },
      [HTTPS],
      1,
    ],
    [
      'a narrow separate rule, an allow-all IPv4 rule of another stack',
      [],
      [HTTPS, V4, V6],
      { siblings: { ...siblings, [injectiveKey('B', 'R')]: separateAll.siblings.R } },
      undefined,
      1,
    ],
    ['a separate allow-all IPv4 rule, a recorded ::/0 already revoked', [V6], [V4], separateAll, undefined, 0],
    ['inline allow-all IPv4, a recorded ::/0 already revoked', [V4, V6], [V4], { siblings: {} }, [V4], 0],
    ['no egress declared, a recorded ::/0 revoked', [V4, V6], [V4], { siblings: {} }, undefined, 1],
    ['an inline ICMPv6 rule', [V4, ICMP6], [V4, V6, ICMP6], { siblings: {} }, [V4, ICMP6], 1],
    ['a separate ICMPv6 rule', [V4], [V4, V6, ICMP6], { siblings: { R: byIdentity(ICMP6) } }, [V4], 1],
    ['an inline rule cdkd cannot read', [V4], [V4, V6], { siblings: {} }, [V4, '***' as never], 1],
    ['inline allow-all IPv4, a separate rule limiting IPv6', [V4], [V4, V6, V6_HTTPS], separateV6, [V4], 1],
    ['the same, recorded with ::/0', [V4, V6], [V4, V6, V6_HTTPS], separateV6, [V4], 1],
    ['the same, ::/0 revoked', [V4, V6], [V4, V6_HTTPS], separateV6, [V4], 0],
  ] as Array<[string, Rule[], Rule[], object, Rule[] | undefined, number]>)(
    'drift after the VPC gains IPv6 with %s',
    async (_name, observed, liveRules, context, declared, count) => {
      expect(await drift(observed, liveRules, context, declared)).toHaveLength(count);
    }
  );

  it('a revert of another rule keeps the ::/0 rule beside a separate allow-all IPv4 rule', () => {
    const desired = siblingOwnedRevertDesired(
      SG,
      G,
      { SecurityGroupEgress: [] },
      { SecurityGroupEgress: [V4, V6, HTTPS] },
      {},
      separateAll as never
    );
    const kept = desired['SecurityGroupEgress'] as Rule[];
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([V4, V6]));
  });

  it.each([
    ['inline allow-all IPv4 beside a separate rule limiting IPv6', group([V4], [V4, V6]), { R: egress(V6_HTTPS) }, [], ['Sg']],
    ['a separate allow-all IPv4 rule', group(undefined, [V6]), { R: egress(V4) }, [], []],
  ])('the deploy names a group holding ::/0: %s', (_name, sg, rules, separate, inline) => {
    const state = { resources: { Sg: sg, ...rules } };
    expect(legacySeparateEgressGroups(state)).toEqual(separate);
    expect(legacyIpv6EgressGroups(state)).toEqual(inline);
  });

  it.each([
    ['holding the default', group(undefined, [V4]), siblings, ['Sg']],
    ['healed', group(undefined, []), siblings, []],
    ['with inline egress', group([HTTPS], [HTTPS, V4]), siblings, []],
    ['declaring the default separately', group(undefined, [V4]), { R: egress(V4) }, []],
    ['with no separate rule', group(undefined, [V4]), {}, []],
  ])('the deploy names a group %s', (_name, sg, rules, named) => {
    expect(legacySeparateEgressGroups({ resources: { Sg: sg, ...rules } })).toEqual(named);
  });

  it('names a remedy the group accepts', () => {
    expect(legacySeparateEgressWarning('Sg', 'Parent~Child')).toContain(
      "'cdkd drift Parent --revert'"
    );
    const cc = legacySeparateEgressWarning('Sg', 'S', { ...group(), provisionedBy: 'cc-api' });
    expect(cc).toContain('revoke-security-group-egress');
    expect(cc).not.toContain('--revert');
  });
});
