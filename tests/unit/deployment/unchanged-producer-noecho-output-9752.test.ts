/**
 * A producer with no resource change and its NoEcho-fed output, through a run of stacks driven by
 * `DeployEngine.deploy` from the records this code writes: route x consumer change (#9752), route x
 * output shape x stacks in the run (#9757), route x own NoEcho value (#9759).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logLines = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  // As the real logger: nothing under `withLogMuted`.
  const push = (...args: unknown[]): void => {
    if (!isLogMuted()) logLines.push(args.map(String).join(' '));
  };
  const fake = {
    setLevel: (): void => {},
    debug: push,
    info: push,
    warn: push,
    error: push,
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
const crossAccount = vi.hoisted(() => ({ read: undefined as undefined | (() => unknown) }));
vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCrossAccountStackState: async () => crossAccount.read!(),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { isLogMuted } from '../../../src/utils/log-mute.js';
import { resolveTemplateOutputs } from '../../../src/analyzer/outputs-diff.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { intactStoredOutput } from '../../../src/deployment/secret-redaction/recorded-secrecy.js';
import { clearRecoverableMaskedOutputs } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const SECRET = 'QZXW-unchanged-producer-9752';
const EXPORT = 'Url9752';

const live = new Map<string, Record<string, unknown>>();
const provider = {
  create: vi.fn((logicalId: string, _type: string, properties: Record<string, unknown>) => {
    const first = `${logicalId}-phys`;
    const renamed = live.has(first) && live.get(first)!['Name'] !== properties['Name'];
    const physicalId = renamed ? `${first}-2` : first;
    live.set(physicalId, properties);
    return Promise.resolve({ physicalId, attributes: {} });
  }),
  update: vi.fn(
    (_id: string, physicalId: string, _type: string, properties: Record<string, unknown>) => {
      live.set(physicalId, properties);
      return Promise.resolve({ physicalId, wasReplaced: false });
    }
  ),
  readCurrentState: vi.fn((physicalId: string) => Promise.resolve(live.get(physicalId))),
  delete: vi.fn(() => Promise.resolve(undefined)),
  getAttribute: vi.fn(),
};
const states = new Map<string, StackState>();
const journal = vi.fn((..._args: unknown[]) => Promise.resolve(undefined));

function engine(options: Partial<ConstructorParameters<typeof DeployEngine>[5]> = {}): DeployEngine {
  return new DeployEngine(
    {
      getState: vi.fn(async (stack: string) => {
        const state = states.get(stack);
        return state === undefined
          ? { state: null, etag: undefined }
          : { state: structuredClone(state), etag: 'e' };
      }),
      listStacks: vi.fn(async () =>
        [...states.keys()].map((stackName) => ({ stackName, region: REGION }))
      ),
      saveState: vi.fn(async (stack: string, _region: string, state: StackState) => {
        states.set(stack, structuredClone(state));
        return 'e';
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(true),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: journal,
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn(async () => undefined),
      getLockInfo: async () => null,
      isLockExpired: () => false,
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, captureObservedState: false, ...options },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

const PRODUCER: CloudFormationTemplate = {
  Parameters: { Token: { Type: 'String', NoEcho: true, Default: SECRET } },
  Resources: {
    Plain: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p', Type: 'String', Value: 'x' } },
  },
  Outputs: {
    Url: {
      Value: { 'Fn::Join': ['', ['https://h?t=', { Ref: 'Token' }]] },
      Export: { Name: EXPORT },
    },
  },
} as unknown as CloudFormationTemplate;

const ROUTES = {
  'Fn::ImportValue': { 'Fn::ImportValue': EXPORT },
  'Fn::GetStackOutput': { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'Url' } },
};

function consumer(read: unknown, description: string, more = false): CloudFormationTemplate {
  const row = (name: string) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Name: name, Type: 'String', Value: read, Description: description },
  });
  return {
    Resources: { Reader: row('/c'), ...(more && { Added: row('/c2') }) },
    Outputs: { Again: { Value: { 'Fn::Join': ['', ['again:', read]] } } },
  } as unknown as CloudFormationTemplate;
}

/** A new process keeps nothing in memory. */
function newRun(): void {
  clearRecoverableMaskedOutputs();
  provider.create.mockClear();
  provider.update.mockClear();
  logLines.length = 0;
}

