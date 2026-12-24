/**
 * Every list of the registry capture that AWS reads back with entries nobody sent: `aws:` tags,
 * and attribute lists shown whole with their defaults. A new one fails here until it is classified.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import { unappliedMarkKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  isDefaultedAttributeList,
  isOwnTagList,
  withConfirmedLists,
} from '../../../src/provisioning/cloud-control/settled-lists.js';
import { IN_PLACE_TAG_TYPES } from '../../../src/provisioning/in-place-tag-types.js';
import { serviceTagBaseline } from '../../../src/provisioning/cloud-control/rollback-tag-ownership.js';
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

async function confirm(
  resourceType: string,
  name: string,
  sent: unknown,
  live: unknown,
  previous?: unknown,
  context: Partial<NonNullable<Input['context']>> = {}
): ReturnType<typeof confirmLateApplyRevert> {
  let clock = 0;
  return confirmLateApplyRevert({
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
}
/** Settled at once, or still off when the bound passes. */
const settles = async (...args: Parameters<typeof confirm>): Promise<boolean> =>
  (await confirm(...args)).leftUnsettled === undefined;
/** The same for a rollback, which throws at the bound. */
const restores = (
  type: string,
  name: string,
  sent: unknown,
  live: unknown,
  context: Parameters<typeof settles>[5]
) => settles(type, name, sent, live, undefined, context).catch(() => false);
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
      const other = [{ ...tag, PropagateAtLaunch: false }, system];
      if (await settles(type, name, [tag], other)) wrong.push(`${type} ${name} member`);
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(1000);
  });

  it.each(['key', 'TagKey'])('reads a tag spelled with %s', async (key) => {
    const tag = (k: string) => ({ [key]: k, value: 'v' });
    expect(await settles('AWS::T::T', 'Tags', [tag('a')], [tag('a'), tag('aws:x')])).toBe(true);
  });

  it('compares each tag by exact text, a stand-in only for itself', async () => {
    const at = (sent: unknown[], live: unknown[]) =>
      settles('AWS::Route53::HealthCheck', 'HealthCheckTags', sent, live);
    expect(await at([entry('Env', 'Prod')], [entry('Env', 'prod')])).toBe(false);
    const reference = entry('a', '{{resolve:ssm:a}}');
    expect(await at([reference, entry('b', 'new')], [entry('a', 's'), entry('b', 'old')])).toBe(false);
    expect(await at([reference, entry('b', 'new')], [entry('a', 's'), entry('b', 'new')])).toBe(true);
  });

  it('sees a tag AWS kept beside a stand-in', async () => {
    const reference = entry('Env', '{{resolve:ssm:a}}');
    for (const extra of ['x', '****']) {
      const live = [entry('Env', 's'), entry('gone', extra)];
      expect(await settles('AWS::Route53::HealthCheck', 'HealthCheckTags', [reference], live)).toBe(
        false
      );
    }
  });

  it('compares a restored snapshot by exact text too', async () => {
    const [type, name] = ['AWS::Route53::HealthCheck', 'HealthCheckTags'];
    const sent = [entry('Env', 'Prod')];
    const context = {
      replayingState: true,
      restoredReadModelKeys: new Set([name]),
      restoredObservedProperties: { [name]: [...sent, SYSTEM] },
    };
    expect(await restores(type, name, sent, [entry('Env', 'prod'), SYSTEM], context)).toBe(false);
    expect(await restores(type, name, sent, [...sent, SYSTEM], context)).toBe(true);
    // A snapshot that holds a reference proves nothing about the value AWS shows.
    const redacted = { [name]: [entry('Env', '{{resolve:ssm:a}}')] };
    const hidden = { ...context, restoredObservedProperties: redacted };
    expect(await restores(type, name, sent, [entry('Env', 'Dev')], hidden)).toBe(false);
    expect(await restores(type, name, sent, sent, hidden)).toBe(true);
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

    it('settles on the default AWS put back under a dropped key, however often it is sent', async () => {
      // A retry of a drop AWS already applied: before and after the update AWS shows the default.
      const unsettledRecordedValues = { [name]: [entry('idle', '90')] };
      expect(await at(live, { unsettledRecordedValues })).toBe(true);
      const kept = [entry('level', 'debug'), entry('idle', '90'), entry('acl', '')];
      expect(await at(kept, { unsettledRecordedValues }, kept)).toBe(false);
    });

    it('settles a rollback on what AWS held before the failed deploy', async () => {
      const context = {
        replayingState: true,
        unsettledForwardValues: { [name]: [entry('idle', '60')] },
      };
      const before = { restoredObservedProperties: { [name]: live } };
      expect(await restores(type, name, sent, live, { ...context, ...before })).toBe(true);
      expect(await restores(type, name, sent, live, context)).toBe(false);
    });

    it('compares the values by exact text', async () => {
      const shown = [entry('level', 'Debug'), live[1]];
      expect(await at(undefined, {}, shown)).toBe(false);
    });

    it('names the list confirmed, and leaves drift to report a dropped key AWS kept', async () => {
      const names = ['Name', 'Tags', name];
      const shown = { Name: 'n', Tags: [], [name]: live };
      expect(withConfirmedLists(type, { physicalId: 'r' }, names, shown)).toEqual({
        physicalId: 'r',
        confirmedLists: [name],
      });
      // The engine reads again what this read did not show.
      for (const none of [undefined, { Name: 'n' }]) {
        expect(withConfirmedLists(type, { physicalId: 'r' }, names, none)).toEqual({ physicalId: 'r' });
      }
      expect((await confirm(type, name, sent, live)).confirmedLists).toEqual([name]);
      const old = [entry('level', 'info')];
      expect((await confirm(type, name, sent, old)).confirmedLists).toBeUndefined();
      const properties = { [name]: sent };
      const resource = {
        ...{ physicalId: 'r', resourceType: type, properties, attributes: {}, dependencies: [] },
        ...{ observedProperties: { [name]: live }, unsettledProperties: [name] },
      };
      const provider = new CloudControlProvider();
      const aws = { [name]: live };
      const reported = await withUnsettledRecordChanges({ resource, provider, aws, changes: [] });
      expect(reported.map((change) => change.path)).toEqual([name]);
      expect(await unappliedMarkKeys(resource, provider)).toEqual([name]);
    });

    it('does not settle while a key only the reverted update set keeps its value', async () => {
      const context = { unsettledForwardValues: { [name]: [entry('idle', '60')] } };
      expect(await at(live, context)).toBe(false);
      const other = { unsettledForwardValues: { [name]: [entry('idle', '90')] } };
      expect(await at(live, other)).toBe(true);
    });
  });

  it('names a held list although another property stays off', async () => {
    const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const name = 'TargetGroupAttributes';
    const sent = [entry('level', 'debug')];
    let clock = 0;
    const result = await confirmLateApplyRevert({
      ...{ logicalId: 'R', resourceType: type, physicalId: 'r' },
      desired: { [name]: sent, Name: 'new' },
      context: { unsettledProperties: new Set([name, 'Name']) },
      first: { physicalId: 'r', wasReplaced: false },
      read: () => Promise.resolve({ [name]: [...sent, entry('idle', '60')], Name: 'old' }),
      resend: () => Promise.resolve({ physicalId: 'r', wasReplaced: false }),
      sleep: () => Promise.resolve(),
      pause: (ms: number) => Promise.resolve((clock += ms) > 0),
      now: () => clock,
      debug: vi.fn(),
      warn: vi.fn(),
    });
    expect(result).toMatchObject({ leftUnsettled: ['Name'], confirmedLists: [name] });
  });

  it('confirms no list of another kind', () => {
    const result = { physicalId: 'r' };
    expect(withConfirmedLists('AWS::T::T', result, ['List', 'Tags'], { List: [], Tags: [] })).toBe(result);
  });

  it('compares any other attribute list as a whole', async () => {
    const sent = [entry('a', 'b')];
    const live = [...sent, entry('c', 'd')];
    expect(await settles('AWS::AppStream::Entitlement', 'Attributes', sent, live)).toBe(false);
  });
});

