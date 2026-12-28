import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9626: a property a write did not send can read back with the secret of before a
 * rotation, or one set outside cdkd. No text of either may reach the state, the journal or a log
 * line, whatever the type, the form of the reference and the route of the write.
 */

const secret = vi.hoisted(() => ({ pw: '', pin: '' }));
const log = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const write = (...args: unknown[]): void => void log.lines.push(args.map(String).join(' '));
  const fns = {
    setLevel: () => undefined,
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify(secret), VersionId: secret.pw };
    }
    destroy(): void {}
  },
}));

import { recordResolvedPair, redactForState } from '../../../src/deployment/secret-redaction.js';
import {
  replaceUnheldBaselineSecrets,
  withUnheldSecretsReplaced,
} from '../../../src/deployment/secret-redaction/redact-state/unheld-secrets.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

const SRC = join(import.meta.dirname, '../../../src/provisioning');

/** By each file that reads `changedProperties`: a type it updates, and a property holding text. */
const READERS: Readonly<Record<string, readonly [string, string] | 'names no property'>> = {
  'cloud-control/redshift-system-tables.ts': ['AWS::Redshift::Cluster', 'Description'],
  'cloud-control/service-tag-types.ts': ['AWS::MWAA::Environment', 'AirflowConfigurationOptions'],
  'providers/apigateway-provider.ts': ['AWS::ApiGateway::RestApi', 'Body'],
  'providers/apigateway/core.ts': ['AWS::ApiGateway::RestApi', 'Body'],
  'providers/apigateway/rest-api.ts': ['AWS::ApiGateway::RestApi', 'Description'],
  'providers/appsync/create-update.ts': ['AWS::AppSync::GraphQLApi', 'Name'],
  'providers/docdb/shared.ts': ['AWS::DocDB::DBCluster', 'MasterUserPassword'],
  'providers/ec2/instance-delete-on-termination.ts': ['AWS::EC2::Instance', 'BlockDeviceMappings'],
  'providers/ec2/instance-update.ts': ['AWS::EC2::Instance', 'UserData'],
  'providers/elbv2-listener-rule-emulator-provider.ts': [
    'AWS::ElasticLoadBalancingV2::ListenerRule',
    'Actions',
  ],
  'providers/firehose/shared.ts': [
    'AWS::KinesisFirehose::DeliveryStream',
    'HttpEndpointDestinationConfiguration',
  ],
  'providers/firehose/update.ts': [
    'AWS::KinesisFirehose::DeliveryStream',
    'RedshiftDestinationConfiguration',
  ],
  'providers/iam-user-group-provider.ts': ['AWS::IAM::User', 'LoginProfile'],
  'providers/iam-user-group/core.ts': ['AWS::IAM::User', 'LoginProfile'],
  'providers/iam-user-group/user-update.ts': ['AWS::IAM::User', 'Policies'],
  'providers/rds/instance-members.ts': ['AWS::RDS::DBInstance', 'ProcessorFeatures'],
  'providers/rds/instance-restore.ts': ['AWS::RDS::DBInstance', 'MasterUserPassword'],
  'providers/rds/instance-update.ts': ['AWS::RDS::DBInstance', 'MasterUserPassword'],
  'providers/rds/master-credentials.ts': ['AWS::RDS::DBCluster', 'MasterUserPassword'],
  'providers/servicediscovery-provider.ts': ['AWS::ServiceDiscovery::Service', 'Description'],
  'providers/servicediscovery/dispatch.ts': ['AWS::ServiceDiscovery::Service', 'Description'],
  'providers/servicediscovery/service.ts': ['AWS::ServiceDiscovery::Service', 'Description'],
  'providers/servicediscovery/shared.ts': ['AWS::ServiceDiscovery::Service', 'DnsConfig'],
  'providers/ssm-document-provider.ts': ['AWS::SSM::Document', 'Content'],
  'changed-properties-consumers.ts': 'names no property',
};

const readers = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((path) => path.endsWith('.ts'))
  .filter((path) => /\bchangedProperties\b/.test(readFileSync(join(SRC, path), 'utf-8')))
  .map((path) => relative(SRC, join(SRC, path)));

const TARGETS = [
  ...new Map(
    Object.values(READERS)
      .filter((reader) => typeof reader !== 'string')
      .map((reader) => [reader.join('.'), reader])
  ).values(),
];

