/**
 * Every list of the registry capture that AWS reads back with entries nobody sent: `aws:` tags,
 * and attribute lists shown whole with their defaults. A new one fails here until it is classified.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  isDefaultedAttributeList,
  isOwnTagList,
} from '../../../src/provisioning/cloud-control/settled-lists.js';
import { SEGMENT_TYPE } from '../../../src/provisioning/cloud-control/segment-tags.js';
import { SERVICE_TAG_TYPES } from '../../../src/provisioning/cloud-control/service-tag-types.js';

type Bag = Record<string, unknown>;
type Input = Parameters<typeof confirmLateApplyRevert>[0];
const capture = <T>(name: string): Record<string, T> =>
  (
    JSON.parse(
      readFileSync(join(resolve(__dirname, '../../fixtures'), `cfn-registry-${name}.json`), 'utf8')
    ) as { types: Record<string, T> }
  ).types;
const shapes = capture<Record<string, string> | null>('property-shapes');
const lists = Object.entries(shapes).flatMap(([type, members]) =>
  Object.entries(members ?? {})
    .filter(([path, shape]) => shape === 'array' && /^\w+$/.test(path))
    .map(([path]) => [type, path, members?.[`${path}[]`]] as const)
);

/** Settled at once, or still off when the bound passes. */
async function settles(
  resourceType: string,
  name: string,
  sent: unknown,
  live: unknown,
  previous?: unknown,
  context: Partial<NonNullable<Input['context']>> = {}
): Promise<boolean> {
  let clock = 0;
  const result = await confirmLateApplyRevert({
    logicalId: 'R',
    resourceType,
    physicalId: 'r',
    desired: { [name]: sent },
    previous: previous === undefined ? {} : { [name]: previous },
    context: { ...context, unsettledProperties: new Set([name]) },
    first: { physicalId: 'r', wasReplaced: false },
    read: () => Promise.resolve({ [name]: live } as Bag),
    resend: () => Promise.resolve({ physicalId: 'r', wasReplaced: false }),
    sleep: () => Promise.resolve(),
    pause: (ms: number) => {
      clock += ms;
      return Promise.resolve(true);
    },
    now: () => clock,
    debug: vi.fn(),
    warn: vi.fn(),
  } as Input);
  return result.leftUnsettled === undefined;
}
const entry = (Key: string, Value: string) => ({ Key, Value });
const SYSTEM = entry('aws:cloudformation:stack-name', 'S');