describe('the types whose tags change through their service (go-to-k/cdkd#8873)', () => {
  it.each([...SERVICE_TAG_TYPES.keys()])('%s: settles beside a tag of another owner', async (type) => {
    const shaped = (tags: Array<{ Key: string; Value: string }>) =>
      IN_PLACE_TAG_TYPES.get(type) === 'object'
        ? Object.fromEntries(tags.map((tag) => [tag.Key, tag.Value]))
        : tags;
    const gone = shaped([entry('gone', 'x')]);
    const context = { unsettledRecordedValues: { Tags: gone } };
    const at = (live: unknown[]) =>
      settles(type, 'Tags', shaped([entry('a', 'b')]), shaped(live as never), gone, context);
    expect(await at([entry('a', 'b'), entry('other', 'o'), SYSTEM])).toBe(true);
    expect(await at([entry('a', 'old'), entry('other', 'o')])).toBe(false);
    expect(await at([entry('a', 'b'), entry('gone', 'x')])).toBe(false);
  });

  it.each([...SERVICE_TAG_TYPES.keys()])('%s: finds the tag a failed update added', (type) => {
    const shaped = (names: string[]) =>
      IN_PLACE_TAG_TYPES.get(type) === 'object'
        ? Object.fromEntries(names.map((name) => [name, 'v']))
        : names.map((name) => entry(name, 'v'));
    const recorded = { Tags: shaped(['keep']) };
    const baseline = serviceTagBaseline(recorded, recorded, { Tags: shaped(['keep', 'k', 'other']) }, {
      unsettledItems: new Map([['Tags', new Set(['k'])]]),
    });
    expect(baseline['Tags']).toEqual([entry('keep', 'v'), entry('k', 'v')]);
  });

  const identifiers = capture<string[]>('primary-identifiers');
  const readOnly = capture<string[][] | null>('read-only-paths');

  it.each([...SERVICE_TAG_TYPES])('%s: its tag shape, and an ARN AWS assigns', (type, row) => {
    expect(shapes[type]?.['Tags']).toBe(IN_PLACE_TAG_TYPES.get(type) ?? 'array');
    const assigned = (readOnly[type] ?? []).map((path) => path.join('/'));
    if (row.arn) {
      const model = Object.fromEntries(assigned.map((path) => [path, path]));
      expect(row.arn(model), String(assigned)).toMatch(/Arn$/);
      return;
    }
    const id = JSON.stringify(identifiers[type]);
    expect(assigned.some((path) => /Arn$/.test(path) && id.includes(path)), id).toBe(true);
  });
});
