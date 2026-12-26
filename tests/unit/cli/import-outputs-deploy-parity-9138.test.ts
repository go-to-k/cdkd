/**
 * Class closure for go-to-k/cdkd#9138 (recurrence of #6400): the record `cdkd import` writes must
 * carry the same `outputs` / `exportNames` a deploy's outputs pass writes over the same resources,
 * and the destroy strong-reference gate must fire for every such record that exports something.
 * Generated over Output value shapes x export-name shapes x condition suppression.
 */
import { resolvedChildStackName } from '../../../src/state/nested-stack-name.js';
import { describe, it, expect, vi, beforeAll } from 'vite-plus/test';
import type { CloudFormationTemplate, TemplateOutput } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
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
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const SECRET_ID = 'parity-9138-secret';
const PASSWORD = 'parity-9138-plaintext-password';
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

const { DeployEngine } = await import('../../../src/deployment/deploy-engine.js');
const { recordImportedOutputs } = await import('../../../src/cli/commands/import/outputs.js');
const { mayPublishImportedExports } = await import(
  '../../../src/cli/commands/destroy-runner/helpers.js'
);
const { importableOutputKeys } = await import('../../../src/types/state.js');

const REGION = 'us-east-1';
const STACK = 'Prod';

const VALUE_SHAPES: Record<string, unknown> = {
  ref: { Ref: 'Queue' },
  getAtt: { 'Fn::GetAtt': ['Queue', 'Arn'] },
  listGetAtt: { 'Fn::GetAtt': ['Zone', 'NameServers'] },
  joined: { 'Fn::Join': ['|', [{ Ref: 'Queue' }, { 'Fn::GetAtt': ['Queue', 'QueueName'] }]] },
  reExport: { 'Fn::ImportValue': 'Up:Value' },
};

const SECRET_REF = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
const NAME_SHAPES: Record<string, unknown> = {
  none: undefined,
  literal: 'Prod:Out',
  join: { 'Fn::Join': [':', [{ Ref: 'AWS::StackName' }, 'Out']] },
  sub: { 'Fn::Sub': '${AWS::StackName}-Out' },
  secret: { 'Fn::Join': ['', ['exp-', SECRET_REF]] },
  noEchoParameter: { 'Fn::Sub': '${Stage}-Out' },
};

function resources(): StackState['resources'] {
  return {
    Queue: {
      physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/parity-q',
      resourceType: 'AWS::SQS::Queue',
      properties: { QueueName: 'parity-q' },
      observedProperties: { QueueName: 'parity-q' },
      attributes: { Arn: 'arn:aws:sqs:us-east-1:123456789012:parity-q', QueueName: 'parity-q' },
      dependencies: [],
    },
    Zone: {
      physicalId: 'Z0PARITY',
      resourceType: 'AWS::Route53::HostedZone',
      properties: { Name: 'parity.example.com' },
      observedProperties: { Name: 'parity.example.com' },
      attributes: { NameServers: ['ns-1.example.net', 'ns-2.example.org'] },
      dependencies: [],
    },
  };
}

function template(output: TemplateOutput): CloudFormationTemplate {
  return {
    Parameters: { Stage: { Type: 'String', NoEcho: true, Default: 'stage-parity-noecho' } },
    Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'parity-q' } },
      Zone: { Type: 'AWS::Route53::HostedZone', Properties: { Name: 'parity.example.com' } },
    },
    Outputs: { Out: output, Plain: { Value: { Ref: 'Zone' } } },
  } as unknown as CloudFormationTemplate;
}

function record(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: STACK,
    region: REGION,
    resources: resources(),
    outputs: {},
    exportNames: [],
    lastModified: 0,
  };
}

const upstream: StackState = {
  version: STATE_SCHEMA_VERSION_CURRENT,
  stackName: 'Up',
  region: REGION,
  resources: {},
  outputs: { 'Up:Value': 'upstream-value' },
  exportNames: ['Up:Value'],
  lastModified: 0,
};