describe('the aws: tags AWS keeps beside the sent ones (go-to-k/cdkd#8873)', () => {
  it('classifies every tag list of the registry', () => {
    const others = lists
      .filter(([, name]) => name.endsWith('Tags'))
      .filter(([type, name]) => !isOwnTagList(type, name))
      .map(([type, name]) => `${type} ${name}`);
    expect(others.sort()).toEqual([
      'AWS::CertificateManager::AcmeEndpoint CertificateTags',
      'AWS::Connect::SecurityProfile AllowedAccessControlTags',
      'AWS::DataZone::Project ResourceTags',
      'AWS::DataZone::ProjectProfile ProjectResourceTags',
      'AWS::EC2::IPAMPool AllocationResourceTags',
      'AWS::ECR::RepositoryCreationTemplate ResourceTags',
      'AWS::FMS::Policy ResourceTags',
      'AWS::Inspector::ResourceGroup ResourceGroupTags',
      'AWS::LakeFormation::TagAssociation LFTags',
      'AWS::Omics::SequenceStore PropagatedSetLevelTags',
      'AWS::Rbin::Rule ExcludeResourceTags',
      'AWS::Rbin::Rule ResourceTags',
      'AWS::Synthetics::Canary ResourcesToReplicateTags',
      'AWS::WorkSpacesThinClient::Environment DeviceCreationTags',
    ]);
  });

  it('settles on every own tag list, whatever else a tag holds', async () => {
    const wrong: string[] = [];
    let seen = 0;
    for (const [type, name] of lists) {
      // These compare only the template's own tags, so another owner's tag does not hold them off.
      if (SERVICE_TAG_TYPES.has(type) || type === SEGMENT_TYPE) continue;
      if (!isOwnTagList(type, name)) continue;
      seen++;
      const tag = { ...entry('a', 'b'), PropagateAtLaunch: true };
      const system = { ...SYSTEM, PropagateAtLaunch: true };
      if (!(await settles(type, name, [tag], [tag, system]))) wrong.push(`${type} ${name}`);
      const stale = [tag, entry('stale', 'x'), system];
      if (await settles(type, name, [tag], stale)) wrong.push(`${type} ${name} stale`);
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(1000);
  });

  it.each(['key', 'TagKey'])('reads a tag spelled with %s', async (key) => {
    const tag = (k: string) => ({ [key]: k, value: 'v' });
    expect(await settles('AWS::T::T', 'Tags', [tag('a')], [tag('a'), tag('aws:x')])).toBe(true);
  });

  it('compares an aws: tag the template itself sends', async () => {
    const sent = [entry('aws:x', 'new')];
    expect(await settles('AWS::T::T', 'Tags', sent, [entry('aws:x', 'old')])).toBe(false);
    expect(await settles('AWS::T::T', 'Tags', sent, [entry('aws:x', 'new')])).toBe(true);
  });

  it('keeps an aws: entry of a list that is no tag list', async () => {
    const live = [entry('a', 'b'), SYSTEM];
    expect(await settles('AWS::Rbin::Rule', 'ResourceTags', [live[0]], live)).toBe(false);
    expect(await settles('AWS::CodeDeploy::DeploymentGroup', 'Ec2TagFilters', [live[0]], live)).toBe(
      false
    );
  });
});

describe('attribute lists AWS reads back whole (go-to-k/cdkd#8873)', () => {
  const attributeLists = lists.filter(
    ([, name, items]) => name.endsWith('Attributes') && items === 'object'
  );

  it('classifies every attribute list of the registry', () => {
    const split = (whole: boolean) =>
      attributeLists
        .filter(([type, name]) => isDefaultedAttributeList(type, name) === whole)
        .map(([type, name]) => `${type} ${name}`)
        .sort();
    expect(split(true)).toEqual([
      'AWS::ElasticLoadBalancingProxy::Proxy Attributes',
      'AWS::ElasticLoadBalancingV2::Listener ListenerAttributes',
      'AWS::ElasticLoadBalancingV2::LoadBalancer LoadBalancerAttributes',
      'AWS::ElasticLoadBalancingV2::TargetGroup TargetGroupAttributes',
    ]);
    expect(split(false)).toEqual([
      'AWS::AppStream::Entitlement Attributes',
      'AWS::Cognito::UserPoolUser UserAttributes',
      'AWS::SSO::InstanceAccessControlAttributeConfiguration AccessControlAttributes',
    ]);
  });

  const whole = attributeLists.filter(([type, name]) => isDefaultedAttributeList(type, name));
  describe.each(whole)('%s %s', (type, name) => {
    const sent = [entry('level', 'debug')];
    const live = [entry('level', 'debug'), entry('idle', '60'), entry('acl', '')];
    const at = (previous: unknown, context = {}, shown: unknown = live) =>
      settles(type, name, sent, shown, previous, context);

    it('settles beside the defaults of the keys not sent', async () => {
      expect(await at([entry('level', 'info')])).toBe(true);
      expect(await at(undefined)).toBe(true);
    });

    it('settles when the previous side is AWS list itself', async () => {
      expect(await at([entry('level', 'info'), entry('idle', '60'), entry('acl', '')])).toBe(true);
    });

    it('does not settle on an old value of a sent key, or without it', async () => {
      expect(await at(undefined, {}, [entry('level', 'info'), live[1]])).toBe(false);
      expect(await at(undefined, {}, [live[1]])).toBe(false);
    });

    it('does not settle while a dropped key keeps the value the template gave it', async () => {
      expect(await at([entry('idle', '60')])).toBe(false);
      expect(await at([entry('idle', '90')])).toBe(true);
      expect(await at(live, { unsettledRecordedValues: { [name]: [entry('idle', '60')] } })).toBe(
        false
      );
      const reference = [entry('idle', '{{resolve:ssm:idle}}')];
      expect(await at(reference)).toBe(false);
    });

    it('does not settle on a value a failed update left under a dropped key', async () => {
      const unsettledRecordedValues = { [name]: [entry('idle', '90')] };
      expect(await at(live, { unsettledRecordedValues })).toBe(false);
      const moved = [entry('level', 'debug'), entry('idle', '30'), entry('acl', '')];
      expect(await at(moved, { unsettledRecordedValues })).toBe(true);
    });

    it('compares the values by exact text', async () => {
      const shown = [entry('level', 'Debug'), live[1]];
      expect(await at(undefined, {}, shown)).toBe(false);
    });

    it('stays settled in the check the engine makes after the update', async () => {
      const provider = new CloudControlProvider();
      const held = (list: unknown) =>
        provider.unsettledValueSettled(type, name, { [name]: sent }, list);
      expect(held(live)).toBe(true);
      expect(held([entry('level', 'info'), live[1]])).toBe(false);
      expect(provider.unsettledValueSettled(type, name, {}, live)).toBeUndefined();
      const names = new Set([name]);
      const args = { provider, logicalId: 'R', physicalId: 'r', resourceType: type, names };
      const read = vi.spyOn(provider, 'readCurrentState').mockResolvedValue({ [name]: live });
      const kept = () =>
        unsettledAfterUpdate({ ...args, recordedProperties: {}, desired: { [name]: sent } });
      expect(await kept()).toEqual([]);
      read.mockResolvedValue({ [name]: [entry('level', 'info'), live[1]] });
      expect(await kept()).toEqual([name]);
    });

    it('does not settle on a key only the reverted update set', async () => {
      const context = { unsettledForwardValues: { [name]: [entry('idle', '90')] } };
      expect(await at(live, context)).toBe(false);
    });
  });

  it('leaves every other property to the usual comparison', () => {
    const provider = new CloudControlProvider();
    expect(provider.unsettledValueSettled('AWS::T::T', 'List', { List: ['a'] }, ['a'])).toBe(
      undefined
    );
  });

  it('compares any other attribute list as a whole', async () => {
    const sent = [entry('a', 'b')];
    const live = [...sent, entry('c', 'd')];
    expect(await settles('AWS::AppStream::Entitlement', 'Attributes', sent, live)).toBe(false);
  });
});

describe('the types whose tags change through their service (go-to-k/cdkd#8873)', () => {
  it.each([...SERVICE_TAG_TYPES.keys()])('%s: settles beside a tag of another owner', async (type) => {
    const context = { unsettledRecordedValues: { Tags: [entry('gone', 'x')] } };
    const at = (live: unknown[]) =>
      settles(type, 'Tags', [entry('a', 'b')], live, [entry('gone', 'x')], context);
    expect(await at([entry('a', 'b'), entry('other', 'o'), SYSTEM])).toBe(true);
    expect(await at([entry('a', 'old'), entry('other', 'o')])).toBe(false);
    expect(await at([entry('a', 'b'), entry('gone', 'x')])).toBe(false);
  });

  const identifiers = capture<string[]>('primary-identifiers');
  const readOnly = capture<string[][] | null>('read-only-paths');

  it.each([...SERVICE_TAG_TYPES.keys()])('%s: a tag list, and a physical id AWS assigns', (type) => {
    expect(shapes[type]?.['Tags']).toBe('array');
    const assigned = (readOnly[type] ?? []).map((path) => path.join('/'));
    const id = JSON.stringify(identifiers[type]);
    expect(assigned.some((path) => /Arn$/.test(path) && id.includes(path)), id).toBe(true);
  });
});