const sent = (mock: { mock: { calls: unknown[][] } }, at: number): unknown =>
  (mock.mock.calls[0]?.[at] as Record<string, unknown> | undefined)?.['Value'];

describe.each(Object.entries(ROUTES))('%s of an unchanged producer (go-to-k/cdkd#9752)', (_r, read) => {
  beforeEach(async () => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one'));
    expect(states.get('P')!.outputs['Url']).toBe('***');
    newRun();
  });

  it('serves an edited reader the value', async () => {
    await engine().deploy('P', PRODUCER);
    expect(provider.update).not.toHaveBeenCalled();
    await engine().deploy('C', consumer(read, 'two'));
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(sent(provider.update, 3)).toBe(`https://h?t=${SECRET}`);
    expect(JSON.stringify([...states.values()])).not.toContain(SECRET);
    expect(logLines.filter((line) => line.includes(SECRET))).toEqual([]);
  });

  it('serves an added reader the value', async () => {
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one', true));
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('serves a nested stack that reads the value in its parameters', async () => {
    const row = (note: string): CloudFormationTemplate => ({
      Resources: {
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'child', Parameters: { Url: read, Note: note } },
        },
      },
    });
    await engine().deploy('P', PRODUCER);
    await engine().deploy('N', row('one'));
    expect(provider.create.mock.lastCall![2]['Parameters']).toMatchObject({
      Url: `https://h?t=${SECRET}`,
    });
    newRun();
    await engine().deploy('P', PRODUCER);
    await engine().deploy('N', row('two'));
    expect(provider.update.mock.lastCall![3]['Parameters']).toEqual({
      Url: `https://h?t=${SECRET}`,
      Note: 'two',
    });
    expect(JSON.stringify([...states.values()])).not.toContain(SECRET);
  });

  it('sends nothing to an unchanged reader, and saves the same outputs', async () => {
    const before = structuredClone(states.get('C')!.outputs);
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', consumer(read, 'one'));
    expect(provider.update).not.toHaveBeenCalled();
    expect(states.get('C')!.outputs).toEqual(before);
  });

  it('still refuses an edited reader when the producer is not in the run', async () => {
    await expect(engine().deploy('C', consumer(read, 'two'))).rejects.toThrow(
      /holds only as \*\*\*/
    );
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('a dry run warns instead of refusing', async () => {
    await engine({ dryRun: true }).deploy('P', PRODUCER);
    await engine({ dryRun: true }).deploy('C', consumer(read, 'two'));
    expect(logLines.join('\n')).toContain('unless the same run produces the value again');
    expect(provider.update).not.toHaveBeenCalled();
  });
});

const SHAPES: Record<string, { wrap: (read: unknown) => unknown; value: unknown }> = {
  bare: { wrap: (read) => read, value: `https://h?t=${SECRET}` },
  Join: {
    wrap: (read) => ({ 'Fn::Join': ['', ['pre:', read, ':post']] }),
    value: `pre:https://h?t=${SECRET}:post`,
  },
  Sub: {
    wrap: (read) => ({ 'Fn::Sub': ['pre:${V}', { V: read }] }),
    value: `pre:https://h?t=${SECRET}`,
  },
  Base64: {
    wrap: (read) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['pre:', read]] } }),
    value: Buffer.from(`pre:https://h?t=${SECRET}`).toString('base64'),
  },
};
SHAPES['text around Base64'] = {
  wrap: (read) => ({
    'Fn::Join': ['', ['pre: Basic ', { 'Fn::Base64': { 'Fn::Join': ['', ['svc:', read]] } }]],
  }),
  value: `pre: Basic ${Buffer.from(`svc:https://h?t=${SECRET}`).toString('base64')}`,
};
SHAPES['text before a split of it'] = {
  wrap: (read) => ({
    'Fn::Join': ['', ['pre: ', { 'Fn::Select': [0, { 'Fn::Split': ['*', read] }] }]],
  }),
  value: `pre: https://h?t=${SECRET}`,
};
it.each(['Fn::Base64', 'plain'])('a public piece beside the masked read is saved (%s)', async (kind) => {
  states.clear();
  newRun();
  await engine().deploy('P', PRODUCER);
  newRun();
  const read = { 'Fn::ImportValue': EXPORT };
  const masked = kind === 'plain' ? read : { 'Fn::Base64': read };
  const joined = { 'Fn::Join': ['|', ['public', masked]] };
  await engine().deploy('M', {
    Resources: { Own: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'v' } } },
    Outputs: {
      Public: { Value: { 'Fn::Select': [0, { 'Fn::Split': ['|', joined] }] } },
      Masked: { Value: { 'Fn::Select': [1, { 'Fn::Split': ['|', joined] }] } },
    },
  });
  expect(states.get('M')!.outputs).toMatchObject({ Public: 'public', Masked: '***' });
});

