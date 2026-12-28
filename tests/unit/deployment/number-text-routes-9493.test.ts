/** go-to-k/cdkd#9493: the routes that hand a Number parameter's given text to the resolver, and the helpers that compare around its respelling. */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { getLogger } from '../../../src/utils/logger.js';
import { TemplateNoEchoReresolver } from '../../../src/deployment/noecho-delete-reresolution.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import {
  differsOnlyInNumberText,
  numberRespellingsOf,
  numberSpellingReplacementRefusal,
  numberSpellingsOf,
  readsInputs,
  type NumberSpellings,
} from '../../../src/deployment/number-spelling-refusal.js';
import { raiseResolvedCreateOnlyReplacements } from '../../../src/deployment/deploy-engine/update/create-only-moves.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const ALARM = 'AWS::CloudWatch::Alarm';

describe('cdkd import writes a Number parameter as its given text', () => {
  it('resolves Fn::Sub over Default 1.50 as v1.50', async () => {
    const declared = { AlarmName: 'a', AlarmDescription: { 'Fn::Sub': 'v${N}' } };
    const state = {
      version: 18,
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        A: {
          physicalId: 'a',
          resourceType: ALARM,
          properties: declared,
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    await resolveImportedProperties(
      state,
      {
        Parameters: { N: { Type: 'Number', Default: '1.50' } },
        Resources: { A: { Type: ALARM, Properties: declared } },
      } as unknown as CloudFormationTemplate,
      'us-east-1',
      undefined as never,
      getLogger()
    );
    expect(state.resources['A']!.properties['AlarmDescription']).toBe('v1.50');
  });
});

describe('custom resource Delete re-resolution of a NoEcho coordinate', () => {
  const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
  const SECRET = 'noecho-secret-9493';
  const leafFor = async (numberDefault: string) => {
    const t = {
      Parameters: {
        N: { Type: 'Number', Default: numberDefault },
        Secret: { Type: 'String', NoEcho: true, Default: SECRET },
      },
      Resources: {
        Cr: {
          Type: 'Custom::Seed',
          Properties: { ServiceToken: TOKEN, Token: { 'Fn::Sub': 'job-${N}-${Secret}' } },
        },
      },
    } as unknown as CloudFormationTemplate;
    const record: ResourceState = {
      physicalId: 'phys',
      resourceType: 'Custom::Seed',
      properties: { ServiceToken: TOKEN, Token: SECRET_MASK },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['Token']],
    };
    return new TemplateNoEchoReresolver({
      template: t,
      stackName: 'S',
      region: 'us-east-1',
    }).valuesFor('Cr', record);
  };

  it('answers nothing when the given text and the number resolve differently', async () => {
    expect(await leafFor('007')).toBeUndefined();
  });

  it('re-resolves the leaf when the text is its own number', async () => {
    const values = await leafFor('7');
    expect(values?.leaves).toEqual([{ coordinate: ['Token'], value: `job-7-${SECRET}` }]);
  });
});

describe('a replacement only a Number spelling causes', () => {
  const n007 = numberRespellingsOf(new Map([['N', '007']]));
  const spellings = (given: string): NumberSpellings =>
    numberSpellingsOf(new Map([['N', given]]), undefined, ['N', 'P']);

  it.each([
    ['queue-7', 'queue-007'],
    ['q27', 'q2007'],
    ['app-2007', 'app-200007'],
    [Buffer.from('echo 7').toString('base64'), Buffer.from('echo 007').toString('base64')],
  ])('%j -> %j differs only in the spelling of 007', (recorded, desired) => {
    expect(differsOnlyInNumberText(recorded, desired, n007)).toBe(true);
  });

  it('a text that also reads as base64 is compared as sent too', () => {
    const n01 = numberRespellingsOf(new Map([['N', '01']]));
    expect(differsOnlyInNumberText('app1api', 'app01api', n01)).toBe(true);
  });

  it('overlapping occurrences: 010 after a fixed 01', () => {
    const n010 = numberRespellingsOf(new Map([['N', '010']]));
    expect(differsOnlyInNumberText('jobs-0110', 'jobs-01010', n010)).toBe(true);
  });

  it('a base64 text is decoded once: a word inside it is not base64', () => {
    const n01 = numberRespellingsOf(new Map([['N', '01']]));
    const encode = (text: string): string => Buffer.from(text).toString('base64');
    expect(
      differsOnlyInNumberText(encode('systemctl start prod1db'), encode('systemctl start prod01db'), n01)
    ).toBe(true);
  });

  it('a long script compares without exhausting the stack', () => {
    const body = 'echo x\n'.repeat(4000);
    expect(differsOnlyInNumberText(`${body}v7`, `${body}v007`, n007)).toBe(true);
  });

  it('writes only some occurrences: a fixed 2024 beside a given 024', () => {
    const n024 = numberRespellingsOf(new Map([['N', '024']]));
    expect(differsOnlyInNumberText('jobs-2024-v224', 'jobs-2024-v2024', n024)).toBe(true);
  });

  it.each([
    ['queue-7', 'queue-7'],
    ['queue-7', 'queue-8'],
    ['10.0.1.0/24', '10.0.10.0/24'],
    ['logs-01', 'logs-1'],
    ['repo:1.10', 'repo:1.1'],
  ])('%j -> %j is a real change', (recorded, desired) => {
    expect(differsOnlyInNumberText(recorded, desired, n007)).toBe(false);
  });

  it('no respelled Number: never', () => {
    expect(differsOnlyInNumberText('queue-7', 'queue-007', new Map())).toBe(false);
  });

  it('reads only a respelled parameter or another stack, never a literal or a pseudo parameter', () => {
    const names = new Set(['N']);
    expect(readsInputs({ 'Fn::Sub': 'q-${N}' }, names)).toBe(true);
    expect(readsInputs({ 'Fn::Join': ['', [{ Ref: 'N' }]] }, names)).toBe(true);
    expect(readsInputs({ 'Fn::ImportValue': 'x' }, names)).toBe(true);
    expect(readsInputs({ 'Fn::GetAtt': ['Child', 'Outputs.O'] }, names)).toBe(true);
    expect(readsInputs({ 'Fn::Sub': '${AWS::StackName}-jobs-007' }, names)).toBe(false);
    expect(readsInputs({ 'Fn::Sub': 'shard-${P}' }, names)).toBe(false);
    expect(readsInputs({ Ref: 'AWS::Region' }, names)).toBe(false);
    expect(readsInputs('queue-007', names)).toBe(false);
  });

  it('a nested stack reads any of its parameters while its parent hands respellings down', () => {
    const handed = numberSpellingsOf(new Map(), n007, ['T']);
    expect(handed.readers.has('T')).toBe(true);
    expect(numberSpellingsOf(new Map(), undefined, ['T']).readers.size).toBe(0);
  });

  const change = (oldValue: string, newValue: string): ResourceChange =>
    ({
      logicalId: 'Q',
      resourceType: 'AWS::SQS::Queue',
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'QueueName', oldValue, newValue, requiresReplacement: true }],
    }) as ResourceChange;
  const reading = (node: unknown) => ({ Q: { Properties: { QueueName: node } } });

  it('names the resource', () => {
    const refusal = numberSpellingReplacementRefusal(
      'S',
      new Map([['Q', change('queue-7', 'queue-007')]]),
      reading({ 'Fn::Sub': 'queue-${N}' }),
      spellings('007')
    );
    expect(refusal?.message).toMatch(/cdkd refuses to replace Q: QueueName differs/);
  });

  it.each([
    ['a literal edit', 'queue-7', 'queue-007', 'queue-007'],
    ['a String parameter edit', 'shard-01', 'shard-1', { 'Fn::Sub': 'shard-${P}' }],
    ['a pseudo parameter Sub', 'S-jobs-7', 'S-jobs-007', { 'Fn::Sub': '${AWS::StackName}-jobs-007' }],
    ['a real change of N', 'queue-7', 'queue-8', { 'Fn::Sub': 'queue-${N}' }],
  ])('leaves %s to the deploy', (_what, oldValue, newValue, node) => {
    expect(
      numberSpellingReplacementRefusal(
        'S',
        new Map([['Q', change(oldValue, newValue)]]),
        reading(node),
        spellings('007')
      )
    ).toBeUndefined();
  });
});
describe('a create-only value that moves only once resolved, by a Number spelling', () => {
  const decide = async (
    current: string,
    desired: string,
    template: unknown = { 'Fn::Sub': 'queue-${N}-${Up.Arn}' }
  ): Promise<unknown> => {
    const change: ResourceChange = {
      logicalId: 'Q',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      propertyChanges: [],
    };
    const warn = vi.fn();
    await raiseResolvedCreateOnlyReplacements({
      stackName: 'S',
      engine: {
        diffCalculator: new DiffCalculator(),
        logger: { warn, info: vi.fn(), debug: vi.fn() },
        replacementRun: {
          replacedFromInPlaceRow: new Set<string>(),
          numberSpellings: numberSpellingsOf(new Map([['N', '007']]), undefined, ['N']),
        },
        providerRegistry: { hasProvider: () => false },
      } as never,
      logicalId: 'Q',
      resourceType: 'AWS::SQS::Queue',
      template: undefined,
      current: { QueueName: current },
      desired: { QueueName: desired },
      change,
      templateProperties: { QueueName: template },
      judged: () => false,
      approve: async () => true,
      declinedError: () => new Error('declined'),
    });
    return change.propertyChanges?.some((row) => row.requiresReplacement) === true;
  };

  it('is refused, not replaced', async () => {
    await expect(decide('queue-7-arn', 'queue-007-arn')).rejects.toThrow(
      /cdkd refuses to replace Q: QueueName differs/
    );
  });

  it('a real move still replaces', async () => {
    expect(await decide('queue-7-arn', 'queue-8-arn')).toBe(true);
  });

  it('a value not read from the respelled Number still replaces', async () => {
    expect(
      await decide('queue-7-arn', 'queue-007-arn', { 'Fn::Sub': 'queue-007-${Up.Arn}' })
    ).toBe(true);
  });
});
