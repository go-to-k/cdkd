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
import { recordProvenPublicExpression, recordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { withLeftOutKeys } from '../../../src/deployment/unsent-baseline.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

const SRC = join(import.meta.dirname, '../../../src/provisioning');

/**
 * What such a file does about a property it leaves out: `reports` it as `leftOutProperties`, or a
 * reason why there is nothing to report (`always sent`: wherever a secret is). `on main` is for a type
 * that stays as it was: a change made outside cdkd to a text beside the secret can still become the
 * baseline there.
 */
type Answer = 'reports' | `reported by ${string}` | 'never read back' | 'always sent' | 'decides no write' | 'on main';

/** By each file that reads `changedProperties`: a type it updates, a property holding text, and
 * what it answers for one it leaves out. */
const READERS: Readonly<Record<string, readonly [string, string, Answer] | 'names no property'>> = {
  'cloud-control/redshift-system-tables.ts': ['AWS::Redshift::Cluster', 'Description', 'decides no write'],
  'cloud-control/service-tag-types.ts': ['AWS::MWAA::Environment', 'AirflowConfigurationOptions', 'reported by cloud-control/update.ts'],
  'providers/apigateway-provider.ts': ['AWS::ApiGateway::RestApi', 'Body', 'never read back'],
  'providers/apigateway/core.ts': ['AWS::ApiGateway::RestApi', 'Body', 'never read back'],
  'providers/apigateway/rest-api.ts': ['AWS::ApiGateway::RestApi', 'Body', 'never read back'],
  'providers/appsync/create-update.ts': ['AWS::AppSync::GraphQLApi', 'Name', 'reports'],
  'providers/docdb/shared.ts': ['AWS::DocDB::DBCluster', 'MasterUserPassword', 'never read back'],
  'providers/ec2/instance-delete-on-termination.ts': ['AWS::EC2::Instance', 'BlockDeviceMappings', 'decides no write'],
  'providers/ec2/instance-update.ts': ['AWS::EC2::Instance', 'UserData', 'reports'],
  'providers/elbv2-listener-rule-emulator-provider.ts': ['AWS::ElasticLoadBalancingV2::ListenerRule', 'Actions', 'reports'],
  'providers/firehose/shared.ts': ['AWS::KinesisFirehose::DeliveryStream', 'HttpEndpointDestinationConfiguration', 'decides no write'],
  'providers/firehose/update.ts': ['AWS::KinesisFirehose::DeliveryStream', 'RedshiftDestinationConfiguration', 'decides no write'],
  'providers/glue/job-fill-in.ts': ['AWS::Glue::Job', 'DefaultArguments', 'always sent'],
  'providers/iam-user-group-provider.ts': ['AWS::IAM::User', 'LoginProfile', 'never read back'],
  'providers/iam-user-group/core.ts': ['AWS::IAM::User', 'LoginProfile', 'never read back'],
  'providers/iam-user-group/user-update.ts': ['AWS::IAM::User', 'LoginProfile', 'never read back'],
  'providers/rds/instance-members.ts': ['AWS::RDS::DBInstance', 'ProcessorFeatures', 'on main'],
  'providers/rds/instance-restore.ts': ['AWS::RDS::DBInstance', 'MasterUserPassword', 'on main'],
  'providers/rds/instance-update.ts': ['AWS::RDS::DBInstance', 'MasterUserPassword', 'on main'],
  'providers/rds/master-credentials.ts': ['AWS::RDS::DBCluster', 'MasterUserPassword', 'never read back'],
  'providers/servicediscovery-provider.ts': ['AWS::ServiceDiscovery::Service', 'Description', 'reported by providers/servicediscovery/service.ts'],
  'providers/servicediscovery/dispatch.ts': ['AWS::ServiceDiscovery::Service', 'Description', 'reported by providers/servicediscovery/service.ts'],
  'providers/servicediscovery/service.ts': ['AWS::ServiceDiscovery::Service', 'Description', 'reports'],
  'providers/servicediscovery/shared.ts': ['AWS::ServiceDiscovery::Service', 'DnsConfig', 'reported by providers/servicediscovery/service.ts'],
  'providers/ssm-document-provider.ts': ['AWS::SSM::Document', 'Content', 'reports'],
  'changed-properties-consumers.ts': 'names no property',
};

const reportsLeftOut = (path: string): boolean =>
  /\bleftOutProperties\b/.test(readFileSync(join(SRC, path), 'utf-8'));

const readers = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((path) => path.endsWith('.ts'))
  .filter((path) => /\bchangedProperties\b/.test(readFileSync(join(SRC, path), 'utf-8')))
  .map((path) => relative(SRC, join(SRC, path)));

const TARGETS = [
  ...new Map(
    Object.values(READERS)
      .filter((reader) => typeof reader !== 'string')
      .map(([type, key]) => [`${type}.${key}`, [type, key] as const])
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

it('says for each of them how a property it leaves out is known', () => {
  for (const [path, reader] of Object.entries(READERS)) {
    const answer = typeof reader === 'string' ? reader : reader[2];
    expect(reportsLeftOut(path), path).toBe(answer === 'reports');
    if (answer.startsWith('reported by ')) {
      expect(reportsLeftOut(answer.replace('reported by ', '')), path).toBe(true);
    }
  }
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
    withUnheldSecretsReplaced(read, properties, new Map(), { earlier })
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
    withUnheldSecretsReplaced({ L: read }, { L: declared }, new Map(), {})
  ).toEqual({ L: stored });
});

it('takes the earlier mask for a value set outside, and no earlier value for a whole mask', () => {
  const stored = (read: unknown, declared: unknown, was: unknown): unknown =>
    withUnheldSecretsReplaced({ K: read }, { K: declared }, new Map(), {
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
  const evidence = { earlier: { ...record, properties: { V: 'x' } } };
  replaceUnheldBaselineSecrets(record as never, { V: 'x' }, new Map(), evidence);
});

it.each([
  ['an outside text beside the new value', `a ${PW}`, `a ${PW} ${FIRST.pw}`, `a ${PW}`],
  ['the old value in another item', [`a ${PW}`, 'k'], [`a ${PW}`, `b ${FIRST.pw}`], [`a ${PW}`, '***']],
  ['a member beside it', { A: PW, B: 'x' }, { A: PW, B: `b ${FIRST.pw}` }, { A: PW, B: '***' }],
  ['a member more', { A: PW }, { A: PW, C: FIRST.pw }, { A: PW, C: '***' }],
  ['another object in a list', [{ r: PW }, 'k'], ['k', { r: PW }], ['k', { r: PW }]],
  ['a number returned as text', { A: PW, N: 5 }, { A: PW, N: '5' }, { A: PW, N: '5' }],
])('takes no other text for proven beside the new secret: %s', (_, declared, read, stored) => {
  const kept = (evidence: object): unknown =>
    withUnheldSecretsReplaced({ K: read }, { K: declared }, new Map(), {
      ...evidence,
    })['K'];
  expect(kept({})).toEqual(stored);
  const same = stored === read || JSON.stringify(stored) === JSON.stringify(read);
  const earlier = { properties: { K: declared }, observedProperties: { K: declared } };
  expect(kept({ earlier })).toEqual(same ? read : declared);
  // What this run sent holds nothing of before it.
  expect(kept({ earlier: { ...earlier, properties: { K: 'other' } } })).toEqual(read);
  expect(kept({ isCreated: true })).toEqual(read);
});

it('compares items without a prototype, and stores a mask where it cannot judge', () => {
  const bare = (value: object): object => Object.assign(Object.create(null) as object, value);
  const properties = { K: [bare({ run: `app ${PW}@h` }), 'plain'] };
  const read = { K: ['plain', bare({ run: `app ${PW}@h` })] };
  const judged = (held: Bag): unknown =>
    withUnheldSecretsReplaced(held, properties, new Map(), {})['K'];
  expect(judged(read)).toBe(read.K);
  const unreadable = new Proxy([], {
    get: () => {
      throw new Error('unreadable');
    },
  });
  expect(judged({ K: unreadable })).toBe('***');
});

it('keeps no earlier value of an unsettled property, or of one the template changed', () => {
  const declared = { A: PW, B: 'x' };
  const read = { A: 'old', B: 'x' };
  const was = { A: PW, B: 'stale' };
  const stored = (evidence: object): unknown =>
    withUnheldSecretsReplaced({ K: read }, { K: declared }, new Map(), {
      earlier: { properties: { K: declared }, observedProperties: { K: was }, ...evidence },
    })['K'];
  expect(stored({})).toEqual(was);
  expect(stored({ unsettledProperties: ['K'] })).toEqual(declared);
  expect(stored({ properties: { K: { ...declared, B: 'stale' } } })).toEqual(declared);
});

it('keeps the earlier baseline where the read lost an item with the secret', () => {
  const properties = { K: ['k', `a ${PW}`] };
  const evidence = { earlier: { properties, observedProperties: properties } };
  const read = { K: ['k'] };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual(properties);
});

it('stores the read of a definition after the template changed what fills it', () => {
  const Definition = { token: 'x-${T}-y' };
  const properties = { Definition, Substitutions: { T: 'public' } };
  const earlier = {
    properties: { Definition, Substitutions: { T: PW } },
    observedProperties: { Definition: { token: `x-${PW}-y` } },
  };
  const read = { Definition: { token: 'x-public-y' } };
  const evidence = { earlier };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toBe(read);
});

describe('a stored baseline that mixes an earlier value with the reference', () => {
  const old = `app ${FIRST.pw}@h`;
  const now = `app ${PW}@h`;
  const MIXED: Readonly<Record<string, readonly [unknown, unknown, unknown, unknown?]>> = {
    'the old command first': [[now], [old, now], [now]],
    'the old command last': [[now, 'ls'], [now, 'ls', old], [now, 'ls']],
    'an object item': [[{ run: now }], [{ run: old }, { run: now }], [{ run: now }]],
    'one text': [`a ${PW}`, `a ${PW} ${FIRST.pw}`, `a ${PW}`],
    'a member with the old value only': [{ A: now, B: 'x' }, { A: old, B: 'x' }, { A: now, B: 'x' }],
  };
  for (const reportsLeftOut of [true, false]) {
    it.each(Object.keys(MIXED))(
      `${reportsLeftOut ? 'left out' : 'not reported'}, the old value removed by hand: %s`,
      async (name) => {
        const [declared, stored, live, kept] = MIXED[name]!;
        const target: Target = ['AWS::SSM::Document', 'Content'];
        const world = new UnsentSecretWorld(target[0]);
        world.reportsLeftOut = reportsLeftOut;
        await world.deploy(templateOf(...target, declared, '1'));
        world.state.resources['R']!.observedProperties!['Content'] = structuredClone(stored);
        world.live['Content'] = JSON.parse(JSON.stringify(live).replaceAll(PW, FIRST.pw));
        world.saved.length = 0;
        expect(await world.deploy(templateOf(...target, declared, '2'))).toBeUndefined();
        expect(JSON.stringify(world.saved.at(-1))).not.toContain(FIRST.pw);
        const after = world.state.resources['R']!.observedProperties!['Content'];
        expect(after).toEqual(reportsLeftOut ? (kept ?? live) : live);
      }
    );
  }

  it('masks it also while AWS still holds it in a list with the secret', () => {
    const properties = { K: [now] };
    const earlier = { properties, observedProperties: { K: [old, now] } };
    const evidence = { earlier };
    const read = { K: [old, now] };
    expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual({
      K: '***',
    });
  });

  it('keeps the texts of AWS beside the secret that did not change', () => {
    const properties = { K: { A: now } };
    const K = { A: now, Added: 'by AWS', Items: ['a', 'b'] };
    const evidence = { earlier: { properties, observedProperties: { K } } };
    const read = { K: { ...K, A: old } };
    expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual({ K });
    // One AWS changed by itself looks like an edit that holds an earlier secret.
    const changed = { K: { ...K, Added: 'by AWS again' } };
    expect(withUnheldSecretsReplaced(changed, properties, new Map(), evidence)).toEqual({ K });
  });
});

it('keeps the reference of a rendered definition, whose place the template does not say', () => {
  const properties = { DefinitionString: `{"token":"x-${PW}-y"}` };
  const Definition = { token: `x-${PW}-y` };
  const evidence = { earlier: { properties, observedProperties: { Definition } } };
  const read = { Definition: { token: `x-${FIRST.pw}-y` } };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual({ Definition });
});

it('never brings back a text the read has masked', () => {
  const properties = { K: { A: PW } };
  const K = { A: PW, Echo: NO_ECHO };
  const evidence = {
    earlier: { properties, observedProperties: { K } },
  };
  const read = { K: { A: FIRST.pw, Echo: '***' } };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual({
    K: { A: PW, Echo: '***' },
  });
});

it('does not name a mask the template has there too', () => {
  const properties = { K: { A: PW, B: '***' } };
  const record = {
    observedProperties: { K: { A: FIRST.pw, B: OUTSIDE_NO_ECHO } } as Bag,
    observedMaskedLeaves: undefined,
  };
  replaceUnheldBaselineSecrets(record, properties, new Map(), {});
  expect(record).toEqual({ observedProperties: properties });
});

it('reads masked leaves an older or edited state spells wrong', () => {
  for (const observedMaskedLeaves of [[null], 'x', [['K', 'C'], null], [[{}]]]) {
    const record = {
      observedProperties: { K: { A: 'old', C: 'n' } } as Bag,
      observedMaskedLeaves: observedMaskedLeaves as unknown,
    };
    replaceUnheldBaselineSecrets(record, { K: { A: PW } }, new Map(), {
      earlier: { properties: {} },
    });
    expect(record).toEqual({
      observedProperties: { K: { A: PW, C: '***' } },
    });
  }
});

it('checks a long list in linear time', () => {
  const items = Array.from({ length: 20_000 }, (_, i) => ({ Name: `n${i}`, Value: `v${i}` }));
  const properties = { K: [{ Name: 's', Value: PW }, ...items] };
  const read = { K: [...items, { Name: 's', Value: 'old' }] };
  const start = performance.now();
  withUnheldSecretsReplaced(read, properties, new Map(), {
    earlier: { properties, observedProperties: { K: [...properties.K].reverse() } },
  });
  // Comparing each item with each other one takes minutes.
  expect(performance.now() - start).toBeLessThan(10_000);
});

it('does not list a mask it places, and keeps the entries the masks of the read or of the state had', () => {
  const declared = { A: PW, B: 'x' };
  const properties = { K: declared, L: { A: PW }, M: { A: PW } };
  const record = {
    observedProperties: {
      K: { A: 'old', B: 'x', C: 'n' },
      L: { A: 'old', New: 'n' },
      M: { A: PW, Echo: '***' },
    } as Bag,
    observedMaskedLeaves: [['M', 'Echo'], ['K', 'Gone']] as (string | number)[][] | undefined,
  };
  replaceUnheldBaselineSecrets(record, properties, new Map(), {
    earlier: {
      properties: { K: declared, M: { A: PW } },
      observedProperties: { K: { ...declared, C: '***' } },
      observedMaskedLeaves: [['K', 'C']],
    },
  });
  expect(record).toEqual({
    observedProperties: {
      K: { ...declared, C: '***' },
      L: { A: PW, New: '***' },
      M: { A: PW, Echo: '***' },
    },
    observedMaskedLeaves: [['M', 'Echo'], ['K', 'C']],
  });
});

it('lists a mask it places in a property the template does not set, but not in a definition', () => {
  const listed = (key: string, properties: Bag): unknown => {
    const record = {
      observedProperties: { [key]: { A: '***', B: 'new', C: ['new'] } } as Bag,
      observedMaskedLeaves: [[key, 'A']] as (string | number)[][] | undefined,
    };
    replaceUnheldBaselineSecrets(record, properties, new Map(), {
      earlier: {
        properties,
        observedProperties: { [key]: { A: '***' } },
        unsettledProperties: [key],
      },
    });
    expect(record.observedProperties[key]).toEqual({ A: '***', B: '***', C: ['***'] });
    return record.observedMaskedLeaves;
  };
  expect(listed('Echo', { V: PW })).toEqual([['Echo', 'A'], ['Echo', 'B'], ['Echo', 'C', 0]]);
  expect(listed('Definition', { DefinitionString: PW })).toEqual([['Definition', 'A']]);
});

describe('an earlier baseline, by the shape an older cdkd or AWS left it in', () => {
  const env = (...items: [string, unknown, object?][]): unknown[] =>
    items.map(([Name, Value, more]) => ({ Name, Value, ...more }));
  const declared = env(['A', PW], ['B', 'pub']);
  const pair = [`a ${PW}`, 'ls'];
  const KEPT: Readonly<Record<string, readonly [unknown, unknown]>> = {
    'items in another order': [pair, ['ls', `a ${PW}`]],
    'objects in another order': [declared, env(['B', 'pub'], ['A', PW])],
    'a default AWS adds in an item': [declared, env(['A', PW, { Cpu: 0 }], ['B', 'pub'])],
    'an accepted member of an item': [declared, env(['A', PW], ['B', 'accepted'])],
    'a list of one as its item': [{ T: [PW], D: ['x'] }, { T: PW, D: 'x' }],
    'an item as a list of one': [{ T: `a ${PW}` }, { T: [`a ${PW}`] }],
    'a list of one in an item': [[{ C: { Id: [PW] }, E: 'Allow' }], [{ C: { Id: PW }, E: 'Allow' }]],
    'a mask of a read in a list': [pair, [`a ${PW}`, '***']],
    'white space AWS drops': [{ T: `a  ${PW}\n` }, { T: `a ${PW}` }],
    'a member away from the secret': [{ T: PW, D: 'x' }, { T: PW, D: 'accepted', E: ['n'] }],
    'a document of a masked text': ['***', { d: 'as-is', added: 'n', token: '***' }],
    'a list without a secret': [{ T: PW, L: ['x'] }, { T: PW, L: ['y', 'z'] }],
  };
  const REPLACED: Readonly<Record<string, readonly [unknown, unknown, unknown]>> = {
    'objects in another order, the old value': [declared, env(['B', 'pub'], ['A', 'old']), '***'],
    'objects in place, the old value': [declared, env(['A', 'old'], ['B', 'pub']), '***'],
    'a text item with another value': [pair, [`a ${PW}`, 'old'], '***'],
    'an item more': [pair, [...pair, 'made'], '***'],
    'an object item more': [declared, env(['A', PW], ['B', 'pub'], ['C', 'old']), '***'],
    'a list of one as its item, the old value': [[{ Id: [PW] }], [{ Id: 'old' }], '***'],
    'an item less': [declared, env(['A', PW, { Cpu: 0 }]), '***'],
    'an item less, the old value': [pair, ['a old'], '***'],
    'a list in an item': [[{ run: pair }], [{ run: ['a old', 'ls'] }], '***'],
    'a list in a member': [{ L: pair, D: 'x' }, { L: ['a old', 'ls'], D: 'y' }, { L: '***', D: 'y' }],
    'the old value in a member': [{ T: `a ${PW}`, D: 'x' }, { T: 'a old', D: 'y' }, { T: `a ${PW}`, D: 'y' }],
    'another text beside the reference': [{ T: `a ${PW}` }, { T: `a ${PW} old` }, { T: '***' }],
    'a text of a masked one': [{ T: '***' }, { T: 'old' }, { T: '***' }],
    'an object for a text': [{ T: PW }, { T: { x: 'old' } }, { T: PW }],
    'a member of a YAML text without quotes, the old value': [`T: ${PW}\nD: x`, { T: 'old', D: 'y' }, { T: PW, D: 'y' }],
    'a document as text, the old value': [`{"T":"${PW}","D":1}`, '{"T":"old","D":1}', `{"T":"${PW}","D":1}`],
  };
  const cases = [
    ...Object.entries(KEPT).map(([name, [own, was]]) => [name, own, was, was] as const),
    ...Object.entries(REPLACED).map(([name, row]) => [name, ...row] as const),
  ];
  it.each(cases)('%s', (_, own, was, stored) => {
    // Nothing of this read is known, so the earlier value decides.
    const K = Array.isArray(own) ? ['unknown'] : typeof own === 'object' ? { T: 'unknown' } : 'unknown';
    const evidence = { earlier: { properties: { K: own }, observedProperties: { K: was } } };
    const read = { K };
    expect(withUnheldSecretsReplaced(read, { K: own }, new Map(), evidence)).toEqual({ K: stored });
  });
});

it('takes a property for left out only where both templates declare it', () => {
  const leftOut = ['A', 'B', 'C'];
  expect([...withLeftOutKeys(new Set(), leftOut, { A: 1, B: 1 }, { A: 1, C: 1 })]).toEqual(['A']);
});

it('keeps what AWS adds beside the secret of a resource a deploy replaced', async () => {
  const world = new UnsentSecretWorld('AWS::SSM::Document');
  world.render = (live) => ({ ...live, Content: { ...(live['Content'] as Bag), Added: live['Name'], Hash: 'h' } });
  const template = (name: string): unknown => ({
    Resources: {
      R: { Type: world.type, Properties: { Name: name, Content: { A: `a ${PW}` } } },
    },
  });
  await world.deploy(template('one'));
  expect(await world.deploy(template('two'))).toBeUndefined();
  expect(world.sent).toEqual([]);
  expect(world.state.resources['R']!.observedProperties!['Content']).toEqual({
    A: `a ${PW}`,
    Added: 'two',
    Hash: 'h',
  });
});

it('takes no text for known in the place of the secret that the earlier baseline has elsewhere', () => {
  const item = (Name: string, Value: string): Bag => ({ Name, Value });
  const properties = { K: [item('A', PW), item('B', 'pub')] };
  const K = [item('A', PW), item('B', 'accepted')];
  const evidence = { earlier: { properties, observedProperties: { K } } };
  const read = { K: [item('A', 'accepted'), item('B', PW)] };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), evidence)).toEqual({ K });
});

it('takes other white space in a read for an edit', () => {
  const properties = { T: `a ${PW}` };
  const read = { T: `a   ${PW}` };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), {})).toEqual(properties);
});