const LATER_RUNS: Record<string, string[][]> = {
  'all three': [['P', 'M', 'D']],
  'the middle and the last': [['M', 'D']],
  'the last alone': [['D']],
  'the middle, then the last': [['M'], ['D']],
  'the middle, then all three': [['M'], ['P', 'M', 'D']],
};
const CHAINS = Object.entries(ROUTES).flatMap(([route, read]) =>
  Object.keys(SHAPES).flatMap((shape) =>
    Object.keys(LATER_RUNS).map((runs) => ({ route, read, shape, runs }))
  )
);

describe('an output around another stack\'s NoEcho output (go-to-k/cdkd#9757)', () => {
  it.each(CHAINS)('$route, $shape: $runs', async ({ read, shape, runs }) => {
    const { wrap, value } = SHAPES[shape]!;
    const templates: Record<string, CloudFormationTemplate> = {
      P: PRODUCER,
      M: {
        Resources: {
          Plain: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/m', Type: 'String', Value: 'x' },
          },
        },
        Outputs: { Around: { Value: wrap(read) } },
      } as unknown as CloudFormationTemplate,
      D: {
        Resources: {
          Last: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: '/d',
              Type: 'String',
              Value: { 'Fn::GetStackOutput': { StackName: 'M', OutputName: 'Around' } },
            },
          },
        },
      } as unknown as CloudFormationTemplate,
    };
    states.clear();
    live.clear();
    newRun();
    for (const stack of ['P', 'M', 'D']) await engine().deploy(stack, templates[stack]!);
    expect(live.get('Last-phys')!['Value']).toBe(value);
    expect(states.get('M')!.outputs).toEqual({ Around: '***' });
    for (const run of LATER_RUNS[runs]!) {
      newRun();
      for (const stack of run) await engine().deploy(stack, templates[stack]!);
      expect(provider.update).not.toHaveBeenCalled();
    }
    expect(live.get('Last-phys')!['Value']).toBe(value);
    expect(states.get('M')!.outputs).toEqual({ Around: '***' });

    // What an earlier cdkd left: the text with the mask in it, saved and sent.
    if (shape === 'bare' || !LATER_RUNS[runs]!.at(-1)!.includes('P')) return;
    const damaged = String(value).startsWith('pre:') ? 'pre:***' : 'cHJlOioqKg==';
    states.get('M')!.outputs = { Around: damaged };
    states.get('D')!.resources['Last']!.properties['Value'] = damaged;
    delete states.get('D')!.resources['Last']!.noEchoLeaves;
    newRun();
    for (const stack of ['P', 'M', 'D']) await engine().deploy(stack, templates[stack]!);
    expect(sent(provider.update, 3)).toBe(value);
    expect(states.get('M')!.outputs).toEqual({ Around: '***' });
  });

  it.each([true, false])('the preview compares it as the deploy saves it (mask served: %s)', async (served) => {
    const { outputs } = await resolveTemplateOutputs(
      { Resources: {}, Outputs: { Around: { Value: 'x' } } } as unknown as CloudFormationTemplate,
      async (value) => value,
      undefined,
      undefined,
      undefined,
      {
        secrets: new Map(),
        resolveInto: (_bag, onMaskServed) => async () => {
          const standIn = served ? onMaskServed?.() : undefined;
          return [`pre:${standIn ?? '***'}`, 'plain'];
        },
      }
    );
    expect(outputs['Around']).toEqual([served ? '***' : 'pre:***', 'plain']);
  });

  it('keeps a mask the author wrote in an output that reads a plain value', async () => {
    states.clear();
    newRun();
    const plain = structuredClone(PRODUCER);
    plain.Outputs!['Url']!.Value = 'plain';
    await engine().deploy('P', plain);
    await engine().deploy('M', {
      Resources: PRODUCER.Resources,
      Outputs: {
        Around: { Value: { 'Fn::Join': ['', ['*** ', { 'Fn::ImportValue': EXPORT }]] } },
      },
    } as unknown as CloudFormationTemplate);
    expect(states.get('M')!.outputs).toEqual({ Around: '*** plain' });
  });
});

