/**
 * go-to-k/cdkd#9138: `cdkd import` records the stack's Outputs through the deploy engine's outputs
 * pass. These cases cover the arms the parity test does not: a selective import over a stored bag,
 * the fail-closed unknown export set, and the exports-index write after the save.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('recorded as unknown'));
  });

  it('leaves the export set unknown when a declared export does not resolve', async () => {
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
    expect('exportNames' in state).toBe(false);
    expect(state.outputs['Prod:Url']).toBe('https://sqs/q');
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
