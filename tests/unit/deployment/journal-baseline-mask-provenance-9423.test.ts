/**
 * go-to-k/cdkd#9423: the rollback journal masks a baseline record at this deploy's NoEcho
 * positions only where the record's own writer positioned NoEcho values or its value holds one this
 * run knows. An old literal name comes back literal, so re-deploying the old template replaces
 * nothing; a value that is, embeds or is part of a NoEcho value stays masked.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback.js';
import { settleParameters } from '../../../src/deployment/deploy-engine/deploy-flow/parameters.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  applyNoEchoPersist,
  noEchoComparisonForTemplate,
} from '../../../src/deployment/deploy-engine/noecho.js';
import { PREVIOUS_NOECHO_VALUE } from '../../../src/deployment/secret-redaction.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const SECRET = 'tok9423secretvalue';
const PREFIX = 'cdkd-x-';

const CASES = [
  { type: 'AWS::SNS::Topic', key: 'TopicName' },
  { type: 'AWS::SQS::Queue', key: 'QueueName' },
] as const;

function newTemplate(type: string, key: string): CloudFormationTemplate {
  return {
    Parameters: { Tok: { Type: 'String', NoEcho: true } },
    Resources: { R: { Type: type, Properties: { [key]: { 'Fn::Sub': `${PREFIX}\${Tok}` } } } },
  } as unknown as CloudFormationTemplate;
}

function oldTemplate(type: string, key: string, name: string): CloudFormationTemplate {
  return {
    Parameters: { Tok: { Type: 'String', NoEcho: true } },
    Resources: { R: { Type: type, Properties: { [key]: name } } },
  } as unknown as CloudFormationTemplate;
}

function engineFor(
  type: string,
  key: string,
  { resolved = true }: { resolved?: boolean } = {}
): DeployEngine {
  const engine = new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { dryRun: false },
    'us-east-1'
  );
  engine.noEchoRun.constructPathTemplate = newTemplate(type, key);
  settleParameters(engine, newTemplate(type, key), { Tok: SECRET });
  if (resolved) {
    engine.secretsRun.perResourceSecrets.set('R', new Map([[SECRET, SECRET]]));
    engine.secretsRun.perResourceResolvedType.set('R', type);
    engine.secretsRun.perResourceTemplateProps.set('R', {
      [key]: { 'Fn::Sub': `${PREFIX}\${Tok}` },
    });
    engine.noEchoRun.noEchoPositionedValues.set('R', [{ coordinate: [key], value: PREFIX + SECRET }]);
    engine.attemptedResolvedProps.set('R', { [key]: PREFIX + SECRET });
  }
  return engine;
}

function journaled(
  engine: DeployEngine,
  type: string,
  previous: Record<string, unknown>,
  marker: { noEchoLeaves?: string[][] } = { noEchoLeaves: [] }
): ResourceState {
  const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
    {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: type,
      physicalId: 'new-copy',
      properties: { [Object.keys(previous)[0]!]: `${PREFIX}${SECRET}` },
      previousState: {
        physicalId: 'old-copy',
        resourceType: type,
        properties: previous,
        attributes: {},
        dependencies: [],
        ...marker,
      },
      oldResourceRetained: true,
    } as unknown as CompletedOperation,
  ]);
  return (op as CompletedOperation).previousState!;
}

async function redeploy(record: ResourceState, template: CloudFormationTemplate) {
  const state = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: { R: record },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  return (await new DiffCalculator().calculateDiff(state, template)).get('R');
}

describe('a journaled baseline keeps its own literal name (go-to-k/cdkd#9423)', () => {
  it.each(CASES)('$type $key: restored literal, re-deploy plans no change', async ({ type, key }) => {
    const name = `${PREFIX}a`;
    const restored = journaled(engineFor(type, key), type, { [key]: name });
    expect(restored.properties?.[key]).toBe(name);
    expect(restored.noEchoLeaves ?? []).not.toContainEqual([key]);
    const change = await redeploy(restored, oldTemplate(type, key, name));
    expect(change?.changeType ?? 'NO_CHANGE').toBe('NO_CHANGE');
    expect(change?.propertyChanges?.some((pc) => pc.requiresReplacement) ?? false).toBe(false);
  });

  it.each(CASES)('$type $key: a value holding the NoEcho value stays masked', ({ type, key }) => {
    for (const value of [
      `${PREFIX}${SECRET}`,
      SECRET,
      `other-${SECRET}-tail`,
      SECRET.slice(2, 12),
    ]) {
      const restored = journaled(engineFor(type, key), type, { [key]: value });
      expect(restored.properties?.[key]).toBe('***');
      expect(restored.noEchoLeaves).toEqual([[key]]);
      expect(JSON.stringify(restored)).not.toContain(value);
    }
  });

  it('a rollback re-adopts the literal record, and re-deploying its template replaces nothing', async () => {
    const [type, key, name] = ['AWS::SNS::Topic', 'TopicName', `${PREFIX}a`];
    const engine = engineFor(type, key);
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'new-copy',
        wasReplaced: true,
        oldResourceRetained: true,
        properties: { [key]: `${PREFIX}${SECRET}` },
        previousState: {
          physicalId: 'old-copy',
          resourceType: type,
          properties: { [key]: name },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    const resources: Record<string, ResourceState> = {
      R: {
        physicalId: 'new-copy',
        resourceType: type,
        properties: { [key]: '***' },
        attributes: {},
        dependencies: [],
        noEchoLeaves: [[key]],
      },
    };
    const remove = vi.fn().mockResolvedValue(undefined);
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    await replayRollback([op as CompletedOperation], resources, 'S', {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update: vi.fn(), create: vi.fn(), delete: remove } }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: () => {},
    });
    expect(remove.mock.calls.map((call) => call[1])).toEqual(['new-copy']);
    expect(resources['R']?.physicalId).toBe('old-copy');
    expect(resources['R']?.properties?.[key]).toBe(name);
    const change = await redeploy(resources['R']!, oldTemplate(type, key, name));
    expect(change?.changeType ?? 'NO_CHANGE').toBe('NO_CHANGE');
  });

  it('cdkd diff against the NoEcho template prints the old side as the placeholder', async () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const restored = journaled(engineFor(type, key), type, { [key]: `${PREFIX}a` });
    const template = newTemplate(type, key);
    const resources = { R: restored };
    const state = {
      version: 19,
      stackName: 'S',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const resolve = (value: unknown): Promise<unknown> =>
      Promise.resolve(
        JSON.parse(JSON.stringify(value), (_k, node: unknown) =>
          node !== null && typeof node === 'object' && 'Fn::Sub' in node ? PREFIX + SECRET : node
        )
      );
    const changes = await new DiffCalculator().calculateDiff(
      state,
      template,
      resolve,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      noEchoComparisonForTemplate(template, {}, { Tok: SECRET }, resources)
    );
    const change = changes.get('R')!.propertyChanges!.find((pc) => pc.path === key)!;
    expect(change.oldValue).toBe(PREVIOUS_NOECHO_VALUE);
    expect(change.newValue).toBe('***');
    expect(change.requiresReplacement).toBe(true);
  });

  it('a value equal to what this run resolved there stays masked, however it was derived', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const derived = Buffer.from(SECRET).toString('base64');
    const engine = engineFor(type, key);
    engine.noEchoRun.noEchoPositionedValues.delete('R');
    engine.attemptedResolvedProps.set('R', { [key]: derived });
    const restored = journaled(engine, type, { [key]: derived });
    expect(restored.properties?.[key]).toBe('***');
    expect(JSON.stringify(restored)).not.toContain(derived);
  });

  it('fails closed when this run sent nothing for the resource', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const engine = engineFor(type, key);
    engine.attemptedResolvedProps.delete('R');
    expect(journaled(engine, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
  });

  it('fails closed when this run resolved the logical id as another type', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const engine = engineFor(type, key);
    engine.secretsRun.perResourceResolvedType.set('R', 'AWS::SQS::Queue');
    expect(journaled(engine, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
  });

  it('tests against the NoEcho values and split pieces the whole run holds', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const piece = 'piece9423only';
    const template = {
      ...newTemplate(type, key),
      Outputs: { P: { Value: { 'Fn::Select': [1, { 'Fn::Split': ['|', { Ref: 'Tok' }] }] } } },
    } as unknown as CloudFormationTemplate;
    for (const value of [`x-${SECRET}-y`, `x-${piece}-y`]) {
      const engine = engineFor(type, key);
      engine.noEchoRun.constructPathTemplate = template;
      settleParameters(engine, template, { Tok: `${SECRET}|${piece}` });
      engine.secretsRun.perResourceSecrets.set('R', new Map());
      const restored = journaled(engine, type, { [key]: value });
      expect(restored.properties?.[key]).toBe('***');
      expect(JSON.stringify(restored)).not.toContain(value);
    }
  });

  it("a value a parent stack passed as NoEcho stays masked", () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const inherited = 'inh9423passedvalue';
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, passedNoEchoParameters: new Set(['Tok']) } as never,
      'us-east-1'
    );
    const template = {
      Parameters: { Tok: { Type: 'String' } },
      Resources: { R: { Type: type, Properties: { [key]: { 'Fn::Sub': `${PREFIX}\${Tok}` } } } },
    } as unknown as CloudFormationTemplate;
    engine.noEchoRun.constructPathTemplate = template;
    settleParameters(engine, template, { Tok: inherited });
    engine.secretsRun.perResourceSecrets.set('R', new Map());
    engine.secretsRun.perResourceResolvedType.set('R', type);
    engine.attemptedResolvedProps.set('R', { [key]: PREFIX + inherited });
    const restored = journaled(engine, type, { [key]: `x-${inherited}-y` });
    expect(restored.properties?.[key]).toBe('***');
    expect(JSON.stringify(restored)).not.toContain(inherited);
    const literal = journaled(engine, type, { [key]: `${PREFIX}a` });
    expect(literal.properties?.[key]).toBe(`${PREFIX}a`);
  });

  it('a piece of a nested Fn::Split stays masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const split = (by: string, of: unknown) => ({ 'Fn::Split': [by, of] });
    const template = {
      ...newTemplate(type, key),
      Outputs: {
        P: { Value: { 'Fn::Select': [0, split(':', { 'Fn::Select': [1, split('|', { Ref: 'Tok' })] })] } },
      },
    } as unknown as CloudFormationTemplate;
    const engine = engineFor(type, key);
    engine.noEchoRun.constructPathTemplate = template;
    settleParameters(engine, template, { Tok: 'alpha9423|bravo9423:charlie9423' });
    engine.secretsRun.perResourceSecrets.set('R', new Map());
    expect(journaled(engine, type, { [key]: 'old-bravo9423' }).properties?.[key]).toBe('***');
  });

  it('a split piece cutting across two list elements stays masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const template = {
      Parameters: { Tok: { Type: 'CommaDelimitedList', NoEcho: true } },
      Resources: { R: { Type: type, Properties: { [key]: { 'Fn::Sub': `${PREFIX}\${Tok}` } } } },
      Outputs: {
        P: { Value: { 'Fn::Select': [0, { 'Fn::Split': ['3,b', { 'Fn::Join': [',', { Ref: 'Tok' }] }] }] } },
      },
    } as unknown as CloudFormationTemplate;
    const engine = engineFor(type, key);
    engine.noEchoRun.constructPathTemplate = template;
    settleParameters(engine, template, { Tok: ['aa9423', 'bb9423'] });
    engine.secretsRun.perResourceSecrets.set('R', new Map());
    expect(journaled(engine, type, { [key]: 'old-aa942' }).properties?.[key]).toBe('***');
  });

  it("a parent stack's secret handed to a nested child stays masked", () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const parent = 'parent9423secret';
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, inheritedSecrets: new Map([[parent, parent]]) } as never,
      'us-east-1'
    );
    const template = newTemplate(type, key);
    engine.noEchoRun.constructPathTemplate = template;
    settleParameters(engine, template, { Tok: SECRET });
    engine.secretsRun.perResourceSecrets.set('R', new Map());
    engine.secretsRun.perResourceResolvedType.set('R', type);
    engine.attemptedResolvedProps.set('R', { [key]: PREFIX + SECRET });
    expect(journaled(engine, type, { [key]: `x-${parent}` }).properties?.[key]).toBe('***');
  });

  it('an attribute named by an expression keeps the position masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const engine = engineFor(type, key);
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true }, Which: { Type: 'String' } },
      Resources: {
        Src: { Type: 'Custom::Src', Properties: {} },
        R: {
          Type: type,
          Properties: {
            [key]: { 'Fn::Join': ['-', [{ Ref: 'Tok' }, { 'Fn::GetAtt': ['Src', { Ref: 'Which' }] }]] },
          },
        },
      },
    } as never;
    expect(journaled(engine, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
  });

  it('an observed value derived from what this run sent keeps a list position masked', () => {
    const type = 'AWS::Test::Thing9423';
    const encoded = Buffer.from(SECRET).toString('base64');
    const engine = engineFor(type, 'Names');
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: {
        R: { Type: type, Properties: { Names: { 'Fn::Split': [',', { 'Fn::Base64': { Ref: 'Tok' } }] } } },
      },
    } as never;
    engine.attemptedResolvedProps.set('R', { Names: [encoded] });
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'p',
        previousState: {
          physicalId: 'p',
          resourceType: type,
          properties: { Names: ['old-public'] },
          observedProperties: { Names: [encoded] },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    expect(JSON.stringify(op)).not.toContain(encoded);
  });

  it('a mask in the observed property keeps the position listed', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const [op] = redactOperationsForJournal(engineFor(type, key).rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'new-copy',
        previousState: {
          physicalId: 'old-copy',
          resourceType: type,
          properties: { [key]: `${PREFIX}a` },
          observedProperties: { [key]: '***' },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    expect((op as CompletedOperation).previousState!.noEchoLeaves).toEqual([[key]]);
  });

  it('an observed list echoing the earlier public elements keeps them public', () => {
    const type = 'AWS::Test::Thing9423';
    const engine = engineFor(type, 'Keys');
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: {
        R: {
          Type: type,
          Properties: {
            Keys: [
              { AttributeName: 'id', KeyType: 'HASH' },
              { AttributeName: { Ref: 'Tok' }, KeyType: 'RANGE' },
            ],
          },
        },
      },
    } as never;
    const earlier = [{ AttributeName: 'id', KeyType: 'HASH' }];
    engine.attemptedResolvedProps.set('R', {
      Keys: [...earlier, { AttributeName: SECRET, KeyType: 'RANGE' }],
    });
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'p',
        previousState: {
          physicalId: 'p',
          resourceType: type,
          properties: { Keys: earlier },
          observedProperties: { Keys: earlier },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    expect((op as CompletedOperation).previousState!.properties).toEqual({ Keys: earlier });
  });

  it('a derived text another property holds still masks an observed copy of what was sent', () => {
    const type = 'AWS::Test::Thing9423';
    const derived = 'xQQ';
    const engine = engineFor(type, 'Password');
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: {
        R: {
          Type: type,
          Properties: {
            Label: 'public',
            Password: {
              'Fn::Join': ['', ['x', { 'Fn::Select': [0, { 'Fn::Split': ['=', { 'Fn::Base64': { Ref: 'Tok' } }] }] }]],
            },
          },
        },
      },
    } as never;
    engine.attemptedResolvedProps.set('R', { Label: 'public', Password: derived });
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'p',
        previousState: {
          physicalId: 'p',
          resourceType: type,
          properties: { Label: derived, Password: 'old' },
          observedProperties: { Password: derived },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    const restored = (op as CompletedOperation).previousState!;
    expect(restored.noEchoLeaves).toEqual([['Password']]);
    expect(restored.observedProperties?.['Password']).toBe('***');
  });

  it('an observed list AWS reordered is tested whole', () => {
    const type = 'AWS::Test::Thing9423';
    const engine = engineFor(type, 'Names');
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: { R: { Type: type, Properties: { Names: ['pub', { Ref: 'Tok' }] } } },
    } as never;
    engine.attemptedResolvedProps.set('R', { Names: ['pub', SECRET] });
    const [op] = redactOperationsForJournal(engine.rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'p',
        previousState: {
          physicalId: 'p',
          resourceType: type,
          properties: { Names: ['pub', 'old-public'] },
          observedProperties: { Names: [SECRET, 'pub'] },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    expect(JSON.stringify(op)).not.toContain(SECRET);
  });

  it('a position a held reference or a NoEcho attribute also fills stays masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const held = engineFor(type, key);
    held.noEchoRun.heldReferences = {
      ...held.noEchoRun.heldReferences,
      texts: new Map([['Tok', '{{resolve:ssm:/p9423}}']]),
    };
    expect(journaled(held, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
    const mixed = engineFor(type, key);
    mixed.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: {
        Src: { Type: 'Custom::Src', Properties: {} },
        R: { Type: type, Properties: { [key]: { 'Fn::Sub': '${Tok}-${Src.Secret}' } } },
      },
    } as never;
    mixed.noEchoRun.noEchoAttributeResources.set('Src', new Set(['Secret']));
    expect(journaled(mixed, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
  });

  it('an observed value holding the NoEcho value keeps the position masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const [op] = redactOperationsForJournal(engineFor(type, key).rollbackDeps(), [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        physicalId: 'new-copy',
        previousState: {
          physicalId: 'old-copy',
          resourceType: type,
          properties: { [key]: `${PREFIX}a` },
          observedProperties: { [key]: `${PREFIX}${SECRET}` },
          attributes: {},
          dependencies: [],
          noEchoLeaves: [],
        },
      } as unknown as CompletedOperation,
    ]);
    const restored = (op as CompletedOperation).previousState!;
    expect(restored.noEchoLeaves).toEqual([[key]]);
    expect(JSON.stringify(restored)).not.toContain(SECRET);
  });

  it.each([
    ['an object holding a secret that JSON escapes', 'q"uo\\te9423', { Doc: 'x-q"uo\\te9423-y' }],
    ['a number spelling the secret', '5432', 5432],
    ['an object keyed by the secret', 'key9423secret', { key9423secret: 'v' }],
    ['a JSON text escaping the secret', 'q"uo9423', JSON.stringify({ k: 'x-q"uo9423' })],
  ])('%s stays masked', (_name, secret, previous) => {
    const type = 'AWS::Test::Thing9423';
    const engine = engineFor(type, 'Doc');
    engine.noEchoRun.constructPathTemplate = {
      Parameters: { Tok: { Type: 'String', NoEcho: true } },
      Resources: { R: { Type: type, Properties: { Doc: { Ref: 'Tok' } } } },
    } as never;
    settleParameters(engine, engine.noEchoRun.constructPathTemplate!, { Tok: secret });
    engine.secretsRun.perResourceSecrets.set('R', new Map());
    engine.attemptedResolvedProps.set('R', { Doc: secret });
    const restored = journaled(engine, type, { Doc: previous });
    expect(JSON.stringify(restored.properties)).not.toMatch(/te9423"|5432|uo9423/);
    expect(restored.noEchoLeaves?.length).toBe(1);
  });

  it('a mask the scrub already wrote stays listed', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const engine = engineFor(type, key);
    const record: ResourceState = {
      physicalId: 'old-copy',
      resourceType: type,
      properties: { [key]: `${PREFIX}a` },
      noEchoLeaves: [],
    };
    const scrubbed = { ...record, properties: { [key]: '***' } };
    const out = applyNoEchoPersist(
      engine.noEchoRun,
      engine.noEchoDeps(),
      'R',
      record,
      scrubbed,
      undefined,
      {},
      undefined,
      true
    );
    expect(out.noEchoLeaves).toEqual([[key]]);
  });

  it('a mask already at the position stays listed', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    expect(journaled(engineFor(type, key), type, { [key]: '***' }).noEchoLeaves).toEqual([[key]]);
  });

  it('a position a NoEcho attribute fills stays masked', () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const engine = engineFor(type, key);
    engine.noEchoRun.constructPathTemplate = {
      Resources: {
        Src: { Type: 'Custom::Src', Properties: {} },
        R: { Type: type, Properties: { [key]: { 'Fn::GetAtt': ['Src', 'Secret'] } } },
      },
    } as never;
    engine.noEchoRun.noEchoAttributeResources.set('Src', new Set(['Secret']));
    expect(journaled(engine, type, { [key]: `${PREFIX}a` }).properties?.[key]).toBe('***');
  });

  it("a bag this run wrote is masked at this run's positions", () => {
    const [type, key] = ['AWS::SNS::Topic', 'TopicName'];
    const bag = markWrittenFromDeployedTemplate({ [key]: `${PREFIX}a` });
    expect(journaled(engineFor(type, key), type, bag).properties?.[key]).toBe('***');
  });

  it.each(CASES)('$type $key: fails closed where provenance is unknown', ({ type, key }) => {
    const name = `${PREFIX}a`;
    // No marker: a record written before positioning, which may hold an older NoEcho value.
    expect(journaled(engineFor(type, key), type, { [key]: name }, {}).properties?.[key]).toBe(
      '***'
    );
    // This run never resolved the resource, so it holds none of its derived secret text.
    expect(
      journaled(engineFor(type, key, { resolved: false }), type, { [key]: name }).properties?.[key]
    ).toBe('***');
  });
});
