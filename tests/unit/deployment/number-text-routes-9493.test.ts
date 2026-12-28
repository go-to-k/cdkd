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
  readsInputs,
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
  it.each([
    ['v1.5', 'v1.50'],
    ['x7y', 'x007y'],
    ['id-42', 'id-0000000000000042'],
    [Buffer.from('echo 1.5').toString('base64'), Buffer.from('echo 1.50').toString('base64')],
  ])('%j -> %j differs only in number text', (recorded, desired) => {
    expect(differsOnlyInNumberText(recorded, desired)).toBe(true);
  });

  it.each([
    ['v1.5', 'v1.5'],
    ['v1.10', 'v1.2'],
    ['queue-7', 'queue-8'],
    ['q27', 'q2007'],
  ])('%j -> %j does not, without the given text', (recorded, desired) => {
    expect(differsOnlyInNumberText(recorded, desired)).toBe(false);
  });

  it('a number beside other digits is read through the given text', () => {
    const respellings = numberRespellingsOf(new Map([['N', '007']]));
    expect(differsOnlyInNumberText('q27', 'q2007', respellings)).toBe(true);
    expect(differsOnlyInNumberText('app-2007', 'app-200007', respellings)).toBe(true);
  });

  it('reads inputs only from a parameter or another stack, never a literal', () => {
    expect(readsInputs({ 'Fn::Sub': 'q-${N}' })).toBe(true);
    expect(readsInputs({ Ref: 'N' })).toBe(true);
    expect(readsInputs({ 'Fn::ImportValue': 'x' })).toBe(true);
    expect(readsInputs({ 'Fn::GetAtt': ['Child', 'Outputs.O'] })).toBe(true);
    expect(readsInputs({ Ref: 'AWS::Region' })).toBe(false);
    expect(readsInputs('queue-007')).toBe(false);
  });

  it('names the resource, and leaves a literal edit to the deploy', () => {
    const change = (newValue: string): ResourceChange =>
      ({
        logicalId: 'Q',
        resourceType: 'AWS::SQS::Queue',
        changeType: 'UPDATE',
        propertyChanges: [{ path: 'QueueName', oldValue: 'queue-7', newValue, requiresReplacement: true }],
      }) as ResourceChange;
    const reading = { Q: { Properties: { QueueName: { 'Fn::Sub': 'queue-${N}' } } } };
    const refusal = numberSpellingReplacementRefusal('S', new Map([['Q', change('queue-007')]]), reading);
    expect(refusal?.message).toMatch(/cdkd refuses to replace Q: QueueName differs/);
    expect(
      numberSpellingReplacementRefusal('S', new Map([['Q', change('queue-007')]]), {
        Q: { Properties: { QueueName: 'queue-007' } },
      })
    ).toBeUndefined();
    expect(
      numberSpellingReplacementRefusal('S', new Map([['Q', change('queue-8')]]), reading)
    ).toBeUndefined();
  });
});

describe('a create-only value that moves only once resolved, by a Number spelling', () => {
  const decide = async (current: string, desired: string): Promise<unknown> => {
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
        replacementRun: { replacedFromInPlaceRow: new Set<string>() },
        providerRegistry: { hasProvider: () => false },
      } as never,
      logicalId: 'Q',
      resourceType: 'AWS::SQS::Queue',
      template: undefined,
      current: { QueueName: current },
      desired: { QueueName: desired },
      change,
      templateProperties: { QueueName: { 'Fn::Sub': 'queue-${N}-${Up.Arn}' } },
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
});