const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
const PIN = '{{resolve:secretsmanager:s:SecretString:pin}}';

const FORMS: Readonly<Record<string, unknown>> = {
  whole: PW,
  embedded: `app --db ${PW}@h`,
  'embedded in a document with a list': { steps: [{ run: [`app --db ${PW}@h`], name: 'run' }] },
  'whole in a list': [PW, 'x'],
  'in a member': { A: 'plain', B: `app ${PW}@h` },
  'a short secret': `pin:${PIN};`,
  'a short secret in a list': ['x', `pin:${PIN};`],
  'two secrets': `a:${PW} b:${PIN}`,
  'by Fn::Join': { 'Fn::Join': ['', ['app ', PW, '@h']] },
  'by Fn::Sub': { 'Fn::Sub': `app \${AWS::Region} ${PW}@h` },
  'NoEcho, whole': { Ref: 'Pw' },
  'NoEcho, by Fn::Sub': { 'Fn::Sub': 'app ${Pw}@h' },
  'NoEcho, in a member': { A: 'plain', B: { 'Fn::Sub': 'app ${Pw}@h' } },
  'NoEcho, in a list': { a: [{ 'Fn::Sub': 'app ${Pw}@h' }] },
};

const FIRST = { pw: 'first-password-1', pin: 'q7~' };
const SECOND = { pw: 'second-password-2', pin: 'z9~' };
const OUTSIDE = { pw: 'outside-password-3', pin: 'w8~' };
const NO_ECHO = 'noecho-password-4';
const OUTSIDE_NO_ECHO = 'outside-password-5';
const SECRETS = [FIRST, SECOND, OUTSIDE].flatMap((values) => Object.values(values));
const ALL = [...SECRETS, NO_ECHO, OUTSIDE_NO_ECHO];

const editedText = (text: string): string =>
  text
    .replaceAll(FIRST.pw, OUTSIDE.pw)
    .replaceAll(FIRST.pin, OUTSIDE.pin)
    .replaceAll(NO_ECHO, OUTSIDE_NO_ECHO);

function mapped(value: unknown, list: (items: unknown[]) => unknown[]): unknown {
  if (typeof value === 'string') return editedText(value);
  if (Array.isArray(value)) return list(value.map((item) => mapped(item, list)));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapped(item, list)]));
}

const EVENTS: Readonly<Record<string, (world: UnsentSecretWorld, key: string) => void>> = {
  rotated: () => void Object.assign(secret, SECOND),
  'edited outside': ({ live }, key) => void (live[key] = mapped(live[key], (items) => items)),
  'edited outside, with an item more': ({ live }, key) =>
    void (live[key] = mapped(live[key], (items) => ['more', ...items])),
  'edited outside, under another member': ({ live }, key) => {
    const held = mapped(live[key], (items) => items) as Bag | string;
    live[key] =
      typeof held === 'object' && 'B' in held ? { A: held['A'], Other: held['B'] } : held;
  },
};

const templateOf = (type: string, key: string, value: unknown, tag: string): unknown => ({
  Parameters: { Pw: { Type: 'String', NoEcho: true, Default: NO_ECHO } },
  Resources: {
    R: { Type: type, Properties: {
        ...(value !== undefined && { [key]: value }),
        Tags: [{ Key: 'k', Value: tag }],
      } },
    Later: {
      Type: 'AWS::SNS::Topic',
      Properties: { DisplayName: tag },
      DependsOn: 'R',
    },
  },
});

function leaksIn(world: UnsentSecretWorld): string[] {
  const texts = { state: world.saved, journal: world.journaled, log: log.lines };
  return Object.entries(texts).flatMap(([where, value]) =>
    ALL.filter((text) => JSON.stringify(value).includes(text)).map((text) => `${where}: ${text}`)
  );
}

type Target = readonly [string, string];
const ROUTES: Readonly<
  Record<string, { cc?: boolean; again: (world: UnsentSecretWorld, value: unknown, target: Target) => Promise<void> }>
