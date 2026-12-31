import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { FakeFraudDetector, fraudArn } from './fraud-detector-fake.js';

const state = vi.hoisted(() => ({ fake: undefined as unknown, warnings: [] as string[] }));

vi.mock('@aws-sdk/client-frauddetector', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  FraudDetectorClient: class {
    config = { region: () => Promise.resolve('us-east-1') };
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      return (state.fake as FakeFraudDetector).send(command.constructor.name, command.input);
    }
  },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ credentialConfig: {} }),
}));
vi.mock('../../../src/deployment/resource-deadline.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  deadlineSleep: () => Promise.resolve(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: () => {},
    info: () => {},
    warn: (message: string) => state.warnings.push(message),
    error: () => {},
    child: (): unknown => child,
  };
  return { getLogger: () => child };
});

import { FraudDetectorDetectorProvider } from '../../../src/provisioning/providers/frauddetector-detector-provider.js';
import { createdBeforeFailure, isAuxiliaryFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { isDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { RecordedIdentityMismatchError } from '../../../src/provisioning/recorded-identity.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import {
  isMarkedNonRetryable,
  isNameCollisionError,
  isNameCollisionErrorFrom,
} from '../../../src/deployment/retryable-errors.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, any>;

const TYPE = 'AWS::FraudDetector::Detector';
const ID = fraudArn('detector/d');
const OWNED = 'cdkd:FraudDetectorOwned';

const inline = (Name: string, more: Bag = {}): Bag => ({ Name, Inline: true, ...more });
const variable = (name: string, more: Bag = {}): Bag =>
  inline(name, { DataSource: 'EVENT', DataType: 'STRING', DefaultValue: 'x', ...more });
const rule = (id: string, expression: string, outcomes: Bag[], more: Bag = {}): Bag => ({
  RuleId: id,
  DetectorId: 'd',
  Expression: expression,
  Language: 'DETECTORPL',
  Outcomes: outcomes,
  ...more,
});

const template = (more: Bag = {}): Bag => ({
  DetectorId: 'd',
  Description: 'first',
  DetectorVersionStatus: 'ACTIVE',
  EventType: inline('ev', {
    EventVariables: [variable('v')],
    EntityTypes: [inline('en')],
    Labels: [inline('la'), inline('lb')],
  }),
  Rules: [rule('r', '$v == "a"', [inline('o')])],
  ...more,
});

const importInput = (more: Bag = {}) => ({
  logicalId: 'L',
  resourceType: TYPE,
  stackName: 'S',
  region: 'us-east-1',
  properties: template(),
  ...more,
});

let fake: FakeFraudDetector;
let provider: FraudDetectorDetectorProvider;

beforeEach(() => {
  fake = new FakeFraudDetector();
  state.fake = fake;
  state.warnings = [];
  provider = new FraudDetectorDetectorProvider();
});

const create = (bag: Bag) => provider.create('L', TYPE, bag);
const update = (next: Bag, prev: Bag, attributes?: Bag, context: UpdateContext = {}) =>
  provider.update('L', ID, TYPE, next, prev, { recordedAttributes: attributes, ...context });
const destroy = (bag: Bag, attributes?: Bag) =>
  provider.delete('L', ID, TYPE, bag, {
    expectedRegion: 'us-east-1',
    recordedAttributes: attributes,
  });
const entities = (): string[] => [...fake.entities.keys()].sort();
const statuses = (): Bag =>
  Object.fromEntries([...fake.versions.values()].map((v) => [v['detectorVersionId'], v['status']]));
const ownedOf = (attributes: Bag | undefined): Bag => JSON.parse(attributes?.[OWNED] as string);

const ALL = ['entity-type/en', 'event-type/ev', 'label/la', 'label/lb', 'outcome/o', 'variable/v'];

/** What Cloud Control leaves: the same resources, and a record without one attribute. */
const legacy = async (bag: Bag): Promise<void> => {
  await create(bag);
  fake.calls.length = 0;
  provider = new FraudDetectorDetectorProvider();
};

describe('AWS::FraudDetector::Detector create (#9003)', () => {
  it('creates in the order Fraud Detector needs and records what it made', async () => {
    const { physicalId, attributes } = await create(template({ Tags: [{ Key: 'k', Value: '1' }] }));
    expect(physicalId).toBe(ID);
    expect(fake.writes()).toEqual([
      'CreateVariableCommand',
      'PutEntityTypeCommand',
      'PutLabelCommand',
      'PutLabelCommand',
      'PutOutcomeCommand',
      'PutEventTypeCommand',
      'PutDetectorCommand',
      'CreateRuleCommand',
      'CreateDetectorVersionCommand',
      'UpdateDetectorVersionStatusCommand',
    ]);
    expect(attributes).toMatchObject({
      Arn: ID,
      DetectorVersionId: '1',
      CreatedTime: fake.detectors.get('d')!['createdTime'],
      'EventType.Arn': fraudArn('event-type/ev'),
    });
    expect(Object.keys(ownedOf(attributes).entities)).toEqual(ALL);
    expect(fake.tagsOf('detector/d')).toEqual({ k: '1' });
    expect(statuses()).toEqual({ 1: 'ACTIVE' });
  });

  it('leaves the version a DRAFT when the template names no status', async () => {
    await create(template({ DetectorVersionStatus: undefined }));
    expect(statuses()).toEqual({ 1: 'DRAFT' });
  });

  it('writes nothing for an entity or an event type it only references', async () => {
    fake.send('PutLabelCommand', { name: 'la' });
    fake.send('PutEventTypeCommand', { name: 'ev', eventVariables: ['v'], labels: ['la'] });
    fake.send('PutOutcomeCommand', { name: 'o' });
    fake.calls.length = 0;
    const { attributes } = await create(
      template({
        EventType: { Arn: fraudArn('event-type/ev'), Inline: false },
        Rules: [rule('r', '$v == "a"', [{ Arn: fraudArn('outcome/o') }])],
      })
    );
    expect(fake.writes()[0]).toBe('PutDetectorCommand');
    expect(ownedOf(attributes).entities).toEqual({});
  });

  it('reads Inline in every spelling CloudFormation takes', async () => {
    const bag = template();
    bag['EventType'] = JSON.parse(JSON.stringify(bag['EventType']).replaceAll('"Inline":true', '"Inline":"True"'));
    const { attributes } = await create(bag);
    expect(Object.keys(ownedOf(attributes).entities)).toEqual(ALL);
  });

  it('refuses a detector that exists, as its own name collision', async () => {
    await create(template());
    const error = await create(template()).catch((e: unknown) => e);
    expect(isNameCollisionErrorFrom(error, 'L')).toBe(true);
    expect(fake.sent('PutDetectorCommand')).toHaveLength(1);
  });

  it.each([
    ['variable/v', 'CreateVariableCommand'],
    ['label/la', 'PutLabelCommand'],
    ['entity-type/en', 'PutEntityTypeCommand'],
  ])('refuses an inline %s that exists, before any write, not as a collision', async (key, put) => {
    fake.send(put, { name: key.split('/')[1] });
    fake.calls.length = 0;
    const error = await create(template()).catch((e: unknown) => e);
    expect(String(error)).toContain(key);
    expect(fake.writes()).toEqual([]);
    expect(isNameCollisionError(String(error))).toBe(false);
    expect(isNameCollisionErrorFrom(error, 'L')).toBe(false);
  });

  it('reads no later "already exists" as the collision of the detector', async () => {
    fake.before = (name) => {
      if (name !== 'CreateRuleCommand') return;
      throw Object.assign(new Error('rule already exists'), {
        name: 'ValidationException',
        $fault: 'client',
        $metadata: { httpStatusCode: 400 },
      });
    };
    const error = await create(template()).catch((e: unknown) => e);
    expect(isAuxiliaryFailure(error)).toBe(true);
    expect(isNameCollisionErrorFrom(error, 'L')).toBe(false);
  });

  it('takes an outcome that exists but does not own it', async () => {
    fake.send('PutOutcomeCommand', { name: 'o' });
    const { attributes } = await create(template());
    expect(ownedOf(attributes).entities).not.toHaveProperty('outcome/o');
    await destroy(template(), attributes);
    expect(entities()).toEqual(['outcome/o']);
  });

  it.each(['PutEventTypeCommand', 'CreateRuleCommand', 'UpdateDetectorVersionStatusCommand'])(
    'deletes what it made when %s fails, and nothing else',
    async (step) => {
      fake.send('PutOutcomeCommand', { name: 'theirs' });
      fake.before = (name) => {
        if (name === step) throw Object.assign(new Error('no'), { name: 'ValidationException' });
      };
      await expect(create(template())).rejects.toThrow(/Failed to create Fraud Detector detector L/);
      expect(entities()).toEqual(['outcome/theirs']);
      expect(fake.detectors.size + fake.rules.size + fake.versions.size).toBe(0);
    }
  );

  it.each([
    [{ DetectorId: '' }, /DetectorId/],
    [{ Rules: [] }, /Rules must be a non-empty list/],
    [{ Rules: [{ Arn: fraudArn('rule/d/r/1') }] }, /RuleId and Expression/],
    [{ Rules: [rule('r', 'x', [inline('o')], { DetectorId: 'other' })] }, /its own detector/],
    [{ Rules: [rule('r', 'x', [inline('o')]), rule('r', 'y', [inline('o')])] }, /repeat a RuleId/],
    [{ DetectorVersionStatus: 'INACTIVE' }, /ACTIVE or DRAFT/],
    [{ AssociatedModels: [{ Arn: 'x' }] }, /AssociatedModels/],
    [{ EventType: { Inline: true } }, /EventType must declare a Name/],
  ])('refuses %j before any call', async (more, says) => {
    expect(() => provider.refuseCreate('L', TYPE, template(more))).toThrow(says);
    await expect(create(template(more))).rejects.toThrow(says);
    expect(fake.calls).toEqual([]);
  });

  it('sends associated models by the kind their ARN names', async () => {
    await create(
      template({
        AssociatedModels: [
          { Arn: fraudArn('external-model/endpoint') },
          { Arn: fraudArn('model-version/ONLINE_FRAUD_INSIGHTS/m/1.0') },
        ],
      })
    );
    expect(fake.sent('CreateDetectorVersionCommand')[0]).toMatchObject({
      externalModelEndpoints: ['endpoint'],
      modelVersions: [
        { modelType: 'ONLINE_FRAUD_INSIGHTS', modelId: 'm', modelVersionNumber: '1.0' },
      ],
    });
  });
});

describe('AWS::FraudDetector::Detector update (#9003)', () => {
  it('makes a new version for a changed rule and deletes the one it replaced', async () => {
    const { attributes } = await create(template());
    const next = template({ Rules: [rule('r', '$v == "b"', [inline('o')])] });
    const result = await update(next, template(), attributes);
    expect(result.attributes?.['DetectorVersionId']).toBe('2');
    expect(statuses()).toEqual({ 2: 'ACTIVE' });
    expect([...fake.rules.values()].map((r) => r['expression'])).toEqual(['$v == "b"']);
    expect(ownedOf(result.attributes).versions).toEqual({ 2: '1' });
  });

  it('reports the variable settings it leaves alone (#9794)', async () => {
    const { attributes } = await create(template());
    const next = template({ Description: 'second' });
    const { Description: _d, VariableType: _t, ...bare } = variable('v');
    next['EventType'].EventVariables = [bare];
    const result = await update(next, template(), attributes);
    expect(result.keptMembers).toEqual(
      expect.arrayContaining([
        { path: ['EventType', 'EventVariables', 0, 'Description'] },
        { path: ['EventType', 'EventVariables', 0, 'VariableType'] },
      ])
    );
  });

  it('makes a new version when only the order of the rules changes, and reads the order back', async () => {
    const [a, b] = ['a', 'b'].map((id) => rule(id, `$v == "${id}"`, [inline('o')]));
    const { attributes } = await create(template({ Rules: [a, b] }));
    const next = template({ Rules: [b, a] });
    const { attributes: after } = await update(next, template({ Rules: [a, b] }), attributes);
    expect(after?.['DetectorVersionId']).toBe('2');
    const live = (await provider.readCurrentState(ID, 'L', TYPE, template({ Rules: [a, b] }), {
      attributes: after,
    })) as Bag;
    expect(live['Rules'].map((r: Bag) => r['RuleId'])).toEqual(['b', 'a']);
    expect(provider.getDriftUnorderedPaths?.(TYPE)).not.toContain('Rules');
  });

  it('adds a variable, a label, a rule and an outcome in an order AWS accepts', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].EventVariables.push(variable('v2'));
    next['EventType'].Labels.push(inline('lc'));
    next['Rules'].push(rule('r2', '$v2 == "b"', [inline('o2')]));
    const result = await update(next, template(), attributes);
    expect(Object.keys(ownedOf(result.attributes).entities)).toEqual(
      [...ALL, 'label/lc', 'outcome/o2', 'variable/v2'].sort()
    );
    await destroy(next, result.attributes);
    expect(entities()).toEqual([]);
  });

  it('keeps event ingestion settings of the event type it puts', async () => {
    const { attributes } = await create(template());
    fake.entities.get('event-type/ev')!['eventIngestion'] = 'DISABLED';
    const next = template();
    next['EventType'].Description = 'new';
    await update(next, template(), attributes);
    expect(fake.sent('PutEventTypeCommand').at(-1)).toMatchObject({
      description: 'new',
      eventIngestion: 'DISABLED',
    });
  });

  it('resets removed properties, and leaves the active version serving beside the draft', async () => {
    const full = template({ RuleExecutionMode: 'ALL_MATCHED', Tags: [{ Key: 'k', Value: '1' }] });
    const { attributes } = await create(full);
    const bare = template();
    delete bare['Description'];
    delete bare['DetectorVersionStatus'];
    const { attributes: after } = await update(bare, full, attributes);
    expect(statuses()).toEqual({ 1: 'ACTIVE', 2: 'DRAFT' });
    expect(fake.versions.get('detector-version/d/2')).toMatchObject({
      ruleExecutionMode: 'FIRST_MATCHED',
    });
    expect(fake.detectors.get('d')).not.toHaveProperty('description');
    expect(fake.tagsOf('detector/d')).toEqual({});
    expect(ownedOf(after).versions).toEqual({ 1: null, 2: null });

    const active = { ...bare, DetectorVersionStatus: 'ACTIVE' };
    const { attributes: last } = await update(active, bare, after);
    expect(statuses()).toEqual({ 1: 'INACTIVE', 2: 'ACTIVE' });
    expect(last?.['DetectorVersionId']).toBe('2');
  });

  it('writes no version for a change of tags alone', async () => {
    const { attributes } = await create(template({ Tags: [{ Key: 'k', Value: '1' }] }));
    fake.calls.length = 0;
    const next = template({ Tags: [{ Key: 'k', Value: '2' }] });
    await update(next, template({ Tags: [{ Key: 'k', Value: '1' }] }), attributes);
    expect(new Set(fake.writes())).toEqual(new Set(['TagResourceCommand']));
    expect(fake.tagsOf('detector-version/d/1')).toEqual({ k: '2' });
  });

  it('clears nested descriptions and warns for the one of a variable, which AWS keeps', async () => {
    const prev = template();
    prev['EventType'].EventVariables = [variable('v', { Description: 'vd' })];
    prev['EventType'].Labels[0].Description = 'ld';
    prev['Rules'][0].Description = 'rd';
    prev['Rules'][0].Outcomes[0].Description = 'od';
    const { attributes } = await create(prev);
    await update(template(), prev, attributes);
    expect(fake.entities.get('label/la')).not.toHaveProperty('description');
    expect(fake.entities.get('outcome/o')).not.toHaveProperty('description');
    expect([...fake.rules.values()][0]).not.toHaveProperty('description');
    expect(state.warnings.join()).toMatch(/cannot unset Description of a variable, so variable\/v keeps/);
  });

  it('refuses to drop an event type entry before any write', async () => {
    const { attributes } = await create(template());
    fake.calls.length = 0;
    const next = template();
    next['EventType'].Labels.pop();
    const error = await update(next, template(), attributes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(String(error)).toContain('label/lb');
    expect(fake.writes()).toEqual([]);
  });

  it('keeps the entry a rollback cannot drop, stays its owner, and destroys it', async () => {
    const { attributes } = await create(template());
    const next = template({ Description: 'second' });
    next['EventType'].Labels.push(inline('lc'));
    const forward = await update(next, template(), attributes);
    const back = await update(template(), next, forward.attributes, { replayingState: true });
    expect(state.warnings.join()).toContain('so 1 that the template does not list stay(s)');
    expect(fake.detectors.get('d')).toMatchObject({ description: 'first' });
    // The next deploy sees no entry of its own to drop.
    const again = await update(template({ Description: 'x' }), template(), back.attributes);
    await destroy(template(), again.attributes);
    expect(entities()).toEqual([]);
  });

  it('refuses to drop an entry of the template also while the event type is unsettled', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].Labels.pop();
    await expect(
      update(next, template(), attributes, {
        unsettledProperties: new Set(['EventType']),
        unsettledRecordedValues: { EventType: template()['EventType'] },
      })
    ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
  });

  it.each([
    {
      unsettledProperties: new Set(['EventType']),
      unsettledRecordedValues: { EventType: template()['EventType'] },
    },
    { desiredFromAwsReadback: true },
  ])('warns of an entry it cannot drop, and goes on, with %j', async (context) => {
    const prev = template();
    prev['EventType'].Labels.push(inline('lc'));
    const { attributes } = await create(prev);
    const { attributes: after } = await update(template(), prev, attributes, context);
    expect(state.warnings.join()).toContain('so 1 that the template does not list stay(s)');
    await destroy(template(), after);
    expect(entities()).toEqual([]);
  });

  it.each([
    ['the event type', (b: Bag) => (b['EventType'].Name = 'other')],
    ['its Inline', (b: Bag) => (b['EventType'].Inline = false)],
    ['a DataType', (b: Bag) => (b['EventType'].EventVariables[0].DataType = 'INTEGER')],
    ['the DetectorId', (b: Bag) => ((b['DetectorId'] = 'z'), (b['Rules'][0].DetectorId = 'z'))],
  ])('refuses a change of %s', async (_what, change) => {
    const { attributes } = await create(template());
    fake.calls.length = 0;
    const next = template();
    change(next);
    await expect(update(next, template(), attributes)).rejects.toBeInstanceOf(
      ResourceUpdateNotSupportedError
    );
    expect(fake.writes()).toEqual([]);
  });

  it('refuses an added inline entity it did not create', async () => {
    const { attributes } = await create(template());
    fake.send('PutLabelCommand', { name: 'lc' });
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    await expect(update(next, template(), attributes)).rejects.toThrow(/label\/lc with Inline: true/);
  });

  it('takes back the versions of a failed update and marks the entities for the next', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    next['Rules'] = [rule('r', '$v == "b"', [inline('o')])];
    fake.before = (name) => {
      if (name === 'UpdateDetectorVersionStatusCommand') throw new Error('no');
    };
    const marks = new Map<string, readonly string[]>();
    const unsettled = new Set<string>();
    await expect(
      update(next, template(), attributes, {
        markUnsettled: (name) => unsettled.add(name),
        markAttempted: (path, items) => marks.set(path, items),
      })
    ).rejects.toThrow(/Failed to update/);
    expect(statuses()).toEqual({ 1: 'ACTIVE' });
    expect([...fake.rules.keys()]).toEqual(['rule/d/r/1']);
    expect([...marks.keys()]).toEqual(['EventType.InlineCreated']);
    expect(unsettled).toEqual(new Set(['EventType', 'Rules']));

    fake.before = () => {};
    const items = new Map([...marks].map(([path, names]) => [path, new Set(names)]));
    const { attributes: after } = await update(next, template(), attributes, {
      unsettledItems: items,
      unsettledProperties: unsettled,
    });
    expect(ownedOf(after).entities).toHaveProperty('label/lc');
    await destroy(next, after);
    expect(entities()).toEqual([]);
  });

  it('deletes an outcome no rule names any more, and keeps one another detector uses', async () => {
    const prev = template({ Rules: [rule('r', '$v == "a"', [inline('o'), inline('shared')])] });
    const { attributes } = await create(prev);
    fake.rules.set('rule/other/r/1', { detectorId: 'other', outcomes: ['shared'] });
    const next = template({ Rules: [rule('r', '$v == "a"', [inline('new')])] });
    const { attributes: after } = await update(next, prev, attributes);
    expect(entities()).toContain('outcome/shared');
    expect(entities()).not.toContain('outcome/o');
    expect(ownedOf(after).entities).toHaveProperty('outcome/shared');
  });

  it('gives up an entity the template now only references', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['Rules'][0].Outcomes = [{ Arn: fraudArn('outcome/o') }];
    const { attributes: after } = await update(next, template(), attributes);
    await destroy(next, after);
    expect(entities()).toEqual(['outcome/o']);
  });

  it('refuses in another region', async () => {
    await expect(
      update(template(), template(), {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
    expect(fake.calls).toEqual([]);
  });
});

describe('a detector Cloud Control or CloudFormation created (#9003)', () => {
  it('updates and destroys it with no attribute in the record', async () => {
    await legacy(template());
    const next = template({ Description: 'second' });
    const { attributes } = await update(next, template(), {});
    expect(Object.keys(ownedOf(attributes).entities)).toEqual(ALL);
    await destroy(next, attributes);
    expect(entities()).toEqual([]);
  });

  it('destroys it without an update first', async () => {
    await legacy(template());
    await expect(destroy(template(), {})).resolves.toBeUndefined();
    expect(entities()).toEqual([]);
    expect(fake.detectors.size).toBe(0);
  });

  it('leaves an outcome and an event type that were there before the detector', async () => {
    fake.send('PutLabelCommand', { name: 'x' });
    fake.send('PutEventTypeCommand', { name: 'ev', labels: [], eventVariables: [] });
    fake.send('PutOutcomeCommand', { name: 'o' });
    await legacy(template());
    const result = await destroy(template(), {});
    expect(result).toMatchObject({ outcome: 'deleted', leftInPlace: expect.any(String) });
    expect(entities()).toEqual(
      ['entity-type/en', 'event-type/ev', 'label/la', 'label/lb', 'label/x', 'outcome/o', 'variable/v']
    );
    expect(state.warnings.join()).toContain('event-type/ev');
  });

  it('leaves an entity made again after the detector', async () => {
    await legacy(template());
    fake.entities.get('outcome/o')!['createdTime'] = '2027-01-01T00:00:00.000Z';
    await destroy(template(), {});
    expect(entities()).toEqual(['outcome/o']);
  });

  it('proves no event type when none of its entries is inline', async () => {
    fake.send('PutLabelCommand', { name: 'la' });
    const bag = template({
      EventType: inline('ev', { EventVariables: [], EntityTypes: [], Labels: [{ Name: 'la' }] }),
      Rules: [rule('r', 'true', [inline('o')])],
    });
    await legacy(bag);
    await destroy(bag, {});
    expect(entities()).toEqual(['event-type/ev', 'label/la', 'outcome/o']);
  });

  it('remembers its proof when a delete is tried again after the detector is gone', async () => {
    await legacy(template());
    let failed = false;
    fake.before = (name) => {
      if (name === 'DeleteEventTypeCommand' && !failed) {
        failed = true;
        throw new Error('throttled');
      }
    };
    await expect(destroy(template(), {})).rejects.toThrow(/Failed to delete/);
    await destroy(template(), {});
    expect(entities()).toEqual([]);
  });
});

describe('AWS::FraudDetector::Detector delete (#9003)', () => {
  it('deactivates the ACTIVE version, then deletes versions, rules, the detector and what it created', async () => {
    const { attributes } = await create(template());
    fake.calls.length = 0;
    await destroy(template(), attributes);
    expect(fake.writes()).toEqual([
      'UpdateDetectorVersionStatusCommand',
      'DeleteDetectorVersionCommand',
      'DeleteRuleCommand',
      'DeleteDetectorCommand',
      'DeleteEventTypeCommand',
      'DeleteEntityTypeCommand',
      'DeleteLabelCommand',
      'DeleteLabelCommand',
      'DeleteOutcomeCommand',
      'DeleteVariableCommand',
    ]);
    expect(entities()).toEqual([]);
  });

  it('refuses a detector made again under the same id', async () => {
    const { attributes } = await create(template());
    fake.detectors.get('d')!['createdTime'] = '2027-01-01T00:00:00.000Z';
    fake.calls.length = 0;
    await expect(destroy(template(), attributes)).rejects.toBeInstanceOf(
      RecordedIdentityMismatchError
    );
    expect(fake.writes()).toEqual([]);
  });

  it('leaves an entity made again under the same name, and one in use', async () => {
    const { attributes } = await create(template());
    fake.entities.get('label/la')!['createdTime'] = '2027-01-01T00:00:00.000Z';
    fake.entities.set('event-type/other', { name: 'other', eventVariables: ['v'] });
    const result = await destroy(template(), attributes);
    expect(entities()).toEqual(['event-type/other', 'label/la', 'variable/v']);
    expect(result).toMatchObject({ outcome: 'deleted', leftInPlace: expect.any(String) });
  });

  it('still deletes what it created when the detector is already gone', async () => {
    const { attributes } = await create(template());
    fake.versions.clear();
    fake.rules.clear();
    fake.detectors.clear();
    await destroy(template(), attributes);
    expect(entities()).toEqual([]);
  });

  it('does not read a missing detector as deleted in another region', async () => {
    await expect(
      provider.delete('L', ID, TYPE, template(), { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
  });
});

describe('AWS::FraudDetector::Detector read and import (#9003)', () => {
  it('reads back in the declared shape and order', async () => {
    const bag = template({
      RuleExecutionMode: 'FIRST_MATCHED',
      Tags: [{ Key: 'k', Value: '1' }],
      Rules: [
        rule('z', '$v == "z"', [inline('o'), { Arn: fraudArn('outcome/o2') }]),
        rule('a', '$v == "a"', [inline('o')]),
      ],
    });
    fake.send('PutOutcomeCommand', { name: 'o2' });
    const { attributes } = await create(bag);
    expect(await provider.readCurrentState(ID, 'L', TYPE, bag, { attributes })).toEqual(bag);
  });

  it('takes a rule with neither DetectorId nor Language, and reads it back as declared', async () => {
    const bag = template({
      RuleExecutionMode: 'FIRST_MATCHED',
      Rules: [{ RuleId: 'r', Expression: '$v == "a"', Outcomes: [inline('o')] }],
    });
    const { attributes } = await create(bag);
    expect(fake.sent('CreateRuleCommand')[0]).toMatchObject({
      detectorId: 'd',
      language: 'DETECTORPL',
    });
    expect(await provider.readCurrentState(ID, 'L', TYPE, bag, { attributes })).toEqual(bag);
  });

  it('shows an entry added outside the stack', async () => {
    const { attributes } = await create(template());
    fake.send('PutLabelCommand', { name: 'extra' });
    fake.entities.get('event-type/ev')!['labels'] = ['extra', 'la', 'lb'];
    const live = (await provider.readCurrentState(ID, 'L', TYPE, template(), {
      attributes,
    })) as Bag;
    expect(live['EventType'].Labels).toEqual([
      ...template()['EventType'].Labels,
      { Name: 'extra' },
    ]);
  });

  it('reads a missing detector as not found, and absent only in its region', async () => {
    expect(await provider.readCurrentState(ID, 'L', TYPE, template())).toBe(RESOURCE_NOT_FOUND);
    const absent = (expectedRegion: string) =>
      provider.readResourceAbsence(ID, TYPE, { expectedRegion });
    expect(await absent('us-east-1')).toBe(true);
    expect(await absent('eu-west-1')).toBeUndefined();
    await create(template());
    expect(await absent('us-east-1')).toBe(false);
  });

  it('imports by id or ARN, and owns nothing the operator brought', async () => {
    await create(template());
    const byId = await provider.import(importInput());
    expect(byId).toEqual(await provider.import(importInput({ knownPhysicalId: ID })));
    expect(byId?.physicalId).toBe(ID);
    expect(ownedOf(byId?.attributes)).toMatchObject({ entities: {}, versions: {} });
    const next = template({ Rules: [rule('r', '$v == "b"', [inline('o')])] });
    await update(next, template(), byId?.attributes);
    expect(statuses()).toEqual({ 1: 'INACTIVE', 2: 'ACTIVE' });
    expect(state.warnings.join()).toContain('detector version 1 stays');
    await destroy(template(), byId?.attributes);
    expect(entities()).toEqual(ALL);
  });

  it('owns what the CloudFormation stack it migrates created, by its deployed template only', async () => {
    await create(template());
    const from = { knownPhysicalId: ID, knownPhysicalIdFromCloudFormation: true };
    const migrated = await provider.import(
      importInput({ ...from, cloudFormationDeployedProperties: template() })
    );
    expect(Object.keys(ownedOf(migrated?.attributes).entities)).toEqual(ALL);
    expect(ownedOf(migrated?.attributes).versions).toEqual({});
    // The deployed template could not be read.
    const unread = await provider.import(importInput(from));
    expect(ownedOf(unread?.attributes).entities).toEqual({});
    expect(state.warnings.join()).toContain('were not created by cdkd');
  });

  it('imports nothing for a missing detector or an ARN of another account', async () => {
    expect(await provider.import(importInput())).toBeNull();
    await create(template());
    const other = ID.replace('123456789012', '210987654321');
    expect(await provider.import(importInput({ knownPhysicalId: other }))).toBeNull();
  });

  it('answers the attributes of the schema', async () => {
    await create(template());
    const get = (name: string) => provider.getAttribute(ID, TYPE, name);
    expect(await get('Arn')).toBe(ID);
    expect(await get('DetectorVersionId')).toBe('1');
    expect(await get('EventType.CreatedTime')).toBe(
      fake.entities.get('event-type/ev')!['createdTime']
    );
  });
});

describe('a failure between a write and its record (#9003)', () => {
  /** Fails the `nth` call of a command, before or after AWS takes it. */
  const failNth = (command: string, nth: number, message = 'throttled'): void => {
    let seen = 0;
    fake.before = (name) => {
      if (name === command && ++seen === nth) throw new Error(message);
    };
  };

  it.each([
    ['GetVariablesCommand', 2],
    ['GetEventTypesCommand', 2],
    ['GetOutcomesCommand', 2],
    ['GetDetectorsCommand', 2],
  ])('a create whose confirming %s fails leaves nothing', async (command, nth) => {
    failNth(command, nth);
    await expect(create(template())).rejects.toThrow(/Failed to create/);
    expect(entities()).toEqual([]);
    expect(fake.detectors.size + fake.versions.size + fake.rules.size).toBe(0);
  });

  it('names an entity that exists after a failed request, and leaves it', async () => {
    fake.before = (name, input) => {
      if (name !== 'CreateVariableCommand') return;
      fake.entities.set('variable/v', { ...input, createdTime: '2026-12-23T00:00:00.000Z' });
      throw new Error('internal error');
    };
    await expect(create(template())).rejects.toThrow(/Failed to create/);
    expect(entities()).toEqual(['variable/v']);
    expect(state.warnings.join()).toMatch(/variable\/v may exist after a failed request/);
  });

  it.each([
    ['label/la', 'PutLabelCommand', /label\/la with Inline: true/],
    ['outcome/o', 'PutOutcomeCommand', undefined],
  ])('never owns %s when another caller made it during the create', async (key, put, says) => {
    fake.step = 50;
    fake.before = (name, input) => {
      if (name !== put) return;
      fake.before = () => {};
      fake.send(name, input);
    };
    if (says === undefined) {
      const { attributes } = await create(template());
      await destroy(template(), attributes);
    } else await expect(create(template())).rejects.toThrow(says);
    expect(entities()).toEqual([key]);
  });

  it('names an entity AWS took and does not show', async () => {
    fake.before = (name, input) => {
      if (name === 'GetVariablesCommand' && fake.entities.has('variable/v')) {
        throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
      }
      if (name === 'PutLabelCommand' && input['name'] === 'la') throw new Error('no');
    };
    await expect(create(template())).rejects.toThrow(/Failed to create/);
    expect(state.warnings.join()).toContain('variable/v may exist after a failed request');
  });

  it('never deletes a detector another caller created during the create', async () => {
    fake.step = 50;
    fake.before = (name, input) => {
      if (name !== 'PutDetectorCommand') return;
      fake.before = () => {};
      fake.send(name, input);
    };
    const error = await create(template()).catch((e: unknown) => e);
    expect(String(error)).toMatch(/another caller created a detector/);
    expect(isNameCollisionErrorFrom(error, 'L')).toBe(false);
    expect([...fake.detectors.keys()]).toEqual(['d']);
    expect(fake.sent('DeleteDetectorCommand')).toEqual([]);
  });

  it('reports what a create could not delete, and is not tried again', async () => {
    fake.before = (name) => {
      if (name === 'CreateRuleCommand' || name === 'DeleteDetectorCommand') throw new Error('no');
    };
    const error = await create(template()).catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(createdBeforeFailure(error, 'L', TYPE)).toBe(ID);
    expect(state.warnings.join()).toMatch(/could not delete everything.*variable\/v.*detector\/d/);
  });

  it('marks every entity an update created, also one its read did not confirm', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].Labels.push(inline('lc'), inline('ld'));
    failNth('GetLabelsCommand', 4);
    const marks = new Map<string, readonly string[]>();
    const markAttempted = (path: string, items: readonly string[]) => void marks.set(path, [...items]);
    await expect(update(next, template(), attributes, { markAttempted })).rejects.toThrow();
    const created = marks.get('EventType.InlineCreated')?.filter((item) => item.includes('|'));
    expect(created?.map((item) => item.split('|')[0])).toEqual(['0:label/lc', '0:label/ld']);

    fake.before = () => {};
    await provider.delete('L', ID, TYPE, template(), {
      expectedRegion: 'us-east-1',
      recordedAttributes: attributes,
      owedItems: new Map([...marks].map(([path, items]) => [path, new Set(items)])),
    });
    expect(entities()).toEqual([]);
  });

  it('adds what a failed update made to what creation times show', async () => {
    await legacy(template());
    fake.send('PutLabelCommand', { name: 'lc' });
    const item = `0:label/lc|${String(fake.entities.get('label/lc')!['createdTime'])}`;
    await provider.delete('L', ID, TYPE, template(), {
      expectedRegion: 'us-east-1',
      recordedAttributes: {},
      owedItems: new Map([['EventType.InlineCreated', new Set([item])]]),
    });
    expect(entities()).toEqual([]);
  });

  it('keeps the new DRAFT version when a read after the update fails', async () => {
    const draft = (more: Bag = {}): Bag => template({ DetectorVersionStatus: 'DRAFT', ...more });
    const { attributes } = await create(draft());
    const next = draft({ Rules: [rule('r', '$v == "b"', [inline('o')])] });
    fake.before = (name) => {
      if (name === 'GetEventTypesCommand') throw new Error('denied');
    };
    await expect(update(next, draft(), attributes)).rejects.toThrow(/Failed to update/);
    expect(statuses()).toEqual({ 2: 'DRAFT' });
    expect([...fake.rules.keys()]).toEqual(['rule/d/r/2']);
  });

  it.each([
    [{ RuleExecutionMode: 'ALL_MATCHED' }, 'RuleExecutionMode'],
    [{ AssociatedModels: [{ Arn: fraudArn('external-model/m') }] }, 'AssociatedModels'],
    [{ DetectorVersionStatus: 'DRAFT' }, 'DetectorVersionStatus'],
  ])('marks %j as unsettled before the version that carries it', async (more, key) => {
    const { attributes } = await create(template());
    const unsettled = new Set<string>();
    fake.before = (name) => {
      if (name === 'CreateDetectorVersionCommand') throw new Error('no');
    };
    const markUnsettled = (name: string) => void unsettled.add(name);
    await expect(update(template(more), template(), attributes, { markUnsettled })).rejects.toThrow();
    expect(unsettled).toEqual(new Set([key]));
  });
});

describe('what is not the recorded detector, or not this template\'s to delete (#9003)', () => {
  it('refuses to update a detector made again under the same id', async () => {
    const { attributes } = await create(template());
    fake.detectors.get('d')!['createdTime'] = '2027-01-01T00:00:00.000Z';
    fake.calls.length = 0;
    await expect(
      update(template({ Tags: [{ Key: 'k', Value: '1' }] }), template(), attributes)
    ).rejects.toThrow(/not the recorded one \(its CreatedTime differs\)/);
    expect(fake.writes()).toEqual([]);
  });

  it('refuses to update or delete one whose ARN is not the recorded one', async () => {
    await create(template());
    fake.detectors.get('d')!['arn'] = ID.replace('us-east-1', 'us-west-2');
    fake.calls.length = 0;
    await expect(update(template({ Description: 'x' }), template(), {})).rejects.toThrow(/its Arn/);
    await expect(destroy(template(), {})).rejects.toThrow(/its Arn differs\).*not deleted/);
    expect(fake.writes()).toEqual([]);
  });

  it('refuses to import a detector the template does not name', async () => {
    fake.send('PutDetectorCommand', { detectorId: 'other', eventTypeName: 'ev' });
    await expect(
      provider.import(importInput({ knownPhysicalId: fraudArn('detector/other') }))
    ).rejects.toThrow(/names another detector.*not imported/);
  });

  it('deletes the detector although one of its versions went away meanwhile', async () => {
    const { attributes } = await create(template());
    fake.before = (name) => {
      if (name !== 'DeleteDetectorVersionCommand') return;
      fake.versions.clear();
      throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
    };
    await expect(destroy(template(), attributes)).resolves.toBeUndefined();
    expect(fake.detectors.size).toBe(0);
  });

  it('reads every page of versions and rules before it deletes the detector', async () => {
    const rules = ['a', 'b', 'c'].map((id) => rule(id, `$v == "${id}"`, [inline('o')]));
    const { attributes } = await create(template({ Rules: rules }));
    fake.send('CreateDetectorVersionCommand', { detectorId: 'd', rules: [] });
    fake.paged = true;
    await destroy(template({ Rules: rules }), attributes);
    expect(fake.detectors.size + fake.versions.size + fake.rules.size).toBe(0);
  });

  it('leaves an entity it gave up when the change to a reference is rolled back, and says so', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['Rules'][0].Outcomes = [{ Arn: fraudArn('outcome/o') }];
    const { attributes: referenced } = await update(next, template(), attributes);
    expect(state.warnings.join()).toContain('outcome/o is no longer Inline: true');
    const { attributes: back } = await update(template(), next, referenced, { replayingState: true });
    state.warnings = [];
    await destroy(template(), back);
    expect(entities()).toEqual(['outcome/o']);
    expect(state.warnings.join()).toContain('left outcome/o in place');
  });

  it('never deletes an entity that was only referenced before the template dropped it', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['Rules'][0].Outcomes = [{ Arn: fraudArn('outcome/o') }];
    const { attributes: referenced } = await update(next, template(), attributes);
    const last = template({ Rules: [rule('r', '$v == "a"', [inline('p')])] });
    const { attributes: after } = await update(last, next, referenced);
    await destroy(last, after);
    expect(entities()).toEqual(['outcome/o']);
  });

  it('leaves an inline label newer than a detector whose record names no owner', async () => {
    await legacy(template());
    fake.entities.get('label/la')!['createdTime'] = '2027-01-01T00:00:00.000Z';
    await destroy(template(), {});
    expect(entities()).toEqual(['label/la']);
  });

  it('uses the properties CloudFormation deployed for what a migrated stack created', async () => {
    await create(template());
    const migrated = await provider.import(
      importInput({
        knownPhysicalId: ID,
        knownPhysicalIdFromCloudFormation: true,
        properties: { DetectorId: 'd' },
        cloudFormationDeployedProperties: template(),
      })
    );
    expect(Object.keys(ownedOf(migrated?.attributes).entities)).toEqual(ALL);
  });

  it('masks a name that is a secret value, however short', async () => {
    const maskSecrets = (text: string) => (text === 'la' ? '***' : text);
    fake.send('PutLabelCommand', { name: 'la' });
    const error = await provider
      .create('L', TYPE, template(), { maskSecrets })
      .catch((e: unknown) => e);
    expect(String(error)).toContain('1 entity(s) with a secret name');
    expect(String(error)).not.toContain('label/');
  });
});

