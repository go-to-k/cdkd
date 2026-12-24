/**
 * `cdkd import` writes a NoEcho-fed position the way a v11 deploy does
 * (go-to-k/cdkd#4043, Phase C, design section 4.5): `***` in `properties` by
 * POSITION, whatever the value's type or length, the coordinate named in
 * `noEchoLeaves`, the observed baseline masked there, and an attribute of the
 * same name echoing the value (an SSM parameter's `Value`) masked and declared
 * in `noEchoAttributeNames`. Through the real resolver and the real capture.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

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

// n5: a position walk that throws, toggled per test.
const walk = vi.hoisted(() => ({ throws: false, namesThrow: false }));
vi.mock('../../../src/deployment/deploy-engine/noecho.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/deploy-engine/noecho.js')>();
  return {
    ...real,
    noEchoParameterNamesOf: (...args: Parameters<typeof real.noEchoParameterNamesOf>) => {
      if (walk.namesThrow) throw new TypeError('unreadable Parameters');
      return real.noEchoParameterNamesOf(...args);
    },
  };
});
vi.mock('../../../src/deployment/secret-redaction/noecho-leaves.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/secret-redaction/noecho-leaves.js')>();
  return {
    ...real,
    noEchoCoordinatesOf: (...args: Parameters<typeof real.noEchoCoordinatesOf>) => {
      if (walk.throws) throw new RangeError('Maximum call stack size exceeded');
      return real.noEchoCoordinatesOf(...args);
    },
  };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const { resolveImportedProperties, captureObservedForImportedResources, ObservedBaselineRefusals } =
  await import('../../../src/cli/commands/import.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const SSM = 'AWS::SSM::Parameter';

function template(value: unknown, type = 'String'): CloudFormationTemplate {
  return {
    Parameters: {
      Token: { Type: type, NoEcho: true, Default: value },
      Plain: { Type: 'String', Default: 'plain-value' },
    },
    Resources: {
      Param: {
        Type: SSM,
        Properties: {
          Name: '/app/p',
          Type: 'String',
          Value: { Ref: 'Token' },
          Description: { Ref: 'Plain' },
        },
      },
    },
  } as unknown as CloudFormationTemplate;
}

function stateFrom(tpl: CloudFormationTemplate, attributes: Record<string, unknown>): StackState {
  const resource = tpl.Resources['Param']!;
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'import-noecho-stack',
    region: 'us-east-1',
    resources: {
      Param: {
        physicalId: '/app/p',
        resourceType: SSM,
        properties: structuredClone(resource.Properties as Record<string, unknown>),
        attributes,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  };
}

async function importOf(
  value: unknown,
  type?: string,
  readbackOnly: Record<string, unknown> = {}
): Promise<ResourceState> {
  const tpl = template(value, type);
  const state = stateFrom(tpl, { Value: value, Type: 'String' });
  const refusals = await resolveImportedProperties(
    state,
    tpl,
    'us-east-1',
    {} as never,
    getLogger()
  );
  const registry = {
    getProviderFor: () => ({
      provider: {
        readCurrentState: async () => ({
          Name: '/app/p',
          Type: 'String',
          Value: value,
          Description: 'plain-value',
          ...readbackOnly,
        }),
      },
      provisionedBy: 'sdk',
    }),
  } as unknown as Parameters<typeof captureObservedForImportedResources>[1];
  await captureObservedForImportedResources(
    state,
    registry,
    getLogger(),
    refusals instanceof ObservedBaselineRefusals ? refusals : new ObservedBaselineRefusals(),
    new Set(['Param']),
    'reconcile-with-aws'
  );
  return state.resources['Param']!;
}

describe('cdkd import positions a NoEcho parameter (go-to-k/cdkd#4043 Phase C)', () => {
  it.each([
    ['a long string', 'cdkd-import-noecho-4043-value', 'String'],
    ['a 3-character string', 'q7z', 'String'],
    ['a number', 4242, 'Number'],
  ])('%s: *** in properties and the observed baseline, named in noEchoLeaves', async (_l, value, type) => {
    const record = await importOf(value, type);

    expect(record.properties).toEqual({
      Name: '/app/p',
      Type: 'String',
      Value: '***',
      Description: 'plain-value',
    });
    expect(record.noEchoLeaves).toEqual([['Value']]);
    expect(record.observedProperties?.['Value']).toBe('***');
    // The same-named attribute echoing the value is masked and declared.
    expect(record.attributes?.['Value']).toBe('***');
    expect(record.noEchoAttributeNames).toEqual(['Value']);
    // The ordinary parameter beside it stays in the clear.
    expect(record.observedProperties?.['Description']).toBe('plain-value');
    expect(JSON.stringify(record)).not.toContain(`:${JSON.stringify(value)}`);
  });

  it('masks and names the value the readback echoes under a key the template lacks (go-to-k/cdkd#7158)', async () => {
    const value = 'cdkd-import-noecho-7158-value';
    const record = await importOf(value, 'String', { Echo: value, Label: `pre-${value}-post` });

    expect(JSON.stringify(record)).not.toContain(value);
    expect(record.observedProperties?.['Echo']).toBe('***');
    expect(record.observedProperties?.['Label']).toBe('***');
    expect(record.observedMaskedLeaves).toEqual([['Echo'], ['Label']]);
  });

  it('masks a value that a record it did not rebuild holds only as the mask', async () => {
    const state = stateFrom(template('x'), {});
    const record = state.resources['Param']!;
    record.properties = { Name: '/app/p', Value: '***' };
    const provider = {
      readCurrentState: async () => ({ Name: '/app/p', Value: 'piece-9221', Label: 'u:piece-9221' }),
    };
    await captureObservedForImportedResources(
      state,
      { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      getLogger(),
      new ObservedBaselineRefusals(),
      new Set(),
      'reconcile-with-aws'
    );
    expect(record.observedProperties).toEqual({ Name: '/app/p', Value: '***', Label: '***' });
  });

  it('never learns the region as a needle (go-to-k/cdkd#7158)', async () => {
    const record = await importOf('us-east-1', 'String', { Region: 'us-east-1' });
    expect(record.observedProperties?.['Region']).toBe('us-east-1');
    expect(record.observedMaskedLeaves).toBeUndefined();
  });

  it('writes an empty noEchoLeaves where no NoEcho source serves a leaf (go-to-k/cdkd#7194)', async () => {
    const tpl = template('x');
    (tpl.Resources['Param']!.Properties as Record<string, unknown>)['Value'] = 'literal';
    const state = stateFrom(tpl, {});
    await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
    expect(state.resources['Param']!.noEchoLeaves).toEqual([]);
    expect(state.resources['Param']!.properties['Value']).toBe('literal');
  });

  // Review round 4 (#4764), m4: a Fn::GetAtt consumer resolved BEFORE its
  // producer is still positioned, once the producer's echo is declared.
  it.each([false, true])('positions a Fn::GetAtt consumer before its echoing producer (fallback: %s)', async (fallback) => {
    const tpl = template('q7z');
    tpl.Resources = {
      Consumer: {
        Type: SSM,
        Properties: { Name: '/app/c', Type: 'String', Value: { 'Fn::GetAtt': ['Param', 'Value'] } },
      },
      ...tpl.Resources,
    } as never;
    const state = stateFrom(tpl, { Value: 'q7z', Type: 'String' });
    state.resources = {
      Consumer: {
        physicalId: '/app/c',
        resourceType: SSM,
        properties: structuredClone(tpl.Resources['Consumer']!.Properties as Record<string, unknown>),
        attributes: {},
      } as ResourceState,
      ...state.resources,
    };
    walk.throws = fallback;
    try {
      const refused = await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
      if (fallback) expect(refused.has('Consumer')).toBe(true);
    } finally {
      walk.throws = false;
    }
    expect(state.resources['Param']!.noEchoAttributeNames).toEqual(['Value']);
    expect(state.resources['Consumer']!.properties['Value']).toBe('***');
    expect(state.resources['Consumer']!.noEchoLeaves).toEqual([['Value']]);
  });

  it.each(['ResponseModels', 'ResponseTemplates'])('masks a shortened Method list containing a short attribute in %s', async (member) => {
    const tpl = template('q7z');
    const type = 'AWS::ApiGateway::Method';
    const list = [{ Ref: 'AWS::NoValue' }, { StatusCode: '200', [member]: { 'application/json': { 'Fn::GetAtt': ['Param', 'Value'] } } }];
    const method = member === 'ResponseModels';
    const properties = method ? { MethodResponses: list } : { Integration: { IntegrationResponses: list } };
    tpl.Resources = { Consumer: { Type: type, Properties: properties }, ...tpl.Resources };
    const state = stateFrom(tpl, { Value: 'q7z', Type: 'String' });
    state.resources = {
      Consumer: { physicalId: 'api|root|POST', resourceType: type, properties: structuredClone(properties) },
      ...state.resources,
    };
    await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
    const record = state.resources['Consumer']!;
    expect(record.noEchoLeaves).toEqual([method ? ['MethodResponses'] : ['Integration', 'IntegrationResponses']]);
    const masked = [{ StatusCode: '***', [member]: { 'application/json': '***' } }];
    expect(record.properties).toEqual(method ? { MethodResponses: masked } : { Integration: { IntegrationResponses: masked } });
  });

  it('G9: an attribute equal to the physical id is not taken as an echo', async () => {
    // Under the value arm's floor, so only the echo rule could mask it.
    const tpl = template('q7z');
    const state = stateFrom(tpl, { Value: 'q7z' });
    state.resources['Param']!.physicalId = 'q7z';
    await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
    expect(state.resources['Param']!.attributes).toEqual({ Value: 'q7z' });
    expect(state.resources['Param']!.noEchoAttributeNames).toBeUndefined();
  });

  // Review round 4 (#4764), n5 / R7: fail-closed where positioning cannot run.
  it('n5: a record whose position walk throws has each NoEcho-reading property masked whole and its baseline refused', async () => {
    const tpl = template('q7z');
    const state = stateFrom(tpl, { Value: 'q7z', Type: 'String' });
    walk.throws = true;
    let refusals: unknown;
    try {
      refusals = await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
    } finally {
      walk.throws = false;
    }
    const record = state.resources['Param']!;
    expect(record.properties).toEqual({
      Name: '/app/p',
      Type: 'String',
      Value: '***',
      Description: 'plain-value',
    });
    expect(record.noEchoLeaves).toEqual([['Value']]);
    expect(record.attributes).toEqual({ Value: '***', Type: 'String' });
    expect(refusals instanceof ObservedBaselineRefusals && refusals.has('Param')).toBe(true);
  });

  it('R7: a template whose NoEcho flags cannot be read positions every parameter', async () => {
    const tpl = template('q7z');
    const state = stateFrom(tpl, {});
    walk.namesThrow = true;
    try {
      await resolveImportedProperties(state, tpl, 'us-east-1', {} as never, getLogger());
    } finally {
      walk.namesThrow = false;
    }
    const record = state.resources['Param']!;
    expect(record.properties['Value']).toBe('***');
    expect(record.properties['Description']).toBe('***');
    expect(record.noEchoLeaves).toEqual([['Description'], ['Value']]);
  });
});
