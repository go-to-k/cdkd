import {
  ACCOUNT,
  createOnlyOf,
  setOutputOverrides,
  type OutputOverride,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { FakeFraudDetector, fraudArn } from './fraud-detector-fake.js';
import { FraudDetectorDetectorProvider } from '../../../src/provisioning/providers/frauddetector-detector-provider.js';

const TYPE = 'AWS::FraudDetector::Detector';

type Bag = Record<string, any>;
const items = (value: unknown): Bag[] =>
  Array.isArray(value) ? value.filter((v) => typeof v === 'object' && v !== null) : [];
const nameOf = (item: Bag): string => item['Name'] ?? String(item['Arn']).split('/').pop();
const tagsOf = (item: Bag) => items(item['Tags']).map((t) => ({ key: t['Key'], value: t['Value'] }));

/** AWS as the previous bag left it. */
function seed(previous: Bag, fake: FakeFraudDetector): void {
  const eventType: Bag = previous['EventType'] ?? {};
  for (const v of items(eventType['EventVariables'])) {
    if (fake.entities.has(`variable/${nameOf(v)}`)) continue;
    fake.send('CreateVariable', {
      name: nameOf(v),
      dataSource: v['DataSource'],
      dataType: v['DataType'],
      defaultValue: v['DefaultValue'],
      description: v['Description'],
      variableType: v['VariableType'],
      tags: tagsOf(v),
    });
  }
  const put = (command: string, item: Bag) =>
    fake.send(command, { name: nameOf(item), description: item['Description'], tags: tagsOf(item) });
  for (const label of items(eventType['Labels'])) put('PutLabel', label);
  for (const entity of items(eventType['EntityTypes'])) put('PutEntityType', entity);
  if (!fake.entities.has('event-type/ev')) fake.send('PutEventType', {
    name: 'ev',
    description: eventType['Description'],
    eventVariables: items(eventType['EventVariables']).map(nameOf),
    labels: items(eventType['Labels']).map(nameOf),
    entityTypes: items(eventType['EntityTypes']).map(nameOf),
    tags: tagsOf(eventType),
  });
  fake.send('PutDetector', {
    detectorId: 'd',
    eventTypeName: 'ev',
    description: previous['Description'],
    tags: tagsOf(previous),
  });
  const rules = items(previous['Rules']);
  for (const r of rules) {
    for (const outcome of items(r['Outcomes'])) put('PutOutcome', outcome);
    fake.send('CreateRule', {
      detectorId: 'd',
      ruleId: r['RuleId'],
      expression: r['Expression'],
      language: r['Language'] ?? 'DETECTORPL',
      outcomes: items(r['Outcomes']).map(nameOf),
      description: r['Description'],
      tags: tagsOf(r),
    });
  }
  fake.send('CreateDetectorVersion', {
    detectorId: 'd',
    description: previous['Description'],
    ruleExecutionMode: previous['RuleExecutionMode'] ?? 'FIRST_MATCHED',
    rules: rules.map((r) => ({ detectorId: 'd', ruleId: r['RuleId'], ruleVersion: '1' })),
    externalModelEndpoints: [],
    modelVersions: [],
    tags: tagsOf(previous),
  });
  if (previous['DetectorVersionStatus'] === 'ACTIVE') {
    fake.send('UpdateDetectorVersionStatus', {
      detectorId: 'd',
      detectorVersionId: '1',
      status: 'ACTIVE',
    });
  }
}

const COMMANDS = [
  'GetVariables',
  'GetLabels',
  'GetEntityTypes',
  'GetOutcomes',
  'GetEventTypes',
  'CreateVariable',
  'UpdateVariable',
  'PutLabel',
  'PutEntityType',
  'PutOutcome',
  'PutEventType',
  'PutDetector',
  'GetDetectors',
  'DescribeDetector',
  'GetRules',
  'CreateRule',
  'UpdateRuleVersion',
  'DeleteRule',
  'CreateDetectorVersion',
  'GetDetectorVersion',
  'UpdateDetectorVersionStatus',
  'DeleteDetectorVersion',
  'DeleteOutcome',
  'ListTagsForResource',
];

const LISTS = ['EntityTypes', 'EventVariables', 'Labels'];

const TAG = (key: string) => [{ Key: key, Value: 'v' }];

// Kept out of the bags: what a removal is refused for, and what it deliberately sends nothing for.
const ALL = ['create', 'update-add', 'update-remove'];
const throws = (directions: string[], paths: string[], says: RegExp, why: string) =>
  Object.fromEntries(directions.flatMap((d) => paths.map((path) => [`${d}:${path}`, { why, says }])));
const silent = (keys: string[], reason: string) =>
  Object.fromEntries(keys.map((key) => [key, reason]));
const LISTS_0 = LISTS.map((list) => `EventType.${list}.0`);
const TAGGED = ['', 'EventType.', ...LISTS_0.map((at) => `${at}.`), 'Rules.0.', 'Rules.0.Outcomes.0.'];

/** `ref` is the member each entry is named by. */
const REQUIRED = (ref: 'Name' | 'Arn', eventTypeRef: 'Name' | 'Arn'): Record<string, Throw> => ({
  ...throws(['create'], ['DetectorId'], /DetectorId must be/, 'DetectorId is required'),
  ...throws(ALL, ['EventType'], /EventType must be an object/, 'EventType is required'),
  ...throws(
    ALL,
    [`EventType.${eventTypeRef}`],
    /EventType must declare a Name or an Arn/,
    'nothing else names the event type'
  ),
  ...throws(ALL, ['Rules', 'Rules.0'], /Rules must be a non-empty list/, 'Rules is required'),
  ...throws(
    ALL,
    ['Rules.0.RuleId', 'Rules.0.Expression'],
    /RuleId and Expression/,
    'a rule cannot be created without them'
  ),
  ...throws(
    ALL,
    ['Rules.0.Outcomes', 'Rules.0.Outcomes.0', `Rules.0.Outcomes.0.${ref}`],
    /must list Outcomes/,
    'a rule needs an outcome'
  ),
});
const INLINE_EVENT_TYPE = (ref: 'Name' | 'Arn'): Record<string, Throw> => ({
  ...throws(
    ALL,
    LISTS_0.map((at) => `${at}.${ref}`),
    /must list entries with a Name or an Arn/,
    'nothing else names the entry'
  ),
  ...throws(
    ['update-add', 'update-remove'],
    ['EventType.Inline'],
    /Inline of EventType cannot change in place/,
    'the event type would change hands'
  ),
  ...throws(
    ['update-remove'],
    LISTS_0.flatMap((at) => [at, at.replace(/\.0$/, '')]),
    /removes no entry from an event type/,
    'PutEventType refuses to drop an entry'
  ),
});

/** `before` is what AWS holds ahead of a create; an update finds what the previous bag left. */
const armWith =
  (before: () => FakeFraudDetector) =>
  (_id: string, previous: Bag): void => {
    const fake = before();
    if (Object.keys(previous).length > 0) seed(structuredClone(previous), fake);
    setOutputOverrides(
      Object.fromEntries(
        COMMANDS.map((name): [string, OutputOverride] => [
          `${name}Command`,
          (input) => fake.send(name, input),
        ])
      )
    );
  };

const theirs = (withEventType: boolean) => (): FakeFraudDetector => {
  const fake = new FakeFraudDetector();
  fake.send('CreateVariable', { name: 'v', dataSource: 'EVENT', dataType: 'STRING' });
  fake.send('PutEntityType', { name: 'en' });
  fake.send('PutLabel', { name: 'la' });
  fake.send('PutOutcome', { name: 'o' });
  if (withEventType) fake.send('PutEventType', { name: 'ev', eventVariables: ['v'], labels: ['la'], entityTypes: ['en'] });
  return fake;
};

const MISSING_OUTCOME = ['create-vary', 'update-vary'].map((d) => `${d}:Rules.0.Outcomes.0.Arn`);

export const CASES_FRAUDDETECTOR: TypeCase[] = [
  {
    resourceType: TYPE,
    provider: () => new FraudDetectorDetectorProvider(),
    physicalId: `arn:aws:frauddetector:us-east-1:${ACCOUNT}:detector/d`,
    createOnly: createOnlyOf(TYPE),
    arm: armWith(() => new FakeFraudDetector()),
    updateContext: {
      recordedAttributes: {
        DetectorVersionId: '1',
        'cdkd:FraudDetectorOwned': JSON.stringify({ generation: 1, entities: {}, versions: { 1: null } }),
      },
    },
    exempt: {
      AssociatedModels:
        'a model needs a trained Fraud Detector or SageMaker model, so its removal is not measured; ' +
        'frauddetector-detector-provider.test.ts pins what a version is sent',
    },
    nestedExempt: Object.fromEntries(
      [
        'Rules.Arn',
        'Rules.RuleVersion',
        ...['Rules', 'Rules.Outcomes', 'EventType', ...LISTS.map((l) => `EventType.${l}`)].flatMap(
          (at) => [`${at}.CreatedTime`, `${at}.LastUpdatedTime`]
        ),
      ].map((path) => [path, 'AWS assigns it; no Fraud Detector call takes it'])
    ),
    targets: [],
    bags: [
      {
        name: 'every declared property',
        bag: {
          DetectorId: 'd',
          Description: 'detector',
          DetectorVersionStatus: 'ACTIVE',
          RuleExecutionMode: 'ALL_MATCHED',
          EventType: {
            Name: 'ev',
            Inline: true,
            Description: 'event type',
            Tags: TAG('ev'),
            EventVariables: [
              {
                Name: 'v',
                Inline: true,
                DataSource: 'EVENT',
                DataType: 'STRING',
                DefaultValue: 'x',
                Description: 'variable',
                VariableType: 'FREE_FORM_TEXT',
                Tags: TAG('v'),
              },
            ],
            EntityTypes: [
              { Name: 'en', Inline: true, Description: 'entity type', Tags: TAG('en') },
            ],
            Labels: [{ Name: 'la', Inline: true, Description: 'label', Tags: TAG('la') }],
          },
          Rules: [
            {
              RuleId: 'r',
              DetectorId: 'd',
              Expression: 'true',
              Language: 'DETECTORPL',
              Description: 'rule',
              Tags: TAG('r'),
              Outcomes: [{ Name: 'o', Inline: true, Description: 'outcome', Tags: TAG('o') }],
            },
          ],
          Tags: TAG('d'),
        },
        expectedRemovalThrows: {
          ...REQUIRED('Name', 'Name'),
          ...INLINE_EVENT_TYPE('Name'),
          ...throws(
            ALL,
            TAGGED.flatMap((at) => [`${at}Tags.0.Key`, `${at}Tags.0.Value`]),
            /must be a list of Key and Value pairs/,
            'an incomplete tag is refused before any call'
          ),
          ...throws(
            ['create'],
            ['Rules.0.Outcomes.0.Inline'],
            /ResourceNotFoundException/,
            'an outcome only referenced must exist'
          ),
          ...throws(
            ['update-add'],
            LISTS_0.map((at) => `${at}.Inline`),
            /with Inline: true, and AWS has one/,
            'the entity exists and this detector did not create it'
          ),
        },
        expectedSilent: {
          ...silent(
            [
              'create-vary:DetectorId',
              ...['create', 'create-vary', 'update-add', 'update-remove', 'update-vary'].map(
                (d) => `${d}:Rules.0.DetectorId`
              ),
            ],
            'a rule may only name its own detector: another id is refused, none means this one'
          ),
          ...silent(
            ['create', 'update-add', 'update-remove'].map((d) => `${d}:Rules.0.Language`),
            'DETECTORPL is the only language, and what an absent one means'
          ),
          ...silent(
            ['update-add', 'update-remove'].flatMap((d) =>
              ['DataSource', 'DataType'].map((key) => `${d}:EventType.EventVariables.0.${key}`)
            ),
            'fixed at create; the live value stays'
          ),
          ...silent(
            ['DefaultValue', 'Description', 'VariableType'].map(
              (key) => `update-remove:EventType.EventVariables.0.${key}`
            ),
            'UpdateVariable cannot unset it: kept with a warning, as CloudFormation keeps it (#9003)'
          ),
          ...silent(
            [...LISTS_0, 'Rules.0.Outcomes.0'].map((at) => `update-remove:${at}.Inline`),
            'gives up the ownership of the entity; AWS holds no such flag'
          ),
          ...silent(
            ['create-vary', 'update-vary'].map((d) => `${d}:Rules.0.Outcomes.0.Inline`),
            'an outcome only referenced must exist, so the varied bag is refused'
          ),
        },
      },
      {
        name: 'entities by reference',
        arm: armWith(theirs(false)),
        bag: {
          DetectorId: 'd',
          EventType: {
            Name: 'ev',
            Inline: true,
            EventVariables: [{ Arn: fraudArn('variable/v') }],
            EntityTypes: [{ Arn: fraudArn('entity-type/en') }],
            Labels: [{ Arn: fraudArn('label/la') }],
          },
          Rules: [{ RuleId: 'r', Expression: 'true', Outcomes: [{ Arn: fraudArn('outcome/o') }] }],
        },
        expectedRemovalThrows: { ...REQUIRED('Arn', 'Name'), ...INLINE_EVENT_TYPE('Arn') },
        expectedSilent: silent(MISSING_OUTCOME, 'an outcome only referenced must exist'),
      },
      {
        name: 'an event type by reference',
        arm: armWith(theirs(true)),
        bag: {
          DetectorId: 'd',
          EventType: { Arn: fraudArn('event-type/ev') },
          Rules: [{ RuleId: 'r', Expression: 'true', Outcomes: [{ Arn: fraudArn('outcome/o') }] }],
        },
        expectedRemovalThrows: REQUIRED('Arn', 'Arn'),
        expectedSilent: {
          ...silent(MISSING_OUTCOME, 'an outcome only referenced must exist'),
          'update-vary:EventType.Arn': 'another event type is refused',
        },
      },
    ],
  },
];