> = {
  'an update of its tags': { again: tagUpdate },
  'an update of its tags through Cloud Control': { cc: true, again: tagUpdate },
  'an update of its tags, without an earlier baseline': {
    again: async (world, value, target) => {
      delete world.state.resources['R']!.observedProperties;
      await tagUpdate(world, value, target);
    },
  },
  'a deploy that changes another resource, without an earlier baseline': {
    again: async (world, value, [type, key]) => {
      delete world.state.resources['R']!.observedProperties;
      const template = templateOf(type, key, value, '1') as { Resources: Record<string, Bag> };
      template.Resources['Later']!['Properties'] = { DisplayName: '2' };
      expect(await world.deploy(template)).toBeUndefined();
    },
  },
  'a deploy that fails and is rolled back': {
    again: async (world, value, [type, key]) => {
      world.failsLater = true;
      expect(await world.deploy(templateOf(type, key, value, '2'))).toBeInstanceOf(Error);
      if (!holdsNoEcho(value)) expect(world.sent.length).toBeGreaterThan(1);
    },
  },
};

async function tagUpdate(
  world: UnsentSecretWorld,
  value: unknown,
  [type, key]: Target
): Promise<void> {
  expect(await world.deploy(templateOf(type, key, value, '2'))).toBeUndefined();
  // The engine sends most properties with a `NoEcho` value again.
  if (!holdsNoEcho(value)) expect(world.sent).toEqual([['Tags']]);
}

const holdsNoEcho = (value: unknown): boolean =>
  ['{"Ref":"Pw"}', '${Pw}'].some((text) => JSON.stringify(value).includes(text));

async function run(target: Target, form: string, event: string, route: string) {
  const [type, key] = target;
  const { cc, again } = ROUTES[route]!;
  const world = new UnsentSecretWorld(type, cc ? 'cc-api' : 'sdk');
  expect(await world.deploy(templateOf(type, key, FORMS[form], '1'))).toBeUndefined();
  const before = structuredClone(world.state.resources['R']!.observedProperties![key]);
  // The premise: AWS holds the plaintext, and the first deploy stored none.
  expect(ALL.some((text) => JSON.stringify(world.live[key]).includes(text))).toBe(true);
  expect(leaksIn(world)).toEqual([]);
  EVENTS[event]!(world, key);
  await again(world, FORMS[form], target);
  return { world, before, after: world.state.resources['R']!.observedProperties?.[key] };
}

beforeEach(() => {
  Object.assign(secret, FIRST);
  log.lines.length = 0;
});

it('lists every file under src/provisioning that reads changedProperties', () => {
  expect([...readers].sort()).toEqual(Object.keys(READERS).sort());
});

describe('every type a provider may leave a property of unsent', () => {
  for (const target of TARGETS) {
    it.each(Object.keys(FORMS))(`${target.join('.')}: %s`, async (form) => {
      for (const event of ['rotated', 'edited outside']) {
        Object.assign(secret, FIRST);
        const { world, before, after } = await run(target, form, event, 'an update of its tags');
        expect(leaksIn(world)).toEqual([]);
        expect(after).toEqual(before);
      }
    });
  }
});

describe.each(Object.keys(ROUTES))('%s', (route) => {
  const isWithoutBaseline = route.includes('without an earlier baseline');
  for (const event of Object.keys(EVENTS)) {
    // Nothing tells such a member from one AWS adds beside a secret it does not return.
    if (isWithoutBaseline && event.endsWith('under another member')) continue;
    it.each(Object.keys(FORMS))(`${event}: %s`, async (form) => {
      const { world, before, after } = await run(
        ['AWS::SSM::Document', 'Content'],
        form,
        event,
        route
      );
      expect(leaksIn(world)).toEqual([]);
      // A rollback that cannot revert a `NoEcho` value may leave no baseline.
      // An item more beside a masked one: today's redaction masks both.
      const isMaskedList = form === 'NoEcho, in a list' && event.endsWith('an item more');
      if (!isWithoutBaseline && after !== undefined && !isMaskedList) expect(after).toEqual(before);
    });
  }
});