describe.each(Object.entries(ROUTES))(
  '%s beside a NoEcho parameter of the reading stack (go-to-k/cdkd#9759)',
  (_r, read) => {
    const reader = (own: string): CloudFormationTemplate =>
      ({
        Parameters: { Own: { Type: 'String', NoEcho: true, Default: own } },
        Resources: {
          Both: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: '/b', Type: 'String', Value: read, Description: { Ref: 'Own' } },
          },
        },
      }) as unknown as CloudFormationTemplate;
    beforeEach(async () => {
      states.clear();
      live.clear();
      newRun();
      await engine().deploy('P', PRODUCER);
      await engine().deploy('C', reader('own-value-9759'));
      newRun();
    });

    it.each([[['P', 'C']], [['C']]])('unchanged, run of %j: nothing is sent', async (run) => {
      if (run.includes('P')) await engine().deploy('P', PRODUCER);
      await engine().deploy('C', reader('own-value-9759'));
      expect(provider.update).not.toHaveBeenCalled();
    });

    it('unchanged, with the read in a create-only property: nothing is sent', async () => {
      const named = {
        Parameters: { Own: { Type: 'String', NoEcho: true, Default: 'own-value-9759' } },
        Resources: {
          Named: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: read, Type: 'String', Value: 'v', Description: { Ref: 'Own' } },
          },
        },
      } as unknown as CloudFormationTemplate;
      await engine().deploy('P', PRODUCER);
      await engine().deploy('N', named);
      newRun();
      await engine().deploy('P', PRODUCER);
      await engine().deploy('N', named);
      expect(provider.update).not.toHaveBeenCalled();
    });

    it('its own value changed: both values are sent, once', async () => {
      await engine().deploy('P', PRODUCER);
      await engine().deploy('C', reader('own-moved-9759'));
      expect(provider.update).toHaveBeenCalledTimes(1);
      expect(live.get('Both-phys')).toMatchObject({
        Value: `https://h?t=${SECRET}`,
        Description: 'own-moved-9759',
      });
      expect(JSON.stringify([...states.values()])).not.toContain('own-moved-9759');
      expect(logLines.filter((line) => /own-moved-9759|QZXW/.test(line))).toEqual([]);
    });

    it('its own value changed without the producer in the run: refused, nothing sent', async () => {
      await expect(engine().deploy('C', reader('own-moved-9759'))).rejects.toThrow();
      expect(provider.update).not.toHaveBeenCalled();
    });
  }
);

describe('resolving an output twice', () => {
  const read = { 'Fn::ImportValue': EXPORT };
  const middle = (value: unknown): CloudFormationTemplate => ({
    Resources: {
      Own: { Type: 'AWS::Example::Widget', Properties: { Value: 'v' } },
    },
    Outputs: { Out: { Value: value } },
  });
  beforeEach(async () => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    newRun();
  });

  it('prints each line once and no stand-in', async () => {
    const unknown = { 'Fn::GetAtt': ['Own', 'Nonexistent'] };
    const once = await engine().deploy('One', middle({ 'Fn::Join': ['-', ['a', unknown]] }));
    const lines = logLines.filter((line) => line.includes('Nonexistent')).length;
    expect(lines).toBeGreaterThan(0);
    expect(once.attributeFallbackCount).toBeGreaterThan(0);
    logLines.length = 0;
    const result = await engine().deploy(
      'Two',
      middle({ 'Fn::Join': ['-', [read, unknown]] })
    );
    expect(result.attributeFallbackCount).toBe(once.attributeFallbackCount);
    expect(logLines.filter((line) => line.includes('Nonexistent'))).toHaveLength(lines);
    expect(logLines.filter((line) => /[\u{E000}-\u{E002}]/u.test(line))).toEqual([]);
    expect(states.get('Two')!.outputs).toEqual({ Out: '***' });
  });

  it.each([
    ['v2-***', undefined],
    [Buffer.from('v2-***').toString('base64'), undefined],
    ['***', '***'],
    ['v2-plain', 'v2-plain'],
  ])('a stored %s is kept for a held version as %s', (stored, kept) => {
    expect(intactStoredOutput(stored)).toBe(kept);
  });

  it('keeps a public piece split on a character of ordinary text', async () => {
    const joined = { 'Fn::Join': ['-', [read, 'public']] };
    await engine().deploy('M', middle({ 'Fn::Select': [1, { 'Fn::Split': ['-', joined] }] }));
    expect(states.get('M')!.outputs).toEqual({ Out: 'public' });
  });
});

