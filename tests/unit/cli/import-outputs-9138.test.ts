/**
 * go-to-k/cdkd#9138: `cdkd import` records the stack's Outputs through the deploy engine's outputs
 * pass. These cases cover the arms the parity test does not: a selective import over a stored bag,
 * the fail-closed unknown export set, and the exports-index write after the save.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(
    importOriginal
  )
);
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

const SECRET_ID = 'outputs-9138-secret';
const PASSWORD = 'outputs-9138-plaintext-password';
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { SecretId?: string } }): Promise<unknown> {
      if (command.input?.SecretId !== SECRET_ID) throw new Error('unexpected secret id');
      return { SecretString: JSON.stringify({ password: PASSWORD }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

const { recordImportedOutputs } = await import('../../../src/cli/commands/import/outputs.js');

const REGION = 'us-east-1';
const warn = vi.fn();
const updateForStack = vi.fn();

function record(extra: Partial<StackState> = {}): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Prod',
    region: REGION,
    resources: {
      Queue: {
        physicalId: 'https://sqs/q',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: { Arn: 'arn:aws:sqs:us-east-1:123456789012:q' },
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
    ...extra,
  };
}

function template(outputs: CloudFormationTemplate['Outputs'], parameters?: object): CloudFormationTemplate {
  return {
    ...(parameters && { Parameters: parameters }),
    Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
    Outputs: outputs,
  } as CloudFormationTemplate;
}

function deps(store = true) {
  return {
    stateBackend: {
      listStacks: vi.fn(async () => []),
      getState: vi.fn(async () => null),
    } as never,
    lockManager: {} as never,
    providerRegistry: { getProviderFor: vi.fn() } as never,
    exportIndexStore: store ? ({ updateForStack } as never) : undefined,
    logger: { warn, debug: vi.fn() },
  };
}

beforeEach(() => {
  warn.mockReset();
  updateForStack.mockReset();
  updateForStack.mockResolvedValue(undefined);
});

describe('recordImportedOutputs (#9138)', () => {
  it('writes the outputs and export set, and publishes the exports only after the save', async () => {
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' } } }),
      state,
      null
    );
    expect(state.outputs).toEqual({ Url: 'https://sqs/q', 'Prod:Url': 'https://sqs/q' });
    expect(state.exportNames).toEqual(['Prod:Url']);
    expect(updateForStack).not.toHaveBeenCalled();
    await pass.publish(state);
    expect(updateForStack).toHaveBeenCalledTimes(1);
    expect(updateForStack.mock.calls[0]!.slice(0, 3)).toEqual([
      'Prod',
      REGION,
      { 'Prod:Url': 'https://sqs/q' },
    ]);
  });

  it.each([
    ['keeps', '1', '1'],
    ['moves', '2', '3'],
  ])('%s an exported version that a rollback left at %s', async (_name, stored, expected) => {
    const outputs = { V: stored, 'Prod:V': stored };
    const state = record({
      outputs,
      exportNames: ['Prod:V'],
      resources: {
        Lt: {
          physicalId: 'lt-1',
          resourceType: 'AWS::EC2::LaunchTemplate',
          properties: {},
          attributes: { LatestVersionNumber: '3' },
          sameContentVersions: { LatestVersionNumber: { current: '3', earlier: ['1'] } },
          dependencies: [],
        },
      },
    });
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Resources: { Lt: { Type: 'AWS::EC2::LaunchTemplate', Properties: {} } },
        Outputs: {
          V: { Value: { 'Fn::GetAtt': ['Lt', 'LatestVersionNumber'] }, Export: { Name: 'Prod:V' } },
        },
      } as CloudFormationTemplate,
      state,
      structuredClone(state)
    );
    expect(state.outputs).toEqual({ V: expected, 'Prod:V': expected });
    await pass.publish(state);
    expect(updateForStack.mock.calls[0]![2]).toEqual({ 'Prod:V': expected });
  });

  it('never writes a secret output value in plaintext, to state or the index', async () => {
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({
        Pw: {
          Value: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`,
          Export: { Name: 'Prod:Pw' },
        },
      }),
      state,
      null
    );
    await pass.publish(state);
    expect(JSON.stringify(state)).not.toContain(PASSWORD);
    expect(JSON.stringify(updateForStack.mock.calls)).not.toContain(PASSWORD);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PASSWORD);
  });

  it('leaves the export set unknown when the outputs pass cannot run', async () => {
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Url: { Value: { Ref: 'Unbound' }, Export: { Name: 'Prod:Url' } } },
        { Unbound: { Type: 'String' } }
      ),
      state,
      null
    );
    expect('exportNames' in state).toBe(false);
    expect(state.outputs).toEqual({});
    await pass.publish(state);
    expect(updateForStack).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('checks for consumers first'));
  });

  it('keeps the resolved export set when another declared export does not resolve', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({
        Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' } },
        Gone: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'Prod:Gone' } },
      }),
      state,
      null
    );
    expect(state.outputs['Prod:Url']).toBe('https://sqs/q');
    // A non-empty bag keeps the resolved set: an absent one would read every key as an export.
    expect(state.exportNames).toEqual(['Prod:Url']);
  });

  it('leaves the export set unknown when the only declared export does not resolve', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Gone: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'Prod:Gone' } } }),
      state,
      null
    );
    expect(state.outputs).toEqual({});
    expect('exportNames' in state).toBe(false);
  });

  it('keeps a stored output the pass did not resolve, and one the template no longer produces', async () => {
    const existing = record({
      outputs: { Gone: 'stored-gone', 'Prod:Gone': 'stored-gone', Old: 'old', 'Prod:Old': 'old' },
      exportNames: ['Prod:Gone', 'Prod:Old'],
    });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({
        Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' } },
        Gone: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'Prod:Gone' } },
      }),
      state,
      existing
    );
    expect(state.outputs).toEqual({
      Url: 'https://sqs/q',
      'Prod:Url': 'https://sqs/q',
      Gone: 'stored-gone',
      'Prod:Gone': 'stored-gone',
      Old: 'old',
      'Prod:Old': 'old',
    });
    expect([...(state.exportNames ?? [])].sort()).toEqual(['Prod:Gone', 'Prod:Old', 'Prod:Url']);
  });

  it('keeps the stored bag whole when carrying it beside a fresh secret would mix generations', async () => {
    const provenance = { Old: { '{{resolve:ssm:/p}}': { region: 'us-west-2' } } };
    const existing = record({
      outputs: { Old: 'old', 'Prod:Old': 'old' },
      exportNames: ['Prod:Old'],
      outputReferenceProvenance: provenance,
    });
    const state = record({ outputReferenceProvenance: provenance });
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Pw: { Value: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}` } }),
      state,
      existing
    );
    expect(state.outputs).toEqual({ Old: 'old', 'Prod:Old': 'old' });
    expect(state.exportNames).toEqual(['Prod:Old']);
    // The kept bag is the stored one, so its provenance stays with it.
    expect(state.outputReferenceProvenance).toEqual(provenance);
  });

  it('keeps the carried outputs and export set when the pass cannot run over a stored record', async () => {
    const state = record({ outputs: { Url: 'stored', 'Prod:Url': 'stored' }, exportNames: ['Prod:Url'] });
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Url: { Value: { Ref: 'Unbound' }, Export: { Name: 'Prod:Url' } } },
        { Unbound: { Type: 'String' } }
      ),
      state,
      record({ outputs: { Url: 'stored', 'Prod:Url': 'stored' }, exportNames: ['Prod:Url'] })
    );
    expect(state.outputs).toEqual({ Url: 'stored', 'Prod:Url': 'stored' });
    expect(state.exportNames).toEqual(['Prod:Url']);
  });

  it('drops a known-empty export set when the pass cannot run over an empty stored bag', async () => {
    const state = record({ exportNames: [] });
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Url: { Value: { Ref: 'Unbound' } } }, { Unbound: { Type: 'String' } }),
      state,
      record({ exportNames: [] })
    );
    expect('exportNames' in state).toBe(false);
  });

  it('leaves the export set unknown when the only export is suppressed by a parameter condition', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Parameters: { Stage: { Type: 'String', Default: 'dev' } },
        Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
        Outputs: { Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' }, Condition: 'IsProd' } },
      } as unknown as CloudFormationTemplate,
      state,
      null
    );
    expect(state.outputs).toEqual({});
    expect('exportNames' in state).toBe(false);
  });

  it('records a known-empty set when the suppressing condition reads no parameter', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
        Outputs: { Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' }, Condition: 'Never' } },
      } as unknown as CloudFormationTemplate,
      state,
      null
    );
    expect(state.exportNames).toEqual([]);
  });

  it('runs over a Conditions section CloudFormation refuses, as before (#9391)', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Conditions: {
          Never: { 'Fn::Equals': ['a', 'b'] },
          Junk: { 'Fn::Equals': [{ 'Fn::If': ['Never', 'a', 'b'] }, 'b'] },
        },
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
        Outputs: { Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' }, Condition: 'Never' } },
      } as unknown as CloudFormationTemplate,
      state,
      null
    );
    expect(state.exportNames).toEqual([]);
  });

  it('leaves the export set unknown when the deployed template still declares an export the code dropped', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({}),
      state,
      null,
      template({ Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' } } })
    );
    expect('exportNames' in state).toBe(false);
  });

  it('does not carry a stored export alias whose name now holds a NoEcho value', async () => {
    const existing = record({
      outputs: { 'exp-noecho-9138-value': 'stored' },
      exportNames: ['exp-noecho-9138-value'],
    });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Url: { Value: { Ref: 'Queue' } } },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      state,
      existing
    );
    expect(Object.hasOwn(state.outputs, 'exp-noecho-9138-value')).toBe(false);
    expect(state.exportNames).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('noecho-9138-value');
    // The stack exported before and exports nothing now: the index entry is retired.
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Url: { Value: { Ref: 'Queue' } } },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      record(),
      existing
    );
    await pass.publish(state);
    expect(updateForStack).toHaveBeenCalledTimes(1);
    expect(updateForStack.mock.calls[0]![2]).toEqual({});
  });

  it('records the skipped outputs of the pass', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Gone: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } } }),
      state,
      null
    );
    expect(Object.keys(state.skippedOutputs ?? {})).toEqual(['Gone']);
  });

  it('publishes the recorded export set, not the saved record\'s, and carried exports too', async () => {
    const existing = record({ outputs: { Url: 'old', 'Prod:Url': 'old' }, exportNames: ['Prod:Url'] });
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Plain: { Value: { Ref: 'Queue' } } }),
      state,
      existing
    );
    await pass.publish({ ...state, exportNames: undefined } as unknown as StackState);
    expect(updateForStack).toHaveBeenCalledTimes(1);
    expect(updateForStack.mock.calls[0]![2]).toEqual({ 'Prod:Url': 'old' });
  });

  it('publishes nothing when the export set is unknown', async () => {
    const state = record({ exportNames: [] });
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Url: { Value: { Ref: 'Unbound' } } }, { Unbound: { Type: 'String' } }),
      state,
      record({ exportNames: [] })
    );
    expect('exportNames' in state).toBe(false);
    await pass.publish(state);
    expect(updateForStack).not.toHaveBeenCalled();
  });

  it('carries a legacy record\'s stored keys as its exports, never a fresh plain output', async () => {
    const legacy = record({ outputs: { Old: 'old' } });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Shared: { Value: { Ref: 'Queue' } } }),
      state,
      legacy
    );
    expect(state.outputs).toEqual({ Shared: 'https://sqs/q', Old: 'old' });
    expect(state.exportNames).toEqual(['Old']);
  });

  it('leaves the export set unknown when the suppressing condition reads a parameter through Fn::Sub', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Parameters: { Stage: { Type: 'String', Default: 'dev' } },
        Conditions: { IsProd: { 'Fn::Equals': [{ 'Fn::Sub': '${Stage}' }, 'prod'] } },
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
        Outputs: { Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' }, Condition: 'IsProd' } },
      } as unknown as CloudFormationTemplate,
      state,
      null
    );
    expect('exportNames' in state).toBe(false);
  });

  it('records a cross-stack read only the outputs pass makes', async () => {
    const state = record();
    const d = deps(false);
    (d.stateBackend as unknown as { listStacks: unknown; getState: unknown }).listStacks = vi.fn(
      async () => [{ stackName: 'Up', region: REGION }]
    );
    (d.stateBackend as unknown as { getState: unknown }).getState = vi.fn(async (name: string) =>
      name === 'Up'
        ? {
            state: {
              ...record(),
              stackName: 'Up',
              outputs: { 'Up:V': 'up-value' },
              exportNames: ['Up:V'],
            },
            etag: 'u',
          }
        : null
    );
    await recordImportedOutputs(
      d,
      'Prod',
      REGION,
      template({ Re: { Value: { 'Fn::ImportValue': 'Up:V' } } }),
      state,
      null
    );
    expect(state.outputs['Re']).toBe('up-value');
    expect(state.imports).toEqual([{ exportName: 'Up:V', sourceStack: 'Up', sourceRegion: REGION }]);
  });

  it('keeps the stored export set when the merge keeps the whole stored bag', async () => {
    const existing = record({ outputs: { Url: 'stored', 'Prod:Url': 'stored' }, exportNames: ['Prod:Url'] });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({
        Url: {
          Value: { 'Fn::GetAtt': ['Missing', 'Arn'] },
          Export: { Name: { 'Fn::Sub': '${AWS::StackName}:Url' } as unknown as string },
        },
      }),
      state,
      existing
    );
    expect(state.outputs).toEqual({ Url: 'stored', 'Prod:Url': 'stored' });
    expect(state.exportNames).toEqual(['Prod:Url']);
  });

  it('drops a stored provenance a merged bag no longer carries', async () => {
    const provenance = { Old: { '{{resolve:ssm:/p}}': { region: 'us-west-2' } } };
    const existing = record({ outputs: { Old: 'old' }, exportNames: [], outputReferenceProvenance: provenance });
    const state = record({ outputReferenceProvenance: provenance });
    await recordImportedOutputs(deps(), 'Prod', REGION, template({ Url: { Value: { Ref: 'Queue' } } }), state, existing);
    expect(state.outputs).toEqual({ Url: 'https://sqs/q', Old: 'old' });
    expect('outputReferenceProvenance' in state).toBe(false);
  });

  it('follows a condition that reads a parameter through another condition', async () => {
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      {
        Parameters: { Stage: { Type: 'String', Default: 'dev' } },
        Conditions: {
          IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
          Wrapped: { 'Fn::And': [{ Condition: 'IsProd' }, { 'Fn::Equals': ['a', 'a'] }] },
        },
        Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
        Outputs: { Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' }, Condition: 'Wrapped' } },
      } as unknown as CloudFormationTemplate,
      state,
      null
    );
    expect('exportNames' in state).toBe(false);
  });

  it('masks a legacy nested row\'s plaintext output before the pass reads it', async () => {
    const reference = `pre-{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-9138-row-'));
    const childPath = join(dir, 'Row.nested.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String' } },
        Resources: {},
        Outputs: { K: { Value: { Ref: 'P' } }, S: { Value: 'safe-literal' } },
      })
    );
    try {
      const state = record({
        resources: {
          Row: {
            physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/Prod-Row/1',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: { TemplateURL: 'https://t', Parameters: { P: reference } },
            attributes: { 'Outputs.K': 'legacy-plaintext-9138', 'Outputs.S': 'safe-literal' },
            dependencies: [],
          },
        },
      });
      await recordImportedOutputs(
        deps(),
        'Prod',
        REGION,
        {
          Resources: {
            Row: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'https://t', Parameters: { P: reference } },
            },
          },
          Outputs: {
            Leak: { Value: { 'Fn::GetAtt': ['Row', 'Outputs.K'] } },
            Safe: { Value: { 'Fn::GetAtt': ['Row', 'Outputs.S'] } },
          },
        } as unknown as CloudFormationTemplate,
        state,
        null,
        undefined,
        { Row: childPath }
      );
      // The loader lets the mask run instead of refusing, so the safe sibling still resolves.
      expect(state.outputs['Safe']).toBe('safe-literal');
      expect(JSON.stringify(state)).not.toContain('legacy-plaintext-9138');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a legacy record\'s failed stored output as an export', async () => {
    const legacy = record({ outputs: { Old: 'old' } });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Old: { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } } }),
      state,
      legacy
    );
    expect(state.outputs).toEqual({ Old: 'old' });
    expect(state.exportNames).toEqual(['Old']);
  });

  it('refuses a stored NoEcho-bearing alias when the merge keeps the whole stored bag', async () => {
    const existing = record({
      outputs: { Url: 'stored', 'exp-noecho-9138-value': 'stored' },
      exportNames: ['exp-noecho-9138-value'],
    });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        {
          Url: {
            Value: { 'Fn::GetAtt': ['Missing', 'Arn'] },
            Export: { Name: { 'Fn::Sub': 'exp-${Hidden}' } as unknown as string },
          },
        },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      state,
      existing
    );
    expect(Object.hasOwn(state.outputs, 'exp-noecho-9138-value')).toBe(false);
    expect(state.exportNames ?? []).not.toContain('exp-noecho-9138-value');
  });

  it('refuses a stored alias the whole stored bag carries even when a fresh output shares its key', async () => {
    const existing = record({
      outputs: { Url: 'stored', 'exp-noecho-9138-value': 'stored-alias' },
      exportNames: ['exp-noecho-9138-value'],
    });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        {
          'exp-noecho-9138-value': { Value: { Ref: 'Queue' } },
          Url: {
            Value: { 'Fn::GetAtt': ['Missing', 'Arn'] },
            Export: { Name: { 'Fn::Sub': 'x-${AWS::StackName}' } as unknown as string },
          },
        },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      state,
      existing
    );
    expect(state.exportNames ?? []).not.toContain('exp-noecho-9138-value');
  });

  it('leaves the export set unknown when a refusal removes the last stored export', async () => {
    const existing = record({
      outputs: { 'exp-noecho-9138-value': 'stored' },
      exportNames: ['exp-noecho-9138-value'],
    });
    const state = record();
    await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({}, { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }),
      state,
      existing
    );
    expect(state.outputs).toEqual({});
    expect('exportNames' in state).toBe(false);
  });

  it('retires the refused alias from the index even when the set is left unknown', async () => {
    const existing = record({
      outputs: { 'exp-noecho-9138-value': 'stored' },
      exportNames: ['exp-noecho-9138-value'],
    });
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({}, { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }),
      state,
      existing
    );
    await pass.publish(state);
    expect(updateForStack).toHaveBeenCalledTimes(1);
    expect(updateForStack.mock.calls[0]![2]).toEqual({});
  });

  it('publishes a kept stored value as stored, never positioned by today\'s template', async () => {
    const legacy = record({ outputs: { Old: 'old', 'exp-noecho-9138-value': 'stored' } });
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Old: { Value: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}` } },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      state,
      legacy
    );
    expect(state.outputs).toEqual({ Old: 'old' });
    await pass.publish(state);
    expect(updateForStack.mock.calls[0]![2]).toEqual({ Old: 'old' });
  });

  it('lists and publishes a legacy record\'s surviving keys when a refusal trims its kept bag', async () => {
    const legacy = record({
      outputs: { Old: 'old', 'exp-noecho-9138-value': 'stored' },
    });
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template(
        { Pw: { Value: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}` } },
        { Hidden: { Type: 'String', NoEcho: true, Default: 'noecho-9138-value' } }
      ),
      state,
      legacy
    );
    expect(state.outputs).toEqual({ Old: 'old' });
    expect(state.exportNames).toEqual(['Old']);
    await pass.publish(state);
    expect(updateForStack.mock.calls[0]![2]).toEqual({ Old: 'old' });
  });

  for (const [label, where] of [
    ['an output value', 'output'],
    ['a condition', 'condition'],
] as const) {
    it(`redacts a pass-only read whose name equals a secret ${label} resolved`, async () => {
      const state = record();
      const d = deps(false);
      const up = { ...record(), stackName: 'Up', outputs: { [PASSWORD]: 'up-value' }, exportNames: [PASSWORD] };
      (d.stateBackend as unknown as { listStacks: unknown }).listStacks = vi.fn(async () => [
        { stackName: 'Up', region: REGION },
      ]);
      (d.stateBackend as unknown as { getState: unknown }).getState = vi.fn(async (name: string) =>
        name === 'Up' ? { state: up, etag: 'u' } : null
      );
      const reference = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
      await recordImportedOutputs(
        d,
        'Prod',
        REGION,
        {
          ...(where === 'condition' && { Conditions: { Probe: { 'Fn::Equals': [reference, 'x'] } } }),
          Resources: { Queue: { Type: 'AWS::SQS::Queue', Properties: {} } },
          Outputs: {
            ...(where === 'output' && { Pw: { Value: reference } }),
            Re: { Value: { 'Fn::ImportValue': PASSWORD } },
          },
        } as unknown as CloudFormationTemplate,
        state,
        null
      );
      expect(state.imports?.length).toBe(1);
      expect(JSON.stringify(state.imports)).not.toContain(PASSWORD);
    });
  }

  it('writes nothing to the index when the stack has no export now or before', async () => {
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Plain: { Value: { Ref: 'Queue' } } }),
      state,
      null
    );
    expect(state.exportNames).toEqual([]);
    await pass.publish(state);
    expect(updateForStack).not.toHaveBeenCalled();
  });

  it('an index failure warns and never throws: the state is already saved', async () => {
    updateForStack.mockRejectedValue(new Error('AccessDenied'));
    const state = record();
    const pass = await recordImportedOutputs(
      deps(),
      'Prod',
      REGION,
      template({ Url: { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Url' } } }),
      state,
      null
    );
    await expect(pass.publish(state)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('exports index'));
  });
});
