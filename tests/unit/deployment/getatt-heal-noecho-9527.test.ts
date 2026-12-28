/**
 * go-to-k/cdkd#9527: an attribute read again within a deploy is as secret as one the write itself
 * returned, so a `NoEcho` value it echoes never reaches its reader's record.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: async () => ({ Account: '123456789012' }) } }),
}));
vi.mock('../../../src/deployment/noecho-mac-key.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  ensureNoEchoMacKeyForDeploy: async () => ({ status: 'failed' as const }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

const SECRET = 'Pw-zq8K-noecho-value-77';
const OTHER_SECRET = 'Dm-4xT1-noecho-value-52';

async function deployed(
  attributesOfTheWrite: Record<string, unknown>,
  readBack: Record<string, unknown> = { Name: SECRET },
  readerProperties: Record<string, unknown> | null = { Name: { 'Fn::GetAtt': ['Rule', 'Name'] } },
  previous: StackState | null = null,
  {
    password = SECRET,
    domainName,
    ruleId = 'rslvr-rr-1',
  }: { password?: string; domainName?: string; ruleId?: string } = {}
) {
  let state: StackState | undefined;
  const sent: Array<Record<string, unknown>> = [];
  const read = vi.fn(async () => ({ physicalId: ruleId, attributes: readBack }));
  const update = vi.fn(async (..._args: unknown[]) => ({
    physicalId: 'reader',
    wasReplaced: false,
    attributes: { Arn: 'reader-arn' },
  }));
  const provider = Object.setPrototypeOf(
    {
      create: vi.fn(async (id: string, _type: string, properties: Record<string, unknown>) => {
        if (id === 'Rule') return { physicalId: ruleId, attributes: attributesOfTheWrite };
        sent.push(structuredClone(properties));
        return { physicalId: 'reader', attributes: { Arn: 'reader-arn' } };
      }),
      update,
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(async (_pid: string, id: string) =>
        id === 'Rule'
          ? { Name: password, RuleType: 'SYSTEM', DomainName: domainName ?? OTHER_SECRET }
          : undefined
      ),
      import: read,
    },
    CloudControlProvider.prototype
  ) as object;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => (previous === null ? null : { state: previous, etag: 'e0' })),
      saveState: vi.fn(async (_n: string, _r: string, next: StackState) => {
        state = structuredClone(next);
        return 'etag';
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue(undefined),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn(),
      listRetiringExports: vi.fn(async () => undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Rule'], ['Reader']]),
      getDirectDependencies: vi.fn((_g: unknown, id: string) => (id === 'Reader' ? ['Rule'] : [])),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { captureObservedState: false },
    'us-east-1'
  );
  await engine.deploy('s', {
    Parameters: {
      Password: { Type: 'String', NoEcho: true, Default: password },
      Other: { Type: 'String', NoEcho: true, Default: OTHER_SECRET },
    },
    Resources: {
      Rule: {
        Type: 'AWS::Route53Resolver::ResolverRule',
        Properties: { Name: { Ref: 'Password' }, RuleType: 'SYSTEM', DomainName: domainName ?? { Ref: 'Other' } },
      },
      ...(readerProperties !== null && {
        Reader: { Type: 'AWS::Synthetics::Group', Properties: readerProperties },
      }),
    },
    ...(readerProperties !== null && {
      Outputs: { O: { Value: { 'Fn::GetAtt': ['Rule', 'Name'] } } },
    }),
  } as CloudFormationTemplate);
  return { state: state!, sent, read, update };
}

describe('Fn::GetAtt of a NoEcho value a Cloud Control resource echoes', () => {
  it.each([
    ['the write returned it', { Name: SECRET }, 0],
    ['the write returned nothing and it is read again', {}, 1],
  ])('is sent whole and recorded masked when %s', async (_label, attributes, reads) => {
    const result = await deployed(attributes);

    expect(result.read).toHaveBeenCalledTimes(reads);
    expect(result.sent).toEqual([{ Name: SECRET }]);
    expect(JSON.stringify(result.state)).not.toContain(SECRET);
    expect(result.state.resources['Reader']!.properties).toEqual({ Name: '***' });
  });

  it('stays masked when a later read of another attribute leaves it out', async () => {
    const result = await deployed(
      { Name: SECRET },
      { DomainName: OTHER_SECRET },
      { Tags: { 'Fn::GetAtt': ['Rule', 'DomainName'] }, Name: { 'Fn::GetAtt': ['Rule', 'Name'] } }
    );

    expect(result.read).toHaveBeenCalledTimes(1);
    expect(result.state.resources['Reader']!.properties).toEqual({ Name: '***', Tags: '***' });
  });

  it('stays masked when the record without it comes from an earlier deploy', async () => {
    const first = await deployed({}, {}, null);
    const second = await deployed({}, { Name: SECRET }, undefined, first.state);

    expect(second.update).not.toHaveBeenCalled();
    expect(second.read).toHaveBeenCalledTimes(1);
    expect(second.sent).toEqual([{ Name: SECRET }]);
    expect(JSON.stringify(second.state)).not.toContain(SECRET);
    expect(second.state.outputs).toEqual({ O: '***' });
  });

  const reader = { Tags: { 'Fn::GetAtt': ['Rule', 'Name'] } };

  it('is recorded as a write records it, and the next deploys stay masked', async () => {
    const first = await deployed({}, {}, null);
    const second = await deployed({}, { Name: SECRET }, reader, first.state);
    expect(second.state.resources['Rule']).toMatchObject({
      attributes: { Name: '***' },
      noEchoAttributeNames: ['Name'],
    });

    // The next deploys do what they do after a write that returned the value itself.
    let healed = second;
    let written = await deployed({ Name: SECRET }, {}, reader);
    for (let deploys = 0; deploys < 2; deploys++) {
      healed = await deployed({}, { Name: SECRET }, reader, healed.state);
      written = await deployed({}, { Name: SECRET }, reader, written.state);
      expect(healed.read).toHaveBeenCalledTimes(written.read.mock.calls.length);
      expect(healed.update).toHaveBeenCalledTimes(written.update.mock.calls.length);
      expect(healed.state.outputs).toEqual(written.state.outputs);
      expect(healed.state.resources['Reader']!.properties).toEqual({ Tags: '***' });
      expect(JSON.stringify(healed.state)).not.toContain(SECRET);
    }
  });

  it.each(['Name', 'ResolverEndpointId'])(
    'stays masked when the diff of an existing reader reads it first, as %s',
    async (attribute) => {
    const reader = { Tags: { 'Fn::GetAtt': ['Rule', attribute] } };
    const first = await deployed({}, {}, null);
    const earlier = await deployed({ [attribute]: SECRET }, {}, reader);
    const { Rule } = first.state.resources;
    const { Reader } = earlier.state.resources;
    // What a cdkd that served the physical id instead of the value recorded.
    const previous = {
      ...first.state,
      resources: { Rule: Rule!, Reader: { ...Reader!, properties: { Tags: 'rslvr-rr-1' } } },
    };
    vi.mocked(getLogger().debug).mockClear();
    const second = await deployed({}, { [attribute]: SECRET }, reader, previous);

    expect(second.read).toHaveBeenCalledTimes(1);
    expect(second.update).toHaveBeenCalledTimes(1);
    expect(second.update.mock.calls[0]).toContainEqual({ Tags: SECRET });
    expect(JSON.stringify(second.state)).not.toContain(SECRET);
    expect(JSON.stringify(vi.mocked(getLogger().debug).mock.calls)).not.toContain(SECRET);
  }
  );

  it('masks a value too short to search for by the property it echoes', async () => {
    const first = await deployed({}, {}, null, null, { password: 'qx7' });
    const second = await deployed({}, { Name: 'qx7' }, undefined, first.state, { password: 'qx7' });

    expect(second.sent).toEqual([{ Name: 'qx7' }]);
    expect(JSON.stringify(second.state)).not.toContain('qx7');
  });

  it('leaves an attribute that is the physical id in the clear, as a write does', async () => {
    const named = { ruleId: SECRET };
    const first = await deployed({}, {}, null, null, named);
    const healed = await deployed({}, { Name: SECRET }, reader, first.state, named);
    const written = await deployed({ Name: SECRET }, {}, reader, null, named);

    const { attributes, noEchoAttributeNames } = healed.state.resources['Rule']!;
    expect(attributes).toEqual({ Name: SECRET });
    expect(noEchoAttributeNames ?? []).toEqual([]);
    expect(attributes).toEqual(written.state.resources['Rule']!.attributes);
    expect(healed.state.outputs).toEqual(written.state.outputs);
  });

  it('leaves a value the template spells itself in the clear', async () => {
    const spelled = { password: 'prod', domainName: 'prod.example.org' };
    const domainReader = { Name: { 'Fn::GetAtt': ['Rule', 'DomainName'] } };
    const first = await deployed({}, {}, null, null, spelled);
    const second = await deployed({}, { DomainName: 'prod.example.org' }, domainReader, first.state, spelled);

    expect(second.state.resources['Reader']!.properties).toEqual({ Name: 'prod.example.org' });
  });
});