describe('guards on what cdkd did not create (#9003)', () => {
  const gone = (): Error => Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });

  it('leaves the detector of another caller when the confirming read fails too', async () => {
    let reads = 0;
    const failRead = (name: string): void => {
      if (name === 'GetDetectorsCommand' && ++reads === 1) throw new Error('throttled');
    };
    fake.before = (name, input) => {
      if (name !== 'PutDetectorCommand') return;
      fake.before = failRead;
      fake.send(name, input);
    };
    await expect(create(template())).rejects.toThrow(/Failed to create/);
    expect([...fake.detectors.keys()]).toEqual(['d']);
    expect(state.warnings.join()).toContain('detector/d may exist');
  });

  it('leaves an event type that appeared while its own put failed', async () => {
    fake.before = (name, input) => {
      if (name !== 'PutEventTypeCommand') return;
      fake.before = () => {};
      fake.send(name, input);
      throw new Error('internal error');
    };
    const error = await create(template()).catch((e: unknown) => e);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(entities()).toContain('event-type/ev');
    expect(state.warnings.join()).toContain('event-type/ev may exist');
  });

  it('owns nothing of a record it cannot read', async () => {
    await legacy(template());
    const { attributes } = await update(template(), { DetectorId: 'd' }, {});
    expect(ownedOf(attributes).entities).toEqual({});
  });

  it('adds what a failed update made to a record without ownership', async () => {
    await legacy(template());
    fake.send('PutLabelCommand', { name: 'lc' });
    const item = `0:label/lc|${String(fake.entities.get('label/lc')!['createdTime'])}`;
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    const { attributes } = await update(next, template(), {}, {
      unsettledProperties: new Set(['EventType']),
      unsettledItems: new Map([['EventType.InlineCreated', new Set([item])]]),
    });
    expect(ownedOf(attributes).entities).toHaveProperty('label/lc');
  });

  it('names what a failed request of an update may have left', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    fake.before = (name, input) => {
      if (name !== 'PutLabelCommand') return;
      fake.before = () => {};
      fake.send(name, input);
      throw new Error('internal error');
    };
    const marks: string[] = [];
    await expect(
      update(next, template(), attributes, { markAttempted: (_path, items) => marks.push(...items) })
    ).rejects.toThrow();
    expect(marks).toEqual([]);
    expect(state.warnings.join()).toContain('label/lc may exist after a failed request');
  });

  it('goes on when a rule went away during the destroy', async () => {
    const { attributes } = await create(template());
    fake.before = (name) => {
      if (name !== 'DeleteRuleCommand') return;
      fake.rules.clear();
      throw gone();
    };
    await destroy(template(), attributes);
    expect(fake.detectors.size).toBe(0);
  });

  it('claims nothing the attempt a rollback reverts had asked for', async () => {
    fake.send('PutLabelCommand', { name: 'theirs' });
    await legacy(template());
    const attempted = template();
    attempted['EventType'].Labels.push(inline('theirs'));
    await expect(update(attempted, template(), {})).rejects.toThrow(/label\/theirs with Inline/);
    const { attributes } = await update(template(), attempted, {}, { replayingState: true });
    expect(Object.keys(ownedOf(attributes).entities)).toEqual(ALL);
    await destroy(template(), attributes);
    expect(entities()).toEqual(['label/theirs']);
  });

  it('refuses to import another detector for a template it cannot fully read', async () => {
    fake.send('PutDetectorCommand', { detectorId: 'other', eventTypeName: 'ev' });
    const properties = template({ Rules: [rule('r', { Ref: 'Expression' } as never, [inline('o')])] });
    await expect(
      provider.import(importInput({ knownPhysicalId: fraudArn('detector/other'), properties }))
    ).rejects.toThrow(/names another detector/);
  });

  it('never deletes a detector made again before the create failed', async () => {
    fake.before = (name) => {
      if (name !== 'CreateRuleCommand') return;
      const now = '2027-01-01T00:00:00.000Z';
      Object.assign(fake.detectors.get('d')!, { createdTime: now, lastUpdatedTime: now });
      throw new Error('no');
    };
    await expect(create(template())).rejects.toThrow(/Failed to create/);
    expect([...fake.detectors.keys()]).toEqual(['d']);
  });

  it('records no name that is a secret value, and says that a destroy leaves the entity', async () => {
    const maskSecrets = (text: string) => (text === 'la' || text === 'lc' ? '***' : text);
    const { attributes } = await provider.create('L', TYPE, template(), { maskSecrets });
    expect(String(attributes?.[OWNED])).not.toContain('label/la');
    expect(state.warnings.join()).toContain('will leave 1 entity(s) with a secret name');
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    const marks: string[] = [];
    const { attributes: after } = await update(next, template(), attributes, {
      maskSecrets,
      markAttempted: (_path, items) => marks.push(...items),
    });
    expect(marks).toEqual([]);
    expect(String(after?.[OWNED])).toContain('variable/v');
    expect(String(after?.[OWNED])).not.toMatch(/label\/l[ac]/);
  });

  it('owns an outcome one rule declares inline and another references', async () => {
    const rules = [
      rule('a', '$v == "a"', [inline('o')]),
      rule('b', '$v == "b"', [{ Arn: fraudArn('outcome/o') }]),
    ];
    const { attributes } = await create(template({ Rules: rules }));
    await destroy(template({ Rules: rules }), attributes);
    expect(entities()).toEqual([]);
  });

  it('refuses to take a referenced label over with Inline: true', async () => {
    fake.send('PutLabelCommand', { name: 'theirs', description: 'kept' });
    const prev = template();
    prev['EventType'].Labels.push({ Arn: fraudArn('label/theirs') });
    const { attributes } = await create(prev);
    const next = template();
    next['EventType'].Labels.push(inline('theirs', { Description: 'mine' }));
    await expect(update(next, prev, attributes)).rejects.toThrow(/label\/theirs with Inline: true/);
    expect(fake.entities.get('label/theirs')).toMatchObject({ description: 'kept' });
  });

  it('uses no rule version again that is out of use, whose tags the record does not name', async () => {
    const at = (expression: string, more: Bag = {}): Bag =>
      template({ DetectorVersionStatus: 'DRAFT', Rules: [rule('r', expression, [inline('o')])], ...more });
    const { attributes } = await create(at('$v == "a"', { DetectorVersionStatus: 'ACTIVE' }));
    fake.send('TagResourceCommand', {
      resourceARN: fraudArn('rule/d/r/1'),
      tags: [{ key: 'theirs', value: '1' }],
    });
    const { attributes: second } = await update(at('$v == "b"'), template(), attributes);
    await update(at('$v == "a"'), at('$v == "b"'), second);
    expect(fake.tagsOf('rule/d/r/1')).toEqual({ theirs: '1' });
    expect([...fake.rules.keys()].sort()).toEqual(['rule/d/r/1', 'rule/d/r/3']);
  });

  it('replaces the draft of an update that failed after it', async () => {
    const { attributes } = await create(template());
    const draft = (expression: string): Bag =>
      template({ DetectorVersionStatus: 'DRAFT', Rules: [rule('r', expression, [inline('o')])] });
    const { attributes: second } = await update(draft('$v == "b"'), template(), attributes);
    let reads = 0;
    fake.before = (name) => {
      if (name === 'GetDetectorsCommand' && ++reads === 2) throw new Error('throttled');
    };
    const marks = new Map<string, Set<string>>();
    await expect(
      update(draft('$v == "c"'), draft('$v == "b"'), second, {
        markAttempted: (path, items) => marks.set(path, new Set(items)),
      })
    ).rejects.toThrow();
    fake.before = () => {};
    await update(draft('$v == "c"'), draft('$v == "b"'), second, {
      unsettledItems: marks,
      unsettledProperties: new Set(['Rules']),
    });
    expect(Object.values(statuses()).sort()).toEqual(['ACTIVE', 'DRAFT']);
  });

  it('rolls back to an inline entity it does not own, without owning it', async () => {
    await create(template());
    const imported = await provider.import(importInput());
    const next = template();
    next['EventType'].Labels[0] = { Arn: fraudArn('label/la') };
    const { attributes } = await update(next, template(), imported?.attributes);
    const back = await update(template(), next, attributes, { replayingState: true });
    expect(ownedOf(back.attributes).entities).toEqual({});
  });

  it('still deletes a secret-named entity of a create that fails at its last read', async () => {
    let reads = 0;
    fake.before = (name) => {
      if (name === 'GetDetectorsCommand' && ++reads === 3) throw new Error('throttled');
    };
    const maskSecrets = (text: string) => (text === 'la' ? '***' : text);
    await expect(provider.create('L', TYPE, template(), { maskSecrets })).rejects.toThrow();
    expect(entities()).toEqual([]);
  });

  it.each(['UpdateRuleVersionCommand', 'GetDetectorsCommand'])(
    'knows what it made when the engine tries it again after %s failed',
    async (command) => {
      const { attributes } = await create(template());
      const next = template({ Rules: [rule('r', '$v == "b"', [inline('new')])] });
      next['EventType'].Labels.push(inline('lc'));
      let calls = 0;
      fake.before = (name) => {
        const nth = command === 'GetDetectorsCommand' ? 2 : 1;
        if (name === command && ++calls === nth) throw new Error('throttled');
      };
      await expect(update(next, template(), attributes)).rejects.toThrow();
      const { attributes: after } = await update(next, template(), attributes);
      expect(Object.keys(ownedOf(after).entities)).toEqual(
        expect.arrayContaining(['label/lc', 'outcome/new'])
      );
      expect(fake.versions.size).toBe(1);
      await destroy(next, after);
      expect(entities()).toEqual([]);
    }
  );

  it('marks again what the first try made when the second fails too', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['EventType'].Labels.push(inline('lc'));
    fake.before = (name) => {
      if (name === 'PutEventTypeCommand') throw new Error('throttled');
    };
    await expect(update(next, template(), attributes)).rejects.toThrow();
    const marks: string[] = [];
    const markAttempted = (_path: string, items: readonly string[]) => void marks.push(...items);
    await expect(update(next, template(), attributes, { markAttempted })).rejects.toThrow();
    expect(marks.some((item) => item.startsWith('0:label/lc|'))).toBe(true);
  });

  it('deletes an outcome of a failed update that AWS reads back without an owner', async () => {
    const { attributes } = await create(template());
    fake.send('PutOutcomeCommand', { name: 'new' });
    const item = `0:outcome/new|${String(fake.entities.get('outcome/new')!['createdTime'])}`;
    const readBack = template({ Rules: [rule('r', '$v == "a"', [{ Name: 'new' }])] });
    const { attributes: after } = await update(template(), readBack, attributes, {
      unsettledProperties: new Set(['Rules']),
      unsettledItems: new Map([['EventType.InlineCreated', new Set([item])]]),
    });
    await destroy(template(), after);
    expect(entities()).toEqual([]);
  });

  it('refuses to delete a detector whose record names another DetectorId', async () => {
    const { attributes } = await create(template());
    await expect(
      destroy(template({ DetectorId: 'other' }), attributes)
    ).rejects.toThrow(/names another detector.*--resource L.*not deleted/);
    expect(fake.detectors.size).toBe(1);
  });

  it.each([true, false])('destroys a record with redacted names (ownership recorded: %s)', async (recorded) => {
    const { attributes } = await create(template());
    if (recorded) {
      const owned = ownedOf(attributes);
      delete owned.entities['label/la'];
      delete owned.entities['event-type/ev'];
      attributes![OWNED] = JSON.stringify(owned);
    }
    const redacted = template({ DetectorId: '***' });
    redacted['Rules'][0].DetectorId = '***';
    redacted['EventType'].Name = '***';
    redacted['EventType'].Labels[0].Name = '{{resolve:secretsmanager:s}}';
    await destroy(redacted, recorded ? attributes : {});
    expect(fake.detectors.size).toBe(0);
    expect(entities()).toContain('label/la');
    expect(state.warnings.join()).toContain('2 entity(s) with a secret name');
  });

  it('never deletes a given-up outcome because a later update was unsettled', async () => {
    const { attributes } = await create(template());
    const next = template();
    next['Rules'][0].Outcomes = [{ Arn: fraudArn('outcome/o') }];
    const { attributes: referenced } = await update(next, template(), attributes);
    const last = template({ Rules: [rule('r', '$v == "a"', [inline('p')])] });
    await update(last, next, referenced, { unsettledProperties: new Set(['Rules']) });
    expect(entities()).toContain('outcome/o');
  });

  it('still owns an outcome that AWS reads back under a rule the record does not name', async () => {
    const { attributes } = await create(template());
    const readBack = template({ Rules: [rule('r2', '$v == "a"', [{ Name: 'o' }])] });
    const next = template({ Rules: [rule('r2', '$v == "a"', [inline('p')])] });
    const { attributes: after } = await update(next, readBack, attributes, {
      unsettledProperties: new Set(['Rules']),
    });
    await destroy(next, after);
    expect(entities()).toEqual([]);
  });

  it.each([{ Arn: fraudArn('outcome/o'), Inline: false }, { Name: 'o' }])(
    'keeps an outcome given up as %j when AWS reads it back without an owner',
    async (reference) => {
      const { attributes } = await create(template());
      const next = template({ Rules: [rule('r', '$v == "a"', [reference])] });
      const { attributes: referenced } = await update(next, template(), attributes);
      const readBack = template({ Rules: [rule('r2', '$v == "a"', [{ Name: 'o' }])] });
      const last = template({ Rules: [rule('r2', '$v == "a"', [inline('p')])] });
      const { attributes: after } = await update(last, readBack, referenced, {
        unsettledProperties: new Set(['Rules']),
      });
      await destroy(last, after);
      expect(entities()).toEqual(['outcome/o']);
    }
  );

  it('owns an outcome made anew under the name of one given up', async () => {
    const { attributes } = await create(template());
    const next = template({ Rules: [rule('r', '$v == "a"', [{ Arn: fraudArn('outcome/o') }])] });
    const { attributes: referenced } = await update(next, template(), attributes);
    fake.entities.delete('outcome/o');
    fake.send('PutOutcomeCommand', { name: 'o' });
    const item = `1:outcome/o|${String(fake.entities.get('outcome/o')!['createdTime'])}`;
    const last = template({ Rules: [rule('r', '$v == "a"', [inline('p')])] });
    const { attributes: after } = await update(last, next, referenced, {
      unsettledProperties: new Set(['Rules']),
      unsettledItems: new Map([['EventType.InlineCreated', new Set([item])]]),
    });
    await destroy(last, after);
    expect(entities()).toEqual([]);
  });
});

