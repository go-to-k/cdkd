/**
 * A template that declares a schema read-only property (go-to-k/cdkd#9059): some Regions' Cloud
 * Control refuses the create, naming every such path. Every type and path of the registry snapshot
 * runs against a fake that refuses as eu-west-3 was measured to on 2026-12-24.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCcSend = vi.fn();
const warn = vi.fn();

/** DescribeType answers with the snapshot's read-only paths, as the live registry does. */
async function describeType(command: { input?: { TypeName?: string } }) {
  const { READ_ONLY_PATHS_SNAPSHOT: known } =
    await import('../../../src/provisioning/read-only-snapshot.generated.js');
  const paths = known.get(command.input?.TypeName ?? '') ?? [];
  const readOnlyProperties = paths.map((path) => `/properties/${path.join('/')}`);
  return { Schema: JSON.stringify({ readOnlyProperties }) };
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('eu-west-3') } },
    cloudFormation: { send: describeType },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  createWithoutReadOnly,
  DOCUMENTED_INPUT_PATHS,
  ignoredReadOnlyPaths,
  readOnlyIdentifierPaths,
  readOnlyPathCfnApplies,
  refusedReadOnlyPaths,
  withReadOnlyElementPaths,
} from '../../../src/provisioning/cloud-control/declared-read-only.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { switchLakeFormationOffServiceLinkedRole } from '../../../src/provisioning/cloud-control/lakeformation-role-switch.js';
import { dropDeclaredReadOnlyPaths } from '../../../src/provisioning/cc-declared-read-only-paths.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { holdsOnlyReadOnlyMembers } from '../../../src/provisioning/cc-read-only-removal-proof.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const SECRET = 'declared-value-9059';

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v);

function declares(value: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return value !== undefined;
  const [head, ...rest] = path as [string, ...string[]];
  if (head === '*') return Array.isArray(value) && value.some((item) => declares(item, rest));
  return isBag(value) && Object.hasOwn(value, head) && declares(value[head], rest);
}

function put(root: Bag, path: readonly string[], value: unknown): void {
  let node: unknown = root;
  path.forEach((segment, i) => {
    const last = i === path.length - 1;
    const next = last ? value : path[i + 1] === '*' ? [{}] : {};
    if (segment === '*') {
      node = (node as unknown[])[0];
      return;
    }
    const bag = node as Bag;
    if (last || !(isBag(bag[segment]) || Array.isArray(bag[segment]))) bag[segment] = next;
    node = bag[segment];
  });
}

/** Paths ending in `*` name whole elements, which no declared member spells. */
const rows = [...READ_ONLY_PATHS_SNAPSHOT].map(
  ([type, paths]) => [type, paths.filter((p) => p.at(-1) !== '*')] as const
);

function refusal(paths: readonly string[]): Error {
  return Object.assign(
    new Error(
      `Invalid desired state: readOnlyProperties [${paths.map((p) => `/properties/${p}`).join(', ')}] cannot be specified`
    ),
    { name: 'ValidationException', $metadata: { httpStatusCode: 400 } }
  );
}