/** `state refresh-observed`, `import` and `drift --accept` redact their read this way. */
describe('a read stored without a deploy', () => {
  const written = Object.entries(FORMS).filter(
    ([, value]) => !JSON.stringify(value).includes('Pw') && !JSON.stringify(value).includes('Fn::')
  );
  for (const resolved of [false, true]) {
    it.each(written)(`${resolved ? 'the new secret resolved' : 'nothing resolved'}: %s`, (_, value) => {
      const secrets = new Map<string, string>();
      if (resolved) {
        for (const [token, plaintext] of [[PW, SECOND.pw], [PIN, SECOND.pin]] as const) {
          secrets.set(plaintext, token);
          recordResolvedPair(secrets, token, plaintext);
        }
      }
      const stale = JSON.parse(
        JSON.stringify(value).replaceAll(PW, FIRST.pw).replaceAll(PIN, FIRST.pin)
      ) as unknown;
      for (const list of [(items: unknown[]) => items, (items: unknown[]) => ['more', ...items]]) {
        for (const read of [stale, mapped(stale, list)]) {
          const stored = redactForState(
            { Content: read },
            { provenance: 'state-baseline', secrets, source: { Content: value } }
          );
          expect(ALL.filter((text) => JSON.stringify(stored).includes(text))).toEqual([]);
        }
      }
    });
  }
});

it('never takes an earlier value that shows what the read has masked', async () => {
  const value = { A: `app ${PW}@h`, B: { 'Fn::Sub': 'n ${Pw}' }, C: 'plain' };
  const older = 'older-noecho-value-6';
  for (const edit of [{}, { C: 'changed' }]) {
    Object.assign(secret, FIRST);
    const world = new UnsentSecretWorld('AWS::SSM::Document');
    const target: Target = ['AWS::SSM::Document', 'Content'];
    await world.deploy(templateOf(...target, value, '1'));
    Object.assign(secret, SECOND);
    Object.assign(world.live['Content'] as Bag, edit);
    const observed = world.state.resources['R']!.observedProperties!['Content'] as Bag;
    observed['B'] = `n ${older}`;
    world.saved.length = 0;
    expect(await world.deploy(templateOf(...target, value, '2'))).toBeUndefined();
    expect(leaksIn(world)).toEqual([]);
    expect(JSON.stringify(world.saved.at(-1))).not.toContain(older);
  }
  // The same in a member only AWS has.
  const world = new UnsentSecretWorld('AWS::SSM::Document');
  const target: Target = ['AWS::SSM::Document', 'Content'];
  Object.assign(secret, FIRST);
  await world.deploy(templateOf(...target, value, '1'));
  Object.assign(secret, SECOND);
  Object.assign(world.live['Content'] as Bag, { Echo: NO_ECHO });
  Object.assign(world.state.resources['R']!.observedProperties!['Content'] as Bag, { Echo: older });
  world.saved.length = 0;
  expect(await world.deploy(templateOf(...target, value, '2'))).toBeUndefined();
  expect(leaksIn(world)).toEqual([]);
  expect(JSON.stringify(world.saved.at(-1))).not.toContain(older);

  const read = { K: { A: `app ${FIRST.pw}`, B: '***' } };
  const properties = { K: { A: `app ${PW}`, B: '***' } };
  const earlier = { properties, observedProperties: { K: { A: `app ${PW}`, B: older } } };
  expect(
    withUnheldSecretsReplaced(read, properties, new Map(), { isFreshRead: true, earlier })
  ).toEqual(properties);
});

it.each([
  ['a whole reference, moved', [PW, 'k'], ['k', FIRST.pw], ['k', '***']],
  ['a reference in a text, moved', [`a ${PW}`, 'a k'], ['a k', `a ${FIRST.pw}`], ['a k', '***']],
  ['a new value after the old', [`a ${PW}`], [`a ${FIRST.pw}`, `a ${PW}`], ['***', `a ${PW}`]],
  ['a new value before the old', [`a ${PW}`], [`a ${PW}`, `a ${FIRST.pw}`], [`a ${PW}`, '***']],
  ['the new value in another place', [`a ${PW}`, 'k'], [`a ${FIRST.pw}`, `a ${PW}`], ['***', `a ${PW}`]],
  ['the one item left', [`a ${PW}`, 'k'], [`a ${FIRST.pw}`, 'k'], [`a ${PW}`, 'k']],
])('judges each place of a list: %s', (_, declared, read, stored) => {
  expect(
    withUnheldSecretsReplaced({ L: read }, { L: declared }, new Map(), { isFreshRead: true })
  ).toEqual({ L: stored });
});