/** An engine that keeps the marks of a failed update for every later deploy. */
const failing = async (command: string, nth: number, run: (context: UpdateContext) => Promise<unknown>) => {
  const items = new Map<string, Set<string>>();
  let calls = 0;
  fake.before = (name) => {
    if (name === command && ++calls >= nth) throw Object.assign(new Error('no'), { name: 'ValidationException' });
  };
  await expect(
    run({
      markAttempted: (path, names) =>
        void items.set(path, new Set([...(items.get(path) ?? []), ...names])),
    })
  ).rejects.toThrow();
  fake.before = () => {};
  provider = new FraudDetectorDetectorProvider();
  return { unsettledItems: items, unsettledProperties: new Set(['EventType', 'Rules']) };
};

const withOutcome = (outcome: Bag, more: Bag = {}): Bag =>
  template({ Rules: [rule('r', '$v == "a"', [outcome])], ...more });

describe('what an update that failed made, over the deploys after it (#9003)', () => {
  it('owns the outcome a later deploy made again, not the one the rollback deleted', async () => {
    const { attributes } = await create(template());
    const next = withOutcome(inline('o2'));
    const stale = await failing('CreateDetectorVersionCommand', 1, (context) =>
      update(next, template(), attributes, context)
    );
    expect([...stale.unsettledItems.values()].map((names) => names.size)).toEqual([1]);
    const back = await update(template(), next, attributes, { replayingState: true, ...stale });
    expect(entities()).not.toContain('outcome/o2');
    expect(back.leftUnsettledItems).toEqual({ 'EventType.InlineCreated': [] });
    const again = await update(next, template(), back.attributes, stale);
    const last = await update(template(), next, again.attributes, stale);
    expect(entities()).not.toContain('outcome/o2');
    expect(ownedOf(last.attributes).entities).not.toHaveProperty('outcome/o2');
  });

  it('never takes back an outcome that was given up after it', async () => {
    const { attributes } = await create(template());
    const next = withOutcome(inline('o2'));
    const stale = await failing('CreateDetectorVersionCommand', 1, (context) =>
      update(next, template(), attributes, context)
    );
    const made = await update(next, template(), attributes, stale);
    const reference = withOutcome({ Arn: fraudArn('outcome/o2'), Inline: false });
    const given = await update(reference, next, made.attributes, stale);
    const last = await update(template(), reference, given.attributes, stale);
    expect(entities()).toContain('outcome/o2');
    await destroy(template(), last.attributes);
    expect(entities()).toEqual(['outcome/o2']);
  });

  it('keeps the marks AWS time gave the first entities when they pass the cap of the record', async () => {
    const { attributes } = await create(template());
    const next = template();
    for (let i = 0; i < 130; i++) next['EventType'].Labels.push(inline(`n${i}`));
    const items: string[] = [];
    fake.before = (name) => {
      if (name === 'PutEventTypeCommand') throw new Error('no');
    };
    const calls: number[] = [];
    await expect(
      update(next, template(), attributes, {
        unsettledItems: new Map([['EventType.InlineCreated', new Set(['0:label/x|t'])]]),
        markAttempted: (_path, names) => {
          calls.push(names.length);
          items.splice(0, items.length, ...names);
        },
      })
    ).rejects.toThrow();
    expect(Math.max(...calls)).toBe(99);
    expect(items[0]).toMatch(/^0:label\/n0\|/);
    expect(state.warnings.filter((w) => w.includes('so 31 more are not recorded'))).toHaveLength(1);
  });
});

