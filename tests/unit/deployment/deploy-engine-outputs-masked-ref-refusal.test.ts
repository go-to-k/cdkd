import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

const warnSpy = vi.hoisted(() => vi.fn());
// Mocked because the create-only DescribeType prefetch reads the process-global AWS client
// factory.
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const TABLE_TYPE = 'AWS::S3Tables::Table';
const TABLE_COMPOSITE = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|ns|orders_zz2847';
const TABLE_ARN =
  'arn:aws:s3tables:us-east-1:123456789012:bucket/b/table/6f1f5a90-2847-4b1a-9d6f-dddd';
const TABLE_NAME = 'orders_zz2847';

const stackName = 'outputs-masked-ref-stack';

function makeState(tableName: unknown): StackState {
  const tableArn = tableName === SECRET_MASK ? SECRET_MASK : TABLE_ARN;
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName,
    region: 'us-east-1',
    resources: {
      Tbl: {
        physicalId: TABLE_COMPOSITE,
        resourceType: TABLE_TYPE,
        properties: { TableName: tableName },
        observedProperties: { TableName: tableName },
        attributes: { TableARN: tableArn },
        dependencies: [],
      },
      // SSM Parameter's Ref is the plain physical id, so this sibling never enters the masked
      // path.
      Ok: {
        physicalId: 'ok-physical-id',
        resourceType: 'AWS::SSM::Parameter',
        properties: {},
        attributes: {},
        dependencies: [],
      },
      // Hyphenated logical id on purpose: cdkd validates no logical-id charset.
      'Tbl-2': {
        physicalId: TABLE_COMPOSITE,
        resourceType: TABLE_TYPE,
        properties: { TableName: tableName },
        observedProperties: { TableName: tableName },
        attributes: { TableARN: tableArn },
        dependencies: [],
      },
      Cr: {
        physicalId: 'cr-physical-id',
        resourceType: 'Custom::Thing',
        properties: {},
        attributes: { Secret: SECRET_MASK },
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

const RESOURCES: CloudFormationTemplate['Resources'] = {
  Tbl: { Type: TABLE_TYPE, Properties: { TableName: 'x' } },
  'Tbl-2': { Type: TABLE_TYPE, Properties: { TableName: 'x' } },
  Ok: { Type: 'AWS::SSM::Parameter', Properties: {} },
  Cr: { Type: 'Custom::Thing', Properties: {} },
};

const TEMPLATE: CloudFormationTemplate = {
  Resources: RESOURCES,
  Outputs: { TableRef: { Value: { Ref: 'Tbl' } } },
};

function templateWith(outputs: unknown): CloudFormationTemplate {
  // Export.Name is typed string, but resolveOutputs also resolves intrinsic objects there.
  return { Resources: RESOURCES, Outputs: outputs } as unknown as CloudFormationTemplate;
}

let saveState: ReturnType<typeof vi.fn>;
let engineDeps: unknown[];

function makeEngine(tableName: unknown, strictGetAtt?: boolean): DeployEngine {
  saveState = vi.fn().mockResolvedValue('etag-2');
  const mockStateBackend = {
    getState: vi.fn().mockResolvedValue({ state: makeState(tableName), etag: 'etag-1' }),
    saveState,
  };
  engineDeps = [
    mockStateBackend,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined), listRetiringExports: vi.fn().mockResolvedValue(undefined) },
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    },
    {
      // No changes, so only the Outputs pass can refuse.
      calculateDiff: vi.fn().mockReturnValue([]),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    },
    {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(),
      getRegisteredTypes: vi.fn().mockReturnValue([TABLE_TYPE]),
      validateResourceTypes: vi.fn().mockReturnValue({ unsupported: [], custom: [] }),
      validateResourceProperties: vi.fn().mockReturnValue([]),
    },
  ];
  return new DeployEngine(
    ...(engineDeps as [never, never, never, never, never]),
    { dryRun: false, ...(strictGetAtt !== undefined && { strictGetAtt }) },
    'us-east-1'
  );
}

function savedOutputs(): Record<string, unknown> | undefined {
  const calls = saveState.mock.calls;
  if (calls.length === 0) return undefined;
  const state = calls[calls.length - 1]?.[2] as StackState | undefined;
  return state?.outputs;
}