describe('a piece of another stack\'s NoEcho output', () => {
  const piece = (description: string): CloudFormationTemplate =>
    consumer(
      { 'Fn::Select': [1, { 'Fn::Split': ['?t=', { 'Fn::ImportValue': EXPORT }] }] },
      description
    );
  it.each(['one', 'two'])('is sent to a reader deployed again (description: %s)', async (text) => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', piece('one'));
    expect(live.get('Reader-phys')!['Value']).toBe(SECRET);
    newRun();
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', piece(text));
    expect(live.get('Reader-phys')).toMatchObject({ Value: SECRET, Description: text });
    expect(JSON.stringify([...states.values()])).not.toContain(SECRET);
  });
});

describe('a create-only property of the reader', () => {
  const PLAIN = 'Plain9752';
  const producer = structuredClone(PRODUCER);
  producer.Outputs!['Plain'] = { Value: '/plain', Export: { Name: PLAIN } } as never;
  const url = { 'Fn::ImportValue': EXPORT };
  const reader = (name: unknown, own: string, description: unknown): CloudFormationTemplate =>
    ({
      Parameters: { Own: { Type: 'String', NoEcho: true, Default: own } },
      Resources: {
        Reader: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: name, Type: 'String', Value: url, Description: description },
        },
      },
    }) as unknown as CloudFormationTemplate;
  const first = async (template: CloudFormationTemplate): Promise<void> => {
    states.clear();
    live.clear();
    newRun();
    await engine().deploy('P', producer);
    await engine().deploy('C', template);
    newRun();
    await engine().deploy('P', producer);
  };

  it('a plain read there does not refuse the edited reader', async () => {
    const name = { 'Fn::ImportValue': PLAIN };
    await first(reader(name, 'own', 'one'));
    await engine().deploy('C', reader(name, 'own', 'two'));
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(sent(provider.update, 3)).toBe(`https://h?t=${SECRET}`);
  });

  it.each([
    ['plain', { 'Fn::ImportValue': PLAIN }],
    ['masked', url],
  ])('a reader recreated through another route gets the value (%s name)', async (_kind, name) => {
    const template = reader(name, 'own', 'one');
    await first(template);
    await engine({
      forceStatefulRecreation: true,
      recreateTargets: {
        stackName: 'C',
        viaCcApi: new Set(['Reader']),
        viaSdkProvider: new Set(),
      },
    })
      .deploy('C', template)
      // The mock hands back the old copy for an unchanged name; only what is sent matters here.
      .catch(() => undefined);
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
  });

  it('a masked read there refuses an update its own NoEcho value needs', async () => {
    await first(reader(url, '/own-old-9759', { Ref: 'Own' }));
    await expect(
      engine().deploy('C', reader(url, '/own-new-9759', { Ref: 'Own' }))
    ).rejects.toThrow();
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.create.mock.calls.filter(([id]) => id === 'Reader')).toEqual([]);
  });

  it('a masked read there in an untaken branch does not refuse the edited reader', async () => {
    const name = { 'Fn::If': ['Never', url, '/literal'] };
    const conditional = (description: string): CloudFormationTemplate => ({
      ...reader(name, 'own', description),
      Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
    });
    await first(conditional('one'));
    await engine().deploy('C', conditional('two'));
    expect(sent(provider.update, 3)).toBe(`https://h?t=${SECRET}`);
  });

  it('a reader whose Type changes is created with the value', async () => {
    await first({
      Resources: { Reader: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } },
    });
    await engine({ forceStatefulRecreation: true })
      .deploy('C', reader(url, 'own', 'one'))
      // The mock hands back one id for both types; only what is sent matters here.
      .catch(() => undefined);
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
  });

  it('an edited reader recreated through another route is not refused', async () => {
    await first(reader(url, 'own', 'one'));
    await engine({
      forceStatefulRecreation: true,
      recreateTargets: {
        stackName: 'C',
        viaCcApi: new Set(['Reader']),
        viaSdkProvider: new Set(),
      },
    })
      .deploy('C', reader(url, 'own', 'two'))
      .catch(() => undefined);
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
  });

  it('its own changed NoEcho value: the replacement is asked for once', async () => {
    const asked: unknown[] = [];
    await first(reader({ Ref: 'Own' }, '/own-old-9759', { Ref: 'Own' }));
    await engine({
      requireApproval: 'destructive',
      forceStatefulRecreation: true,
      approveDeployment: async (question) => {
        asked.push(question);
        return true;
      },
    }).deploy('C', reader({ Ref: 'Own' }, '/own-new-9759', { Ref: 'Own' }));
    expect(asked).toHaveLength(1);
    expect(sent(provider.create, 2)).toBe(`https://h?t=${SECRET}`);
  });

  it('a failed read of it journals no attempt that holds the mask', async () => {
    await first(reader({ Ref: 'Own' }, '/own-old-9759', { Ref: 'Own' }));
    provider.readCurrentState.mockRejectedValueOnce(new Error('denied'));
    journal.mockClear();
    await expect(
      engine().deploy('C', reader({ Ref: 'Own' }, '/own-new-9759', { Ref: 'Own' }))
    ).rejects.toThrow();
    expect(provider.update).not.toHaveBeenCalled();
    expect(JSON.stringify(journal.mock.calls)).not.toContain('attemptedProperties');
  });
});