describe('what serves after a rollback to a DRAFT (#9003)', () => {
  const draft = (more: Bag = {}): Bag => template({ DetectorVersionStatus: 'DRAFT', ...more });
  const changed = { Rules: [rule('r', '$v == "b"', [inline('o')])] };

  it.each([{}, changed])('is nothing when nothing served before, with %j', async (more) => {
    const { attributes } = await create(draft());
    const { attributes: after } = await update(template(more), draft(), attributes);
    expect(Object.values(statuses())).toEqual(['ACTIVE']);
    const back = await update(draft(), template(more), after, { replayingState: true });
    expect(Object.values(statuses())).toEqual(['DRAFT']);
    expect(statuses()[back.attributes!['DetectorVersionId'] as string]).toBe('DRAFT');
  });

  it('is the version that served beside the draft', async () => {
    const { attributes } = await create(template());
    const { attributes: second } = await update(draft(changed), template(), attributes);
    const { attributes: third } = await update(template(changed), draft(changed), second);
    expect(statuses()).toEqual({ 1: 'INACTIVE', 2: 'ACTIVE' });
    const back = await update(draft(changed), template(changed), third, { replayingState: true });
    expect(statuses()).toEqual({ 1: 'ACTIVE', 3: 'DRAFT' });
    expect([...fake.rules.keys()].length).toBe(2);
    await destroy(draft(changed), back.attributes);
    expect(entities()).toEqual([]);
  });

  it('is the same when the update failed after its activation', async () => {
    const { attributes } = await create(template());
    const { attributes: second } = await update(draft(changed), template(), attributes);
    const context = await failing('GetDetectorsCommand', 2, (more) =>
      update(template(changed), draft(changed), second, more)
    );
    expect(statuses()[2]).toBe('ACTIVE');
    await update(draft(changed), template(changed), second, { replayingState: true, ...context });
    expect(statuses()).toEqual({ 1: 'ACTIVE', 3: 'DRAFT' });
  });

  it.each([
    ['in the same run', changed, true],
    ['in a later deploy', changed, false],
    ['with other rules in a later deploy', { Rules: [rule('r', '$v == "c"', [inline('o')])] }, false],
  ])('is the same when the activation needed a second try %s', async (_when, content, sameRun) => {
    const { attributes } = await create(template());
    const { attributes: second } = await update(draft(changed), template(), attributes);
    let context: UpdateContext = {};
    if (sameRun) {
      let reads = 0;
      fake.before = (name) => {
        if (name === 'GetDetectorsCommand' && ++reads === 2) throw new Error('throttled');
      };
      await expect(update(template(changed), draft(changed), second)).rejects.toThrow();
      fake.before = () => {};
    } else {
      context = await failing('GetDetectorsCommand', 2, (more) =>
        update(template(changed), draft(changed), second, more)
      );
    }
    // The engine passes AWS's value as the previous side of an unsettled property.
    const previous = sameRun ? draft(changed) : template(changed);
    const { attributes: third } = await update(template(content), previous, second, {
      ...context,
      ...(!sameRun && {
        unsettledProperties: new Set(['EventType', 'Rules', 'DetectorVersionStatus']),
        unsettledRecordedValues: draft(changed),
      }),
    });
    await update(draft(changed), template(content), third, { replayingState: true });
    expect(statuses()).toMatchObject({ 1: 'ACTIVE' });
    expect(Object.values(statuses()).sort()).toEqual(['ACTIVE', 'DRAFT']);
  });

  it('deletes the version kept for a rollback in the next update', async () => {
    const { attributes } = await create(template());
    const { attributes: second } = await update(draft(changed), template(), attributes);
    const { attributes: third } = await update(template(changed), draft(changed), second);
    await update(template({ ...changed, Description: 'x' }), template(changed), third);
    expect(statuses()).toEqual({ 3: 'ACTIVE' });
    expect(fake.rules.size).toBe(1);
  });

  it('is what a deploy that asks for a DRAFT leaves serving, as with CloudFormation', async () => {
    const { attributes } = await create(draft());
    const { attributes: after } = await update(template(), draft(), attributes);
    await update(draft(changed), template(), after);
    expect(statuses()).toEqual({ 1: 'ACTIVE', 2: 'DRAFT' });
  });
});