it('takes the earlier mask for a value set outside, and no earlier value for a whole mask', () => {
  const stored = (read: unknown, declared: unknown, was: unknown): unknown =>
    withUnheldSecretsReplaced({ K: read }, { K: declared }, new Map(), {
      isFreshRead: true,
      earlier: { properties: { K: declared }, observedProperties: { K: was } },
    })['K'];
  expect(stored({ A: OUTSIDE_NO_ECHO }, { A: '***' }, { A: '***' })).toEqual({ A: '***' });
  // A mask only the baseline has stands for what was not certain, and can go.
  expect(stored({ A: 'x' }, { A: 'x' }, { A: '***' })).toEqual({ A: 'x' });
  expect(stored('***', { A: PW, B: 'x' }, { A: PW, B: 'y' })).toBe('***');
});

it('does not walk the baseline of a record without a secret', () => {
  const record = {
    get observedProperties(): Bag {
      return new Proxy({}, { ownKeys: () => expect.unreachable('the baseline was walked') });
    },
  };
  const evidence = { isFreshRead: true, earlier: { ...record, properties: { V: 'x' } } };
  replaceUnheldBaselineSecrets(record as never, { V: 'x' }, new Map(), evidence);
});

it('masks a list whose items it cannot tell apart, instead of claiming an order', () => {
  const read = { L: [`b ${FIRST.pw}`, `a ${FIRST.pw}`] };
  const properties = { L: [`a ${PW}`, `b ${PW}`] };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), { isFreshRead: true })).toEqual({
    L: ['***', '***'],
  });
  // A stored baseline no read made: a mask there would be drift nobody can clear.
  expect(withUnheldSecretsReplaced(read, properties, new Map(), { isFreshRead: false })).toEqual(
    read
  );
});

it('takes a plain ssm reference for a secret on a read, and keeps the value state holds there', () => {
  const properties = { V: 'x-{{resolve:ssm:/p}}' };
  const replaced = (read: string, isFreshRead: boolean, was?: string): unknown =>
    withUnheldSecretsReplaced({ V: read }, properties, new Map(), {
      isFreshRead,
      ...(was !== undefined && { earlier: { properties, observedProperties: { V: was } } }),
    })['V'];
  expect(replaced('x-outside', true)).toBe(properties.V);
  expect(replaced('x-outside', true, properties.V)).toBe(properties.V);
  expect(replaced('x-outside', true, 'x-accepted')).toBe('x-accepted');
  expect(replaced('x-accepted', true, 'x-accepted')).toBe('x-accepted');
  expect(replaced('x-accepted', false)).toBe('x-accepted');
});

it('keeps what a service shows in place of the secret', () => {
  const read = { Url: 'db://u:******@h', Whole: ['****', 'x'], Two: { A: 'a ***', B: 'old' } };
  const properties = {
    Url: `db://u:${PW}@h`,
    Whole: [PW, 'x'],
    Two: { A: `a ${PW}`, B: `b ${PW}` },
  };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), { isFreshRead: true })).toEqual({
    ...read,
    Two: { A: 'a ***', B: `b ${PW}` },
  });
});

describe('a document declared as text that AWS returns parsed', () => {
  const TEXTS: Readonly<Record<string, unknown>> = {
    JSON: `{"steps":[{"run":["app ${PW}@h"],"name":"run"}],"d":"as-is"}`,
    'JSON, a short secret': `{"steps":[{"run":["pin:${PIN};"]}],"d":"as-is"}`,
    'JSON, by Fn::Join': { 'Fn::Join': ['', ['{"steps":["app ', PW, '@h"],"d":"as-is"}']] },
    'JSON, NoEcho': { 'Fn::Sub': '{"steps":["app ${Pw}@h"],"d":"as-is"}' },
    YAML: `steps:\n- run: ["app ${PW}@h"]\nd: as-is\n`,
    'YAML, a short secret': `steps:\n- run: ["pin:${PIN};"]\nd: as-is\n`,
    'YAML, in a comment': `# app ${PW}@h\nd: as-is\n`,
  };
  for (const isBare of [false, true]) {
    it.each(Object.keys(TEXTS))(`${isBare ? 'no earlier baseline' : 'an earlier baseline'}: %s`, async (name) => {
      for (const event of ['rotated', 'edited outside']) {
        Object.assign(secret, FIRST);
        const target: Target = ['AWS::SSM::Document', 'Content'];
        const world = new UnsentSecretWorld(target[0]);
        world.render = (live) => ({ ...live, Content: parseYaml(live['Content'] as string) });
        await world.deploy(templateOf(...target, TEXTS[name], '1'));
        const { observedProperties: before } = world.state.resources['R']!;
        if (isBare) delete world.state.resources['R']!.observedProperties;
        EVENTS[event]!(world, 'Content');
        expect(await world.deploy(templateOf(...target, TEXTS[name], '2'))).toBeUndefined();
        expect(leaksIn(world), event).toEqual([]);
        const after = world.state.resources['R']!.observedProperties!['Content'];
        if (!isBare) expect(after, event).toEqual(before!['Content']);
      }
    });
  }
});