describe('resolveOutputs refuses an output built from a masked state record (#2847)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('publishes NEITHER the mask NOR the raw physical id', async () => {
    await makeEngine(SECRET_MASK).deploy(stackName, TEMPLATE);

    const outputs = savedOutputs();
    expect(outputs?.['TableRef']).toBeUndefined();
    // Checking for the mask alone is not enough: the consumer's carriesSecretMask misses the
    // composite.
    expect(JSON.stringify(outputs ?? {})).not.toContain(TABLE_COMPOSITE);
  });

  it('reports the refusal by NAME, at default verbosity', async () => {
    await makeEngine(SECRET_MASK).deploy(stackName, TEMPLATE);

    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to resolve output TableRef');
    expect(warned).toContain('Ref Tbl (state key TableARN)');
    expect(warned).toContain("--resource 'Tbl=<physicalId>'");
    expect(warned).toContain('would publish a value cdkd cannot confirm');
    expect(warned).not.toContain("would publish the resource's raw physical id");
    expect(warned).toContain('Re-import the record that HOLDS the mask (command(s) below).');
    expect(warned).not.toContain('cause (3)');
    expect(warned).not.toContain('cause (1)');
  });

  it('is PROMOTED to a deploy error under --strict-getatt', async () => {
    await expect(makeEngine(SECRET_MASK, true).deploy(stackName, TEMPLATE)).rejects.toThrow(
      /Failed to resolve output TableRef/
    );
  });

  it('keeps the re-import command on its own last line in the default warn (#2676)', async () => {
    await makeEngine(SECRET_MASK).deploy(stackName, TEMPLATE);

    const line = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((m) => m.startsWith('Failed to resolve output TableRef:'));
    expect(line).toBeDefined();
    const lines = line!.split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-1)).toMatch(/^Re-import with: cdkd import .*--resource 'Tbl=<physicalId>'/);
  });

  it('keeps the re-import command on its own last line in the strict throw (#2676)', async () => {
    const error = await makeEngine(SECRET_MASK, true)
      .deploy(stackName, TEMPLATE)
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error).toBeInstanceOf(Error);
    const lines = error!.message.split('\n');
    expect(lines[0]).toMatch(/^Failed to resolve output TableRef \(--strict-getatt promotes/);
    expect(lines.at(-1)).toMatch(/^Re-import with: cdkd import .*--resource 'Tbl=<physicalId>'/);
  });

  it('publishes the recovered ARN when the record is not masked (scope control)', async () => {
    await makeEngine(TABLE_NAME).deploy(stackName, TEMPLATE);

    expect(savedOutputs()?.['TableRef']).toBe(TABLE_ARN);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('Failed to resolve output');
  });

  it('refuses EVERY output over the same masked record, not just the first', async () => {
    await makeEngine(SECRET_MASK).deploy(
      stackName,
      templateWith({
        TableRef: { Value: { Ref: 'Tbl' } },
        TableRef2: { Value: { Ref: 'Tbl' } },
      })
    );

    const outputs = savedOutputs();
    expect(outputs?.['TableRef']).toBeUndefined();
    expect(outputs?.['TableRef2']).toBeUndefined();
    expect(JSON.stringify(outputs ?? {})).not.toContain(TABLE_COMPOSITE);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to resolve output TableRef:');
    expect(warned).toContain('Failed to resolve output TableRef2:');
  });

  it('refuses an output whose Ref names a HYPHENATED logical id', async () => {
    await makeEngine(SECRET_MASK).deploy(
      stackName,
      templateWith({ HyphenRef: { Value: { Ref: 'Tbl-2' } } })
    );

    const outputs = savedOutputs();
    expect(outputs?.['HyphenRef']).toBeUndefined();
    expect(JSON.stringify(outputs ?? {})).not.toContain(TABLE_COMPOSITE);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to resolve output HyphenRef');
    expect(warned).toContain('Ref Tbl-2 (state key TableARN)');
    expect(warned).toContain("--resource 'Tbl-2=<physicalId>'");
  });

  it('publishes the recovered ARN for a HYPHENATED id when the record is NOT masked', async () => {
    await makeEngine(TABLE_NAME).deploy(
      stackName,
      templateWith({ HyphenRef: { Value: { Ref: 'Tbl-2' } } })
    );

    expect(savedOutputs()?.['HyphenRef']).toBe(TABLE_ARN);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('Failed to resolve output');
  });

  it('refuses ONLY the masked output, leaving a healthy sibling published', async () => {
    // OkRef must be declared after the masked output, so the shared reads bag is already
    // non-empty.
    await makeEngine(SECRET_MASK).deploy(
      stackName,
      templateWith({
        TableRef: { Value: { Ref: 'Tbl' } },
        OkRef: { Value: { Ref: 'Ok' } },
      })
    );

    // Assert on the warn: one unresolved output keeps the previous outputs, so OkRef is never
    // saved.
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to resolve output TableRef:');
    expect(warned).not.toContain('Failed to resolve output OkRef');
  });

  it('does NOT refuse a masked Fn::GetAtt output — it publishes the mask, as before', async () => {
    await makeEngine(SECRET_MASK).deploy(
      stackName,
      templateWith({ CrSecret: { Value: { 'Fn::GetAtt': ['Cr', 'Secret'] } } })
    );

    const outputs = savedOutputs();
    expect(outputs?.['CrSecret']).toBe(SECRET_MASK);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('Failed to resolve output CrSecret');
    expect(warned).not.toContain("CloudFormation's Ref returns");
  });

  it('refuses an EXPORT NAME even when an earlier output already noted that read', async () => {
    // The value output puts the read into the shared bag before pass 2 resolves the export name.
    await makeEngine(SECRET_MASK).deploy(
      stackName,
      templateWith({
        TableRef: { Value: { Ref: 'Tbl' } },
        Aliased: { Value: 'literal-value', Export: { Name: { 'Fn::Sub': 'tbl-${Tbl}' } } },
      })
    );

    const outputs = savedOutputs();
    expect(JSON.stringify(outputs ?? {})).not.toContain(TABLE_COMPOSITE);
    expect(Object.keys(outputs ?? {}).some((k) => k.startsWith('tbl-'))).toBe(false);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to resolve output Aliased:');
  });

  it('marks the strict-mode refusal NON-RETRYABLE, so a parent stack cannot re-run it', async () => {
    let thrown: unknown;
    try {
      await makeEngine(SECRET_MASK, true).deploy(stackName, TEMPLATE);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it('refuses an EXPORT NAME built from the same masked Ref', async () => {
    const template = {
      Resources: TEMPLATE.Resources,
      Outputs: {
        TableRef: {
          Value: 'literal-value',
          Export: { Name: { 'Fn::Sub': 'tbl-${Tbl}' } },
        },
      },
    } as unknown as CloudFormationTemplate;

    await makeEngine(SECRET_MASK).deploy(stackName, template);

    const outputs = savedOutputs();
    expect(JSON.stringify(outputs ?? {})).not.toContain(TABLE_COMPOSITE);
    expect(Object.keys(outputs ?? {}).some((k) => k.startsWith('tbl-'))).toBe(false);
  });
});