describe('versions beside each other (#9003)', () => {
  it('captures and imports the draft just written, not the version serving beside it', async () => {
    const { attributes } = await create(template());
    const next = template({
      DetectorVersionStatus: 'DRAFT',
      Rules: [rule('r', '$v == "b"', [inline('o')])],
    });
    await update(next, template(), attributes);
    const read = (await provider.readCurrentState(ID, 'L', TYPE, next, {})) as Bag;
    expect(read).toMatchObject({ DetectorVersionStatus: 'DRAFT' });
    expect(read['Rules'][0].Expression).toBe('$v == "b"');
    const imported = await provider.import(importInput({ properties: next }));
    expect(imported?.attributes?.['DetectorVersionId']).toBe('2');
  });

  it('keeps a version the record does not show as its own, and says so', async () => {
    const { attributes } = await create(template());
    const owned = { ...ownedOf(attributes), versions: {} };
    const { attributes: after } = await update(
      template({ Description: 'second' }),
      template(),
      { ...attributes, DetectorVersionId: undefined, [OWNED]: JSON.stringify(owned) }
    );
    expect(statuses()).toEqual({ 1: 'INACTIVE', 2: 'ACTIVE' });
    expect(state.warnings.join()).toContain('detector version 1 stays');
    await destroy(template(), after);
    expect(entities()).toEqual([]);
  });

  it('records no version of others as its own because it has the same content', async () => {
    const { attributes } = await create(template());
    const { rules } = fake.versions.get('detector-version/d/1') as Bag;
    fake.send('CreateDetectorVersionCommand', {
      ...{ detectorId: 'd', rules, ruleExecutionMode: 'FIRST_MATCHED', description: 'first' },
    });
    fake.send('UpdateDetectorVersionStatusCommand', { detectorId: 'd', detectorVersionId: '2', status: 'ACTIVE' });
    const tagged = template({ Tags: [{ Key: 'k', Value: '1' }] });
    const { attributes: after } = await update(tagged, template(), attributes);
    expect(ownedOf(after).versions).not.toHaveProperty('2');
    await update({ ...tagged, Description: 'x' }, tagged, after);
    expect(statuses()).toHaveProperty('2');
  });

  it('can roll back the activation of a draft no record holds', async () => {
    const draft = template({ DetectorVersionStatus: 'DRAFT' });
    await legacy(draft);
    const { attributes } = await update(template(), draft, {});
    expect(statuses()).toEqual({ 1: 'DRAFT', 2: 'ACTIVE' });
    await update(draft, template(), attributes, { replayingState: true });
    expect(Object.values(statuses())).not.toContain('ACTIVE');
  });

  it('marks a version whose id equals a secret value, so that a rollback can take it back', async () => {
    const { attributes } = await create(template({ DetectorVersionStatus: 'DRAFT' }));
    const marks: string[] = [];
    await update(template(), template({ DetectorVersionStatus: 'DRAFT' }), attributes, {
      maskSecrets: (text: string) => (text === '1' ? '***' : text),
      markAttempted: (_path, items) => marks.push(...items),
    });
    expect(marks).toContain('0:version/1|none');
  });

  it('leaves a rule made by hand to the destroy when it replaces a version that uses it', async () => {
    const draft = template({ DetectorVersionStatus: 'DRAFT' });
    const { attributes } = await create(draft);
    fake.send('CreateRuleCommand', {
      ...{ detectorId: 'd', ruleId: 'manual', language: 'DETECTORPL', expression: '$v == "m"', outcomes: ['o'] },
    });
    const version = fake.versions.get('detector-version/d/1') as Bag;
    version['rules'] = [...version['rules'], { detectorId: 'd', ruleId: 'manual', ruleVersion: '1' }];
    const { attributes: after } = await update({ ...draft, Description: 'x' }, draft, attributes);
    expect(statuses()).toEqual({ 2: 'DRAFT' });
    expect([...fake.rules.values()].map((rule) => rule['ruleId'])).toContain('manual');
    await destroy(draft, after);
    expect(fake.rules.size).toBe(0);
  });

  it('leaves a version made by hand of its own rule', async () => {
    const draft = template({ DetectorVersionStatus: 'DRAFT' });
    const { attributes } = await create(draft);
    fake.send('UpdateRuleVersionCommand', {
      rule: { detectorId: 'd', ruleId: 'r', ruleVersion: '1' },
      ...{ language: 'DETECTORPL', expression: '$v == "m"', outcomes: ['o'] },
    });
    const version = fake.versions.get('detector-version/d/1') as Bag;
    version['rules'] = [{ detectorId: 'd', ruleId: 'r', ruleVersion: '2' }];
    await update({ ...draft, Description: 'x' }, draft, attributes);
    expect(statuses()).toEqual({ 2: 'DRAFT' });
    expect([...fake.rules.values()].map((rule) => rule['ruleVersion'])).toContain('2');
  });

  it('leaves the tags of a version the record does not own, and says so', async () => {
    await create(template());
    const imported = await provider.import(importInput());
    fake.calls.length = 0;
    const tagged = template({ Tags: [{ Key: 'k', Value: '1' }] });
    await update(tagged, template(), imported?.attributes);
    expect(statuses()).toEqual({ 1: 'ACTIVE' });
    expect(JSON.stringify(fake.calls.filter(({ name }) => name === 'TagResourceCommand'))).not.toContain(
      'detector-version'
    );
    expect(state.warnings.join()).toContain('detector version 1 keeps its tags');
  });

  it('leaves a rule whose delete failed to the destroy', async () => {
    const { attributes } = await create(template());
    const next = template({ Rules: [rule('r', '$v == "b"', [inline('o')])] });
    fake.before = (name) => {
      if (name === 'DeleteRuleCommand') throw new Error('throttled');
    };
    const { attributes: after } = await update(next, template(), attributes);
    fake.before = () => {};
    expect(fake.rules.size).toBe(2);
    expect(Object.keys(ownedOf(after).versions)).toEqual(['2']);
    await destroy(next, after);
    expect(fake.rules.size).toBe(0);
    expect(entities()).toEqual([]);
  });
});