describe('reads no run can settle', () => {
  it('a create-only property of an edited reader stays refused', async () => {
    states.clear();
    newRun();
    const named = (description: string): CloudFormationTemplate =>
      ({
        Resources: {
          Reader: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: { 'Fn::ImportValue': EXPORT },
              Type: 'String',
              Value: 'v',
              Description: description,
            },
          },
        },
      }) as unknown as CloudFormationTemplate;
    await engine().deploy('P', PRODUCER);
    await engine().deploy('C', named('one'));
    newRun();
    await engine().deploy('P', PRODUCER);
    await expect(engine().deploy('C', named('two'))).rejects.toThrow(/holds only as \*\*\*/);
    expect(provider.update).not.toHaveBeenCalled();
  });

  it.each([true, false])('a read through a role is refused (dry run: %s)', async (dryRun) => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    crossAccount.read = () => ({ state: states.get('P'), etag: 'e' });
    const read = {
      'Fn::GetStackOutput': {
        StackName: 'P',
        OutputName: 'Url',
        RoleArn: 'arn:aws:iam::123456789012:role/Read',
      },
    };
    await expect(engine({ dryRun }).deploy('C', consumer(read, 'one'))).rejects.toThrow(
      /holds only as \*\*\*/
    );
  });

  it('a masked output of a nested stack the run does not touch is refused in a dry run', async () => {
    const child = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: 'child' },
    };
    const row = (more: object): CloudFormationTemplate =>
      ({ Resources: { Child: child, ...more } }) as unknown as CloudFormationTemplate;
    states.clear();
    newRun();
    await engine().deploy('N', row({}));
    states.get('N')!.resources['Child']!.attributes = { 'Outputs.Key': '***' };
    const added = {
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Child', 'Outputs.Key'] } },
    };
    await expect(engine({ dryRun: true }).deploy('N', row({ Added: added }))).rejects.toThrow(
      /nested stack output/
    );
  });

  it('the plan-only run of a nested child refuses, so its parent does not start', async () => {
    states.clear();
    newRun();
    await engine().deploy('P', PRODUCER);
    newRun();
    await expect(
      engine({ dryRun: true, onOutputsPlanned: () => {} }).deploy(
        'C',
        consumer(ROUTES['Fn::ImportValue'], 'one')
      )
    ).rejects.toThrow(/holds only as \*\*\*/);
  });
});