describe('beside the secret', () => {
  it.each(Object.keys(FORMS))('hides it when the template drops the property AWS keeps: %s', async (form) => {
    for (const event of ['rotated', 'edited outside']) {
      Object.assign(secret, FIRST);
      const world = new UnsentSecretWorld('AWS::MWAA::Environment');
      const key = 'AirflowConfigurationOptions';
      await world.deploy(templateOf(world.type, key, FORMS[form], '1'));
      EVENTS[event]!(world, key);
      world.keepsRemoved = true;
      expect(await world.deploy(templateOf(world.type, key, undefined, '2'))).toBeUndefined();
      expect(world.live[key]).toBeDefined();
      expect(leaksIn(world)).toEqual([]);
    }
  });

  const target: Target = ['AWS::SSM::Document', 'Content'];
  const form = 'in a member';

  it('keeps the earlier plain member, so drift reports the change made outside cdkd', async () => {
    const world = new UnsentSecretWorld(target[0]);
    await world.deploy(templateOf(...target, FORMS[form], '1'));
    Object.assign(secret, SECOND);
    world.live['Content'] = { ...(world.live['Content'] as Bag), A: 'changed' };
    await world.deploy(templateOf(...target, FORMS[form], '2'));
    expect(world.state.resources['R']!.observedProperties!['Content']).toEqual({
      A: 'plain',
      B: `app ${PW}@h`,
    });
  });

  it('stores what AWS holds after the property was sent with the new secret', async () => {
    const sentAgain: Target = ['AWS::MWAA::Environment', 'AirflowConfigurationOptions'];
    const world = new UnsentSecretWorld(sentAgain[0]);
    await world.deploy(templateOf(...sentAgain, FORMS[form], '1'));
    Object.assign(secret, SECOND);
    await world.deploy(templateOf(...sentAgain, { A: 'new', B: `app ${PW}@h` }, '2'));
    expect(world.sent).toEqual([[sentAgain[1], 'Tags']]);
    expect(world.state.resources['R']!.observedProperties![sentAgain[1]]).toEqual({
      A: 'new',
      B: `app ${PW}@h`,
    });
    expect(leaksIn(world)).toEqual([]);
  });

  it('takes the reference there also when a deploy changes only another resource', async () => {
    const world = new UnsentSecretWorld(target[0]);
    const template = templateOf(...target, FORMS[form], '1') as { Resources: Record<string, Bag> };
    await world.deploy(template);
    world.state.resources['R']!.observedProperties!['Content'] = {
      A: 'plain',
      B: `app ${OUTSIDE.pw}@h`,
    };
    world.saved.length = 0;
    template.Resources['Later']!['Properties'] = { DisplayName: '2' };
    await world.deploy(template);
    expect(world.sent).toEqual([]);
    expect(world.state.resources['R']!.observedProperties!['Content']).toEqual(FORMS[form]);
  });

  it('takes the reference where an older cdkd stored the previous secret', async () => {
    const world = new UnsentSecretWorld(target[0]);
    const value = FORMS['embedded in a document with a list'];
    await world.deploy(templateOf(...target, value, '1'));
    Object.assign(secret, SECOND);
    const record = world.state.resources['R']!;
    record.observedProperties!['Content'] = structuredClone(world.live['Content']);
    world.saved.length = 0;
    await world.deploy(templateOf(...target, value, '2'));
    expect(world.state.resources['R']!.observedProperties!['Content']).toEqual(value);
    expect(leaksIn({ ...world, saved: world.saved.slice(-1) } as never)).toEqual([]);
  });
});