describe('a destroy that stops half way (#9003)', () => {
  it('says that it began once the active version is out of service', async () => {
    const { attributes } = await create(template());
    fake.before = (name) => {
      if (name === 'DeleteDetectorVersionCommand') {
        throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      }
    };
    expect(isDeleteStarted(await destroy(template(), attributes).catch((e: unknown) => e))).toBe(true);
    fake.before = (name) => {
      if (name === 'DescribeDetectorCommand') throw new Error('no');
    };
    expect(isDeleteStarted(await destroy(template(), attributes).catch((e: unknown) => e))).toBe(false);
  });

  it.each([true, false])(
    'deletes or names what is left in a new run, once the detector is gone (ownership recorded: %s)',
    async (recorded) => {
      const { attributes } = await create(template());
      fake.before = (name) => {
        if (name === 'DeleteLabelCommand') throw new Error('no');
      };
      const held = recorded ? attributes : {};
      await expect(destroy(template(), held)).rejects.toThrow();
      expect(fake.detectors.size).toBe(0);
      fake.before = () => {};
      provider = new FraudDetectorDetectorProvider();
      state.warnings = [];
      await destroy(template(), held);
      expect(entities().filter((key) => key.startsWith('label/'))).toEqual(
        recorded ? [] : ['label/la', 'label/lb']
      );
      if (!recorded) expect(state.warnings.join()).toContain('left label/la, label/lb');
    }
  );

  it('says that entities may be left when it cannot read what the record declares', async () => {
    await legacy(template());
    await destroy({ DetectorId: 'd' }, {});
    expect(state.warnings.join()).toContain('entities they declare with Inline: true may be left');
  });
});