it('masks a list whose items it cannot tell apart, instead of claiming an order', () => {
  const read = { L: [`b ${FIRST.pw}`, `a ${FIRST.pw}`] };
  const properties = { L: [`a ${PW}`, `b ${PW}`] };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), {})).toEqual({
    L: ['***', '***'],
  });
});

it('takes a plain ssm reference for a secret on a read, and keeps the value state holds there', () => {
  const properties = { V: 'x-{{resolve:ssm:/p}}' };
  const replaced = (read: string, was?: string, secrets = new Map<string, string>()): unknown =>
    withUnheldSecretsReplaced({ V: read }, properties, secrets, {
      ...(was !== undefined && { earlier: { properties, observedProperties: { V: was } } }),
    })['V'];
  expect(replaced('x-outside')).toBe(properties.V);
  expect(replaced('x-outside', properties.V)).toBe(properties.V);
  expect(replaced('x-outside', 'x-accepted')).toBe('x-accepted');
  expect(replaced('x-accepted', 'x-accepted')).toBe('x-accepted');
  // Once a run finds a SecureString there, the stored value is an earlier one of it.
  const secrets = new Map([['now-secret', '{{resolve:ssm:/p}}']]);
  recordResolvedPair(secrets, '{{resolve:ssm:/p}}', 'now-secret');
  expect(replaced('x-old', 'x-old', secrets)).toBe(properties.V);
  expect(replaced('x-old', '***', secrets)).toBe('***');
  // Also where another resource of the run resolved it.
  recordedSecretExpressions.add('{{resolve:ssm:/p}}');
  expect(replaced('x-old', 'x-old')).toBe(properties.V);
  recordedSecretExpressions.delete('{{resolve:ssm:/p}}');
});