function backend(own: StackState) {
  return {
    listStacks: vi.fn(async () => [
      { stackName: 'Up', region: REGION },
      { stackName: STACK, region: REGION },
    ]),
    getState: vi.fn(async (name: string) =>
      name === 'Up'
        ? { state: structuredClone(upstream), etag: 'u' }
        : name === STACK
          ? { state: structuredClone(own), etag: 'e' }
          : null
    ),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const registry = () => ({
  getProvider: vi.fn(),
  getProviderFor: vi.fn(() => ({ provider: {}, provisionedBy: 'sdk' })),
  getRegisteredTypes: vi.fn(() => []),
  validateResourceTypes: vi.fn(),
  validateResourceProperties: vi.fn(),
});
const lockManager = () => ({
  acquireLockWithRetry: vi.fn().mockResolvedValue(true),
  listRetiringExports: vi.fn(async () => undefined),
  releaseLock: vi.fn().mockResolvedValue(undefined),
  getLockInfo: async () => null,
  isLockExpired: () => false,
});

async function deployed(
  tmpl: CloudFormationTemplate,
  base: StackState = record()
): Promise<Pick<StackState, 'outputs' | 'exportNames'>> {
  const be = backend(base);
  const noChange = new Map<string, ResourceChange>(
    ['Queue', 'Zone'].map((id) => [
      id,
      { logicalId: id, changeType: 'NO_CHANGE', resourceType: base.resources[id]!.resourceType },
    ])
  );
  const engine = new DeployEngine(
    be as never,
    lockManager() as never,
    {
      buildGraph: vi.fn(() => ({})),
      getExecutionLevels: vi.fn(() => []),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    {
      calculateDiff: vi.fn(async () => noChange),
      hasChanges: vi.fn(() => false),
      filterByType: vi.fn((changes: Map<string, ResourceChange>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type)
      ),
    } as never,
    registry() as never,
    {},
    REGION
  );
  await engine.deploy(STACK, tmpl);
  const saved = be.saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
  const written = saved ?? base;
  return { outputs: written.outputs, exportNames: written.exportNames };
}

async function imported(tmpl: CloudFormationTemplate, existing: StackState | null = null): Promise<StackState> {
  const fresh: StackState = existing === null ? { ...record() } : structuredClone(existing);
  if (existing === null) delete fresh.exportNames;
  await recordImportedOutputs(
    {
      stateBackend: backend(record()) as never,
      lockManager: lockManager() as never,
      providerRegistry: registry() as never,
      exportIndexStore: undefined,
      logger: { warn: vi.fn(), debug: vi.fn() },
    },
    STACK,
    REGION,
    tmpl,
    fresh,
    existing
  );
  return fresh;
}

const cases: Array<{ label: string; output: TemplateOutput }> = [];
for (const [valueLabel, value] of Object.entries(VALUE_SHAPES)) {
  for (const [nameLabel, name] of Object.entries(NAME_SHAPES)) {
    for (const suppressed of [false, true]) {
      cases.push({
        label: `${valueLabel} x ${nameLabel}${suppressed ? ' (condition false)' : ''}`,
        output: {
          Value: value,
          ...(name !== undefined && { Export: { Name: name } }),
          ...(suppressed && { Condition: 'Never' }),
        } as TemplateOutput,
      });
    }
  }
}

describe('cdkd import records the outputs a deploy records (#9138 class closure)', () => {
  beforeAll(() => {
    expect(cases.length).toBe(
      Object.keys(VALUE_SHAPES).length * Object.keys(NAME_SHAPES).length * 2
    );
  });

  for (const { label, output } of cases) {
    it(label, async () => {
      const tmpl = template(output);
      const deploy = await deployed(structuredClone(tmpl));
      const imp = await imported(structuredClone(tmpl));
      expect(imp.outputs).toEqual(deploy.outputs);
      expect(imp.exportNames).toEqual(deploy.exportNames);
      expect(JSON.stringify(imp)).not.toContain(PASSWORD);
      // The export set alone must open the gate, whatever the outputs bag holds.
      const exportsOnly = { outputs: {}, exportNames: imp.exportNames };
      expect(mayPublishImportedExports(exportsOnly)).toBe(importableOutputKeys(imp).length > 0);
      if (output.Condition !== undefined) expect(Object.hasOwn(imp.outputs, 'Out')).toBe(false);
    });
  }

  it('reaches every arm: exporting, secret-refused, NoEcho-refused and suppressed cases', async () => {
    const tally = { exporting: 0, secret: 0, noEchoParameter: 0, suppressed: 0 };
    for (const { label, output } of cases) {
      const imp = await imported(template(output));
      const exporting = (imp.exportNames ?? []).length > 0;
      if (exporting) tally.exporting += 1;
      if (output.Condition !== undefined) tally.suppressed += exporting ? 0 : 1;
      else if (!exporting && label.includes('x secret')) tally.secret += 1;
      else if (!exporting && label.includes('x noEchoParameter')) tally.noEchoParameter += 1;
    }
    const values = Object.keys(VALUE_SHAPES).length;
    expect(tally).toEqual({
      exporting: values * 3,
      secret: values,
      noEchoParameter: values,
      suppressed: cases.length / 2,
    });
  });

  const STORED: StackState = {
    ...record(),
    outputs: { Out: 'stored-out', 'Prod:Out': 'stored-out', Plain: 'Z0PARITY' },
    exportNames: ['Prod:Out'],
  };
  // `retired`: an export the deploy drops (it refuses first while a consumer imports it), which
  // the import keeps instead.
  const failing: Array<[string, TemplateOutput, string[]]> = [
    ['failed value, literal export', { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] }, Export: { Name: 'Prod:Out' } }, []],
    ['failed value, export dropped', { Value: { 'Fn::GetAtt': ['Missing', 'Arn'] } }, ['Prod:Out']],
    ['resolved value, literal export', { Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Out' } }, []],
  ];
  for (const [label, output, retired] of failing) {
    it(`over a stored record: ${label}`, async () => {
      const tmpl = template(output);
      const deploy = await deployed(structuredClone(tmpl), structuredClone(STORED));
      const imp = await imported(structuredClone(tmpl), STORED);
      const kept = Object.fromEntries(retired.map((key) => [key, STORED.outputs[key]]));
      expect(imp.outputs).toEqual({ ...deploy.outputs, ...kept });
      expect([...(imp.exportNames ?? [])].sort()).toEqual(
        [...new Set([...(deploy.exportNames ?? []), ...retired])].sort()
      );
    });
  }

  it('publishes at least one export and refuses at least one secret export name', async () => {
    const published = await imported(template({ Value: { Ref: 'Queue' }, Export: { Name: 'Prod:Out' } }));
    expect(published.exportNames).toEqual(['Prod:Out']);
    const refused = await imported(
      template({ Value: { Ref: 'Queue' }, Export: { Name: NAME_SHAPES['secret'] } } as TemplateOutput)
    );
    expect(refused.exportNames).toEqual([]);
  });
});

describe("an imported nested child's outputs read its resolved AWS::StackName (go-to-k/cdkd#9320)", () => {
  it('records the name the deploy resolves, never the record name', async () => {
    const child: StackState = {
      ...record(),
      stackName: 'Root~Kid',
      stackInstanceId: '11111111-2222-4333-8444-555555555555',
      stackIdFromInstance: true,
    };
    await recordImportedOutputs(
      {
        stateBackend: backend(record()) as never,
        lockManager: lockManager() as never,
        providerRegistry: registry() as never,
        exportIndexStore: undefined,
        logger: { warn: vi.fn(), debug: vi.fn() },
      },
      'Root~Kid',
      REGION,
      template({ Value: { 'Fn::Sub': '${AWS::StackName}|out' } } as TemplateOutput),
      child,
      null
    );
    const name = resolvedChildStackName('Root', 'Kid', child, 'Root~Kid');
    expect(name).toMatch(/^Root-Kid-[A-Z0-9]{12}$/);
    expect(child.outputs['Out']).toBe(`${name}|out`);
  });

  it('a migrated child records its CloudFormation name (go-to-k/cdkd#9357)', async () => {
    const child: StackState = {
      ...record(),
      stackName: 'Root~Kid',
      stackInstanceId: '11111111-2222-4333-8444-555555555555',
      stackIdFromInstance: true,
      migratedStackName: 'Src-Kid-1ABCDEFGHIJK',
    };
    await recordImportedOutputs(
      {
        stateBackend: backend(record()) as never,
        lockManager: lockManager() as never,
        providerRegistry: registry() as never,
        exportIndexStore: undefined,
        logger: { warn: vi.fn(), debug: vi.fn() },
      },
      'Root~Kid',
      REGION,
      template({ Value: { 'Fn::Sub': '${AWS::StackName}|out' } } as TemplateOutput),
      child,
      null
    );
    expect(child.outputs['Out']).toBe('Src-Kid-1ABCDEFGHIJK|out');
  });
});