describe('names the record holds only as a secret reference (#9003)', () => {
  const TOKEN = '{{resolve:secretsmanager:s}}';

  it('updates without a replacement, and without taking an entity as new', async () => {
    const { attributes } = await create(template());
    const recorded = template();
    recorded['EventType'].Name = TOKEN;
    recorded['EventType'].Labels[0].Name = TOKEN;
    recorded['EventType'].EventVariables[0].Name = TOKEN;
    await update(template({ Description: 'second' }), recorded, attributes);
    expect(fake.detectors.get('d')).toMatchObject({ description: 'second' });
    expect(entities()).toEqual(ALL);
  });

  it('writes to no label that such a name may stand for, and refuses one that is no secret', async () => {
    const maskSecrets = (text: string) => (text === 'la' ? '***' : text);
    const { attributes } = await provider.create('L', TYPE, template(), { maskSecrets });
    state.warnings.length = 0;
    const recorded = template();
    recorded['EventType'].Labels[0].Name = TOKEN;
    const next = template();
    next['EventType'].Labels[0].Description = 'd';
    const { attributes: after } = await update(next, recorded, attributes, { maskSecrets });
    expect(fake.entities.get('label/la')?.['description']).toBeUndefined();
    expect(state.warnings.join()).toContain('1 inline variable(s), entity type(s) or label(s) stay');

    fake.send('PutLabelCommand', { name: 'theirs' });
    next['EventType'].Labels.push(inline('theirs', { Description: 'd' }));
    await expect(update(next, recorded, after, { maskSecrets })).rejects.toThrow('label/theirs');
    expect(fake.entities.get('label/theirs')?.['description']).toBeUndefined();
    await destroy(template(), after);
    expect(entities()).toEqual(['label/la', 'label/theirs']);
  });

  it.each(['EventVariables', 'EntityTypes'])('leaves an own entry of %s with such a name unwritten', async (list) => {
    const kind = list === 'EntityTypes' ? 'entity-type' : 'variable';
    const name = template()['EventType'][list][0].Name as string;
    const maskSecrets = (text: string) => (text === name ? '***' : text);
    const { attributes } = await provider.create('L', TYPE, template(), { maskSecrets });
    const recorded = template();
    recorded['EventType'][list][0].Name = TOKEN;
    const next = template();
    next['EventType'][list][0].Description = 'd';
    // Another kind has no masked name, so an existing label is still refused.
    await update(next, recorded, attributes, { maskSecrets });
    expect(fake.entities.get(`${kind}/${name}`)?.['description']).toBeUndefined();
    fake.send('PutLabelCommand', { name: 'theirs' });
    next['EventType'].Labels.push(inline('theirs'));
    const all = (text: string) => (text === 'theirs' ? '***' : maskSecrets(text));
    await expect(
      update(next, recorded, attributes, { maskSecrets: all })
    ).rejects.toThrow('with a secret name');
  });

  it('refuses to take over a listed label it only referenced beside such a name', async () => {
    fake.send('PutLabelCommand', { name: 'theirs' });
    const first = template();
    first['EventType'].Labels.push({ Arn: fraudArn('label/theirs'), Inline: false });
    const { attributes } = await create(first);
    const recorded = structuredClone(first);
    recorded['EventType'].Labels[0].Name = TOKEN;
    const next = structuredClone(first);
    next['EventType'].Labels[2] = inline('theirs', { Description: 'd' });
    await expect(update(next, recorded, attributes)).rejects.toThrow('label/theirs');
  });

  it('gives up what a recorded activation took over from once an update lands', async () => {
    const { attributes } = await create(template());
    const drafted = template({ DetectorVersionStatus: 'DRAFT', Description: 'x' });
    const { attributes: second } = await update(drafted, template(), attributes);
    const active = { ...drafted, DetectorVersionStatus: 'ACTIVE' };
    const { attributes: third } = await update(active, drafted, second);
    expect(Object.values(ownedOf(third).versions)).toContain('1');
    const { attributes: last } = await update({ ...active, Tags: [{ Key: 'k', Value: '1' }] }, active, third);
    expect(ownedOf(last).versions).toEqual({ 2: null });
  });

  it('still refuses another event type under such a name', async () => {
    const { attributes } = await create(template());
    const recorded = template();
    recorded['EventType'].Name = TOKEN;
    const next = template();
    next['EventType'].Name = 'other';
    fake.calls.length = 0;
    await expect(update(next, recorded, attributes)).rejects.toBeInstanceOf(
      ResourceUpdateNotSupportedError
    );
    expect(fake.writes()).toEqual([]);
  });

  it('keeps an outcome given up under such a name', async () => {
    const { attributes } = await create(template());
    const reference = withOutcome({ Arn: fraudArn('outcome/o'), Inline: false });
    const { attributes: after } = await update(reference, template(), attributes);
    await destroy(withOutcome({ Name: TOKEN }), after);
    expect(entities()).toEqual(['outcome/o']);
  });
});

it('names the detector AWS took and never showed, after a create that failed (#9003)', async () => {
  let hidden = false;
  const real = fake.send.bind(fake);
  fake.send = (name, input) => {
    if (name === 'GetDetectorsCommand' && hidden) {
      throw Object.assign(new Error('gone'), {
        name: 'ResourceNotFoundException',
        $fault: 'client',
        $metadata: { httpStatusCode: 400 },
      });
    }
    const answer = real(name, input);
    if (name === 'PutDetectorCommand') hidden = true;
    return answer;
  };
  await expect(create(template())).rejects.toThrow();
  expect(state.warnings.join()).toContain('detector/d');
});