it('keeps what a service shows in place of the secret', () => {
  const read = { Url: 'db://u:******@h', Whole: ['****', 'x'], Two: { A: 'a ***', B: 'old' } };
  const properties = {
    Url: `db://u:${PW}@h`,
    Whole: [PW, 'x'],
    Two: { A: `a ${PW}`, B: `b ${PW}` },
  };
  expect(withUnheldSecretsReplaced(read, properties, new Map(), {})).toEqual({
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
    'YAML, without quotes': `steps:\n- run: ${PW}\nd: as-is\n`,
    'YAML, a secret as a key': `steps:\n- ${PW}: run\nd: as-is\n`,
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

  it('leaves the baseline in state alone when a deploy changes only another resource', async () => {
    const world = new UnsentSecretWorld(target[0]);
    const template = templateOf(...target, [`a ${PW}`, 'ls'], '1') as { Resources: Record<string, Bag> };
    await world.deploy(template);
    // As AWS returned it: another order, and an item more.
    const stored = ['ls', `a ${PW}`, 'made'];
    world.state.resources['R']!.observedProperties!['Content'] = stored;
    template.Resources['Later']!['Properties'] = { DisplayName: '2' };
    await world.deploy(template);
    expect(world.sent).toEqual([]);
    expect(world.state.resources['R']!.observedProperties!['Content']).toEqual(stored);
  });

  it('masks the list an older cdkd stored the previous secret in', async () => {
    const world = new UnsentSecretWorld(target[0]);
    const value = FORMS['embedded in a document with a list'];
    await world.deploy(templateOf(...target, value, '1'));
    Object.assign(secret, SECOND);
    const record = world.state.resources['R']!;
    record.observedProperties!['Content'] = structuredClone(world.live['Content']);
    world.saved.length = 0;
    await world.deploy(templateOf(...target, value, '2'));
    expect(world.state.resources['R']!.observedProperties!['Content']).toEqual({ ...(value as Bag), steps: '***' });
    expect(leaksIn({ ...world, saved: world.saved.slice(-1) } as never)).toEqual([]);
  });
});

describe('which list the last pass pairs by key', () => {
  const declared = [{ Key: 'team', Value: 'core' }, { Key: 'token', Value: `a ${PW}` }];
  const read = [{ Key: 'token', Value: `a ${FIRST.pw}` }, { Key: 'team', Value: 'core' }];
  const settled = (name: string, from: unknown, held: unknown): unknown =>
    withUnheldSecretsReplaced({ [name]: held }, { [name]: from }, new Map(), {
      earlier: { properties: { [name]: 'other' } },
    })[name];

  it('a list of tags', () => {
    expect(settled('Tags', declared, read)).toEqual([declared[1], declared[0]]);
  });

  it('no other list of keys and values', () => {
    expect(settled('Attributes', declared, read)).toEqual(['***', declared[0]]);
  });

  it('no list of keys without a `Value`', () => {
    const from = [{ Key: 'team', Values: ['core'] }, { Key: 'token', Values: [`a ${PW}`] }];
    const held = [{ Key: 'token', Values: [`a ${FIRST.pw}`] }, { Key: 'team', Values: ['core'] }];
    const out = settled('ResourceTags', from, held);
    expect(JSON.stringify(out)).not.toMatch(/"Value"|first-password/);
    expect((out as unknown[])[1]).toEqual(from[0]);
    // Nor in a stored list with an item the template does not have.
    const stored = [from[1], { Key: 'more', Values: [FIRST.pw] }];
    const kept = withUnheldSecretsReplaced(
      { ResourceTags: [...stored, { Key: 'new', Values: ['n'] }] },
      { ResourceTags: [from[1]] },
      new Map(),
      { earlier: { properties: { ResourceTags: [from[1]] }, observedProperties: { ResourceTags: stored } } }
    );
    expect(JSON.stringify(kept)).not.toMatch(/"Value"|first-password/);
  });

  it('no list where a key holds a secret or stands twice', () => {
    const keyed = [{ Key: 'team', Value: 'core' }, { Key: `a ${PW}`, Value: 'x' }];
    const old = [{ Key: `a ${FIRST.pw}`, Value: 'x' }, { Key: 'team', Value: 'core' }];
    expect(settled('Tags', keyed, old)).toEqual(['***', keyed[0]]);
    expect(settled('Tags', declared, [...read, read[0]])).toEqual(['***', declared[0], '***']);
  });

  it('a tag the template does not have keeps its key alone', () => {
    const more = { Key: 'more', Value: 'unknown' };
    expect(settled('Tags', declared, [...read, more])).toEqual([
      ...[declared[1], declared[0]],
      { Key: 'more', Value: '***' },
    ]);
  });

  describe('in a property this run did not send, whose earlier baseline holds an old text', () => {
    const more = (Value: string) => ({ Key: 'more', Value });
    const unsent = (name: string, from: unknown, was: unknown, held: unknown): unknown =>
      withUnheldSecretsReplaced({ [name]: held }, { [name]: from }, new Map(), {
        earlier: { properties: { [name]: from }, observedProperties: { [name]: was } },
      })[name];
    const inReplica = (Tags: unknown) => [{ Region: 'us-east-1', Tags }];

    it.each([
      ['the tags of the resource', 'Tags', (tags: unknown) => tags],
      ['the tags of a replica', 'Replicas', inReplica],
    ] as const)('%s: that text alone becomes a mask', (_name, name, hold) => {
      const was = hold([...declared, more(FIRST.pw)]);
      for (const text of ['clean', FIRST.pw]) {
        expect(unsent(name, hold(declared), was, hold([...declared, more(text)]))).toEqual(
          hold([...declared, more('***')])
        );
      }
    });

    it('a mask of the read stays, wherever the tag stood before', () => {
      const team = { Key: 'team', Value: FIRST.pw };
      const held = [declared[1], { Key: 'team', Value: '***' }];
      const from = [...declared, { Key: 'color', Value: 'red' }];
      expect(unsent('Tags', from, [team, declared[1], from[2]], [...held, more('new')])).toEqual([
        ...held,
        more('***'),
      ]);
    });
  });
});

describe('a secret the template no longer has in that place, in a read right after the write', () => {
  const old = FIRST.pw;
  const after = (from: unknown, to: unknown, held: unknown, secrets = new Map<string, string>()): unknown =>
    withUnheldSecretsReplaced({ K: held }, { K: to }, secrets, { earlier: { properties: { K: from } } })['K'];

  it('what AWS adds or spells its own way beside it stays', () => {
    const held = { A: 'fixed', B: 'X', Id: 'i-1', L: [{ N: 'n', Id: 'i-2' }] };
    const [from, to] = [PW, 'fixed'].map((A) => ({ A, B: 'x', L: [{ N: 'n' }] }));
    expect(after(from, to, held)).toBe(held);
    expect(after(from, to, { ...held, A: old })).toEqual(held);
  });

  it('a list of objects: by member, whatever the order', () => {
    const from = [{ A: PW, B: 'x' }, { A: 'a', B: 'y' }];
    const to = [{ A: 'fixed', B: 'x' }, from[1]];
    const settled = [{ A: 'a', B: 'Y', Id: 'i-1' }, { A: 'fixed', B: 'x', Id: 'i-2' }];
    expect(after(from, to, settled)).toBe(settled);
    expect(after(from, to, [settled[0], { ...settled[1], A: old }])).toEqual([
      settled[0],
      { ...settled[1], A: '***' },
    ]);
  });

  it('one of two secrets in a text', () => {
    const [from, to] = [`a:${PW} b:${PIN}`, `a:fixed b:${PIN}`];
    expect(after(from, to, `a:${old} b:${PIN}`)).toBe(to);
    expect(after(from, to, to)).toBe(to);
  });

  it('another secret in its place, which AWS spells its own way', () => {
    const held = { A: `x: ${PIN};` };
    expect(after({ A: PW }, { A: PIN }, held)).toBe(held);
  });

  it('a public reference in its place: the value AWS returns', () => {
    const secrets = new Map<string, string>();
    recordProvenPublicExpression(secrets, '{{resolve:ssm:/p}}', 'public');
    for (const text of [old, 'public']) {
      expect(after({ A: PW }, { A: '{{resolve:ssm:/p}}' }, { A: text }, secrets)).toEqual({ A: 'public' });
    }
  });

  it('a document as text', () => {
    const [from, to] = [PW, 'fixed'].map((A) => JSON.stringify({ A, B: 'x' }));
    const now = '{ "B": "x", "A": "fixed", "Id": 1 }';
    expect(after(from, to, now)).toBe(now);
    expect(after(from, to, now.replace('fixed', old))).toBe(to);
  });

  it.each(['DefinitionString', 'Definition'])('a substitution of `%s`', (name) => {
    const document = (text: string) => ({ Comment: text, States: { S: 'x' } });
    const held = (text: string): unknown =>
      name === 'Definition' ? document(text) : JSON.stringify(document(text));
    const bag = (k: string) => ({ [name]: held('a ${k}'), DefinitionSubstitutions: { k } });
    const settled = (text: string): unknown =>
      withUnheldSecretsReplaced({ [name]: held(`a ${text}`) }, bag('fixed'), new Map(), {
        earlier: { properties: bag(PW), observedProperties: { [name]: held(`a ${PW}`) } },
      })[name];
    expect(settled(old)).toEqual(held('a fixed'));
    expect(settled('fixed')).toEqual(held('a fixed'));
  });

  it('a secret that was the whole document', () => {
    expect(after(PW, { A: 'fixed' }, { A: 'fixed', B: old })).toEqual({ A: 'fixed', B: '***' });
  });

  it('a map that held it, read back as text or as another item', () => {
    expect(after({ A: { C: PW } }, { A: 'fixed' }, { A: `C=${old}` })).toEqual({ A: 'fixed' });
    expect(after({ A: { C: PW } }, { B: 'x' }, { A: `C=${old}`, B: 'x' })).toEqual({ A: '***', B: 'x' });
  });

  it('a long list in linear time', () => {
    const list = (value: string) => Array.from({ length: 20_000 }, (_, i) => ({ A: value, B: `b${i}` }));
    const started = performance.now();
    expect(JSON.stringify(after(list(PW), list('fixed'), list(old)))).not.toContain(old);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