function refuseLikeAws(type: string, desired: Bag): void {
  const named = (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((path) => declares(desired, path));
  if (named.length > 0) throw refusal(named.map((path) => path.join('/')));
}

async function create(type: string, properties: Bag) {
  const sends: Bag[] = [];
  const warns: string[] = [];
  const result = await createWithoutReadOnly({
    logicalId: 'R',
    resourceType: type,
    properties,
    warn: (message) => void warns.push(message),
    send: async (desired) => {
      sends.push(structuredClone(desired));
      refuseLikeAws(type, desired);
      return 'made';
    },
  }).then(
    (made) => ({ made, error: undefined }),
    (error: Error) => ({ made: undefined, error })
  );
  return { ...result, sends, warns };
}

describe('every registry type and read-only path, against a Region that refuses them', () => {
  it('creates without the path, or explains a path CloudFormation applies', async () => {
    const shapes = { top: 0, nested: 0, element: 0, applied: 0 };
    for (const [type, paths] of rows) {
      for (const path of paths) {
        const at = `${type} ${path.join('.')}`;
        const properties: Bag = { ZzWritable: 1 };
        put(properties, path, SECRET);
        const before = structuredClone(properties);
        const { made, error, sends, warns } = await create(type, properties);
        expect(properties, at).toEqual(before);
        if (DOCUMENTED_INPUT_PATHS.get(type)?.includes(path.join('.'))) {
          expect(error?.message, at).toContain('but AWS documents it as an input');
          expect(sends, at).toHaveLength(1);
          expect(warns, at).toEqual([]);
          continue;
        }
        if (readOnlyPathCfnApplies(type, path.join('.'))) {
          expect(error?.message, at).toContain('but CloudFormation applies it');
          expect(sends, at).toHaveLength(1);
          expect(warns, at).toEqual([]);
          shapes.applied++;
          continue;
        }
        expect(error, at).toBeUndefined();
        expect(declares(made!.sent, path), at).toBe(false);
        expect(made!.sent['ZzWritable'], at).toBe(1);
        expect(sends.length, at).toBeLessThanOrEqual(2);
        expect(warns, at).toHaveLength(1);
        expect(warns[0], at).toContain('does NOT reach AWS');
        expect(warns[0], at).not.toContain(SECRET);
        shapes[path.includes('*') ? 'element' : path.length > 1 ? 'nested' : 'top']++;
      }
    }
    expect(shapes.top).toBeGreaterThanOrEqual(3000);
    expect(shapes.nested).toBeGreaterThanOrEqual(400);
    expect(shapes.element).toBeGreaterThanOrEqual(150);
    expect(shapes.applied).toBeGreaterThanOrEqual(9);
  });

  it('CloudControlProvider.create sends every type once more at most, with nothing read-only', async () => {
    const provider = new CloudControlProvider();
    const stop = new Error('stop after CreateResource');
    vi.spyOn(provider, 'waitForOperation').mockRejectedValue(stop);
    let created = 0;
    for (const [type, all] of rows) {
      // Needs a live security group read before its create.
      if (type === 'AWS::EC2::SecurityGroupEgress') continue;
      const inputs = DOCUMENTED_INPUT_PATHS.get(type) ?? [];
      const paths = all.filter(
        (path) =>
          !readOnlyPathCfnApplies(type, path.join('.')) && !inputs.includes(path.join('.'))
      );
      if (paths.length === 0) continue;
      const properties: Bag = { ZzWritable: 1 };
      for (const path of [...paths].sort((a, b) => a.length - b.length)) {
        put(properties, path, SECRET);
      }
      const desired: Bag[] = [];
      mockCcSend.mockImplementation(async (command: { input: { DesiredState?: string } }) => {
        if (command.input.DesiredState === undefined) return {};
        const bag = JSON.parse(command.input.DesiredState) as Bag;
        desired.push(bag);
        refuseLikeAws(type, bag);
        return { ProgressEvent: { RequestToken: 'tok' } };
      });
      await expect(provider.create('R', type, properties), type).rejects.toThrow(stop.message);
      expect(desired.length, type).toBeLessThanOrEqual(2);
      expect(paths.filter((path) => declares(desired.at(-1), path)), type).toEqual([]);
      created++;
    }
    expect(created).toBeGreaterThanOrEqual(1400);
  });
});

describe('what a create keeps', () => {
  it('drops an emptied parent, and keeps `{}` where the schema requires the parent', async () => {
    const optional = await create('AWS::Config::ConfigRule', { S: 1, Compliance: { Type: SECRET } });
    expect(optional.made?.sent).toEqual({ S: 1 });
    const required = await create('AWS::Transfer::WebApp', {
      IdentityProviderDetails: { ApplicationArn: SECRET },
    });
    expect(required.made?.sent).toEqual({ IdentityProviderDetails: {} });
    const nested = await create('AWS::ECS::Gateway', {
      Configuration: { HostSharedAlb: { CurrentAlbCount: 1 } },
    });
    expect(nested.made?.sent).toEqual({ Configuration: { HostSharedAlb: {} } });
  });

  it('keeps every array element in place, and drops an optional array of emptied elements', async () => {
    const type = 'AWS::Route53Resolver::FirewallRuleGroup';
    const rule = { Action: 'ALLOW' };
    const mixed = await create(type, {
      FirewallRules: [{ Status: SECRET }, { ...rule, FirewallThreatProtectionId: SECRET }, rule],
    });
    expect(mixed.made?.sent).toEqual({ FirewallRules: [{}, rule, rule] });
    const emptied = await create(type, { Name: 'n', FirewallRules: [{ Status: SECRET }] });
    expect(emptied.made?.sent).toEqual({ Name: 'n' });
  });

  it('keeps a write-only member beside a read-only one, over every type with both', async () => {
    let cases = 0;
    for (const [type, paths] of rows) {
      const writeOnly = WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
      for (const path of paths) {
        if (readOnlyPathCfnApplies(type, path.join('.'))) continue;
        for (const written of writeOnly) {
          if (written[0] !== path[0] || written.at(-1) === '*') continue;
          if (paths.some((p) => p.every((segment, i) => segment === written[i]))) continue;
          const properties: Bag = {};
          put(properties, path, SECRET);
          put(properties, written, 'write-only');
          if (!declares(properties, path)) continue;
          const { made } = await create(type, properties);
          expect(declares(made?.sent, written), `${type} ${written.join('.')}`).toBe(true);
          cases++;
        }
      }
    }
    expect(cases).toBeGreaterThanOrEqual(5);
  });

  it('drops a path the schema marks read-only and write-only alike', async () => {
    const both = rows.flatMap(([type, paths]) =>
      paths
        .filter((p) => WRITE_ONLY_PATHS_SNAPSHOT.get(type)?.some((w) => w.join() === p.join()))
        .map((path) => [type, path] as const)
    );
    for (const [type, path] of both) {
      const properties: Bag = { ZzWritable: 1 };
      put(properties, path, SECRET);
      const { made } = await create(type, properties);
      expect(declares(made?.sent, path), `${type} ${path.join('.')}`).toBe(false);
    }
  });
});

describe('the retry', () => {
  it('sends once more, and never a third time', async () => {
    const send = vi.fn(async () => {
      throw refusal(['Arn']);
    });
    await expect(
      createWithoutReadOnly({
        logicalId: 'R',
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmName: 'a', Arn: 'x' },
        warn: vi.fn(),
        send,
      })
    ).rejects.toThrow('cannot be specified');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('answers only the synchronous refusal, never a failed progress event or another error', () => {
    const text = refusal(['Arn', 'Compliance/Type', 'Rules/*/Status']);
    expect(refusedReadOnlyPaths(text)).toEqual(['Arn', 'Compliance.Type', 'Rules.*.Status']);
    const event = new CloudControlOperationFailedError(
      `CREATE failed for R: ${text.message}`,
      'T',
      'R',
      'id-1',
      'InvalidRequest',
      'CREATE'
    );
    expect(refusedReadOnlyPaths(event)).toEqual([]);
    expect(refusedReadOnlyPaths(Object.assign(new Error('Model validation failed (#: x)'), { name: 'ValidationException' }))).toEqual([]);
    expect(refusedReadOnlyPaths(undefined)).toEqual([]);
  });

  it.each([
    ['AWS::DLM::LifecyclePolicy', { PolicyDetails: { CrossRegionCopyConfiguration: { Destinations: [{ TargetRegion: 'eu-west-1' }] } } }, 'PolicyDetails.CrossRegionCopyConfiguration '],
    ['AWS::Signer::SigningProfile', { PlatformId: 'p', ProfileName: 'n' }, 'ProfileName '],
    ['AWS::CodeArtifact::Repository', { RepositoryName: 'r', DomainOwner: '123456789012' }, 'DomainOwner '],
  ])('refuses %s without a retry: CloudFormation applies the value', async (type, properties, named) => {
    const { error, sends } = await create(type, properties);
    expect(sends).toHaveLength(1);
    expect(error?.message).toContain(`Cloud Control refuses ${named}in this Region`);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });
});

describe('a Region that accepts read-only values', () => {
  const accept = async (type: string, properties: Bag) => {
    const warns: string[] = [];
    const send = vi.fn(async () => 'made');
    const { sent } = await createWithoutReadOnly({
      logicalId: 'R',
      resourceType: type,
      properties,
      warn: (message) => void warns.push(message),
      send,
    });
    expect(send).toHaveBeenCalledTimes(1);
    return { sent, warns };
  };

  it('sends what the template declares, without a warning', async () => {
    const properties = { ConfigRuleName: 'r', Compliance: { Type: 'NON_COMPLIANT' } };
    expect(await accept('AWS::Config::ConfigRule', properties)).toEqual({ sent: properties, warns: [] });
  });

  it('never sends a read-only identifier, which Cloud Control would report as the new resource', async () => {
    const { sent, warns } = await accept('AWS::AppConfig::Application', { Name: 'n', ApplicationId: SECRET });
    expect(sent).toEqual({ Name: 'n' });
    expect(warns).toHaveLength(1);
    expect(rows.filter(([type]) => readOnlyIdentifierPaths(type).length > 0).length).toBeGreaterThanOrEqual(1300);
  });
});

describe('the Lake Formation register', () => {
  beforeEach(() => {
    mockCcSend.mockReset();
  });

  it('leaves a declared read-only Id out as a create does', async () => {
    const type = 'AWS::LakeFormation::Resource';
    const desired: Bag[] = [];
    mockCcSend.mockImplementation(async (command: { constructor: { name: string }; input: { DesiredState?: string } }) => {
      if (command.constructor.name === 'GetResourceCommand') {
        throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
      }
      desired.push(JSON.parse(command.input.DesiredState!) as Bag);
      refuseLikeAws(type, desired.at(-1)!);
      return { ProgressEvent: { RequestToken: 'tok' } };
    });
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'waitForOperation').mockResolvedValue({ Identifier: 'arn' });
    await switchLakeFormationOffServiceLinkedRole(provider, {
      logicalId: 'R',
      physicalId: 'arn',
      resourceType: type,
      properties: { ResourceArn: 'arn', Id: SECRET },
      previousProperties: {},
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    expect(desired.at(-1)).toEqual({ ResourceArn: 'arn' });
  });
});

describe('a later deploy that changes only the read-only value', () => {
  it('leaves nothing to send, over every path', () => {
    for (const [type, segments] of rows) {
      const paths = withReadOnlyElementPaths(
        type,
        segments.filter((p) => !p.includes('*')).map((p) => p.join('.'))
      );
      for (const path of segments) {
        const [before, after]: [Bag, Bag] = [{ ZzWritable: 1 }, { ZzWritable: 1 }];
        put(before, path, 'old');
        put(after, path, 'new');
        dropDeclaredReadOnlyPaths([before, after], paths);
        if (DOCUMENTED_INPUT_PATHS.get(type)?.includes(path.join('.'))) {
          expect(after, `${type} ${path.join('.')}`).not.toEqual(before);
          continue;
        }
        expect(after, `${type} ${path.join('.')}`).toEqual(before);
      }
    }
  });

  it('CloudControlProvider.update sends no read-only value inside a changed list', async () => {
    clearReadOnlyPropertiesCache();
    let patch = '';
    mockCcSend.mockImplementation(async (command: { input: { PatchDocument?: string } }) => {
      if (command.input.PatchDocument === undefined) {
        return { ResourceDescription: { Properties: '{"FirewallRules":[{"Priority":1}]}' } };
      }
      patch = command.input.PatchDocument;
      throw new Error('stop after UpdateResource');
    });
    const rules = (Priority: number) => ({
      FirewallRules: [{ Priority, FirewallThreatProtectionId: SECRET }],
    });
    const type = 'AWS::Route53Resolver::FirewallRuleGroup';
    await expect(
      new CloudControlProvider().update('R', 'rg-1', type, rules(2), rules(1))
    ).rejects.toThrow('stop after UpdateResource');
    expect(patch).toContain('"Priority":2');
    expect(patch).not.toContain(SECRET);
  });

  it('CloudControlProvider.update still sends a changed reference to an existing model', async () => {
    clearReadOnlyPropertiesCache();
    let patch = '';
    mockCcSend.mockImplementation(async (command: { input: { PatchDocument?: string } }) => {
      if (command.input.PatchDocument === undefined) {
        return { ResourceDescription: { Properties: '{"AssociatedModels":[{"Arn":"m1"}]}' } };
      }
      patch = command.input.PatchDocument;
      throw new Error('stop after UpdateResource');
    });
    const type = 'AWS::FraudDetector::Detector';
    const models = (...arns: string[]) => ({ AssociatedModels: arns.map((Arn) => ({ Arn })) });
    await expect(
      new CloudControlProvider().update('R', 'd-1', type, models('m1', 'm2'), models('m1'))
    ).rejects.toThrow('stop after UpdateResource');
    expect(patch).toContain('"Arn":"m2"');
    expect(patch).not.toContain('{}');
  });

  it('a removed list still counts as a removal to confirm, over every list member', () => {
    let checked = 0;
    for (const [type, segments] of rows) {
      const whole = segments.filter((p) => !p.includes('*')).map((p) => `${p.join('.')}.`);
      for (const path of segments.filter((p) => p.includes('*'))) {
        // The object holding the list is itself read-only.
        if (whole.some((at) => path.join('.').startsWith(at))) continue;
        checked++;
        const bag: Bag = {};
        put(bag, path, 'v');
        const at = `${type} ${path.join('.')}`;
        expect(holdsOnlyReadOnlyMembers(type, path[0]!, bag[path[0]!]), at).toBe(false);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(100);
  });

  it('CloudControlProvider.update still sends a changed reference to an existing event type', async () => {
    clearReadOnlyPropertiesCache();
    let patch = '';
    mockCcSend.mockImplementation(async (command: { input: { PatchDocument?: string } }) => {
      if (command.input.PatchDocument === undefined) {
        return {
          ResourceDescription: { Properties: '{"EventType":{"Arn":"e1","Inline":false}}' },
        };
      }
      patch = command.input.PatchDocument;
      throw new Error('stop after UpdateResource');
    });
    const type = 'AWS::FraudDetector::Detector';
    const event = (Arn: string) => ({ EventType: { Arn, Inline: false } });
    await expect(
      new CloudControlProvider().update('R', 'd-1', type, event('e2'), event('e1'))
    ).rejects.toThrow('stop after UpdateResource');
    expect(patch).toContain('e2');
  });

  it('ignores no documented input, listed or not, in an update or in the comparison', async () => {
    const seen = { element: 0, plain: 0 };
    for (const [type, inputs] of DOCUMENTED_INPUT_PATHS) {
      const plain = (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? [])
        .filter((path) => !path.includes('*'))
        .map((path) => path.join('.'));
      const dropped = [
        ...(withReadOnlyElementPaths(type, plain) ?? []),
        ...(await ignoredReadOnlyPaths(type)),
      ];
      for (const path of inputs) {
        expect(dropped, `${type} ${path}`).not.toContain(path);
        seen[path.includes('*') ? 'element' : 'plain']++;
      }
    }
    expect(seen).toEqual({ element: 8, plain: 1 });
  });

  it('names only read-only paths of the schema as documented inputs', () => {
    for (const [type, paths] of DOCUMENTED_INPUT_PATHS) {
      const known = (READ_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path.join('.'));
      expect(known, type).toEqual(expect.arrayContaining([...paths]));
    }
  });

  it('marks nothing unsettled, though AWS never shows the declared value', async () => {
    clearReadOnlyPropertiesCache();
    const provider = new CloudControlProvider();
    let checked = 0;
    for (const [type, segments] of rows) {
      const ignored = new Set(await ignoredReadOnlyPaths(type));
      for (const path of segments) {
        if (!ignored.has(path.join('.'))) continue;
        const [before, after, aws]: [Bag, Bag, Bag] = [{}, {}, {}];
        put(before, path, 'old');
        put(after, path, 'new');
        put(aws, path, 'old');
        const base = { physicalId: 'p', resourceType: type, attributes: {}, dependencies: [] };
        const named = await unappliedSentKeys({
          provider,
          prior: { ...base, properties: before, observedProperties: aws } as ResourceState,
          record: { ...base, properties: after } as ResourceState,
          readback: structuredClone(aws),
        });
        expect(named, `${type} ${path.join('.')}`).toEqual([]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(3500);
  });
});
