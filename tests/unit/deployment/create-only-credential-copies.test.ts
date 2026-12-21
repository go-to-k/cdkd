import { describe, it, expect } from 'vite-plus/test';
import { maskCreateOnlyCredentialCopies } from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const EMBED = `k=${SECRET};`;

const keyRecord = (value: string): ResourceState =>
  ({
    physicalId: 'AKIAEXAMPLE',
    resourceType: 'AWS::IAM::AccessKey',
    properties: {},
    attributes: { SecretAccessKey: value, Id: 'AKIAEXAMPLE' },
  }) as ResourceState;

const reader = (): ResourceState =>
  ({
    physicalId: 'p',
    resourceType: 'AWS::SSM::Parameter',
    properties: { Value: EMBED, Name: 'n', List: ['x', EMBED] },
    observedProperties: { Value: EMBED },
    attributes: { Out: EMBED },
  }) as ResourceState;

function stateWith(): StackState {
  return {
    version: 18,
    stackName: 's',
    region: 'us-east-1',
    resources: { Key: keyRecord(SECRET), Reader: reader() },
    outputs: { O: EMBED, Plain: 'plain' },
    orphans: [{ logicalId: 'Old', state: reader() }],
    supersededResources: [{ logicalId: 'Old2', state: reader() }],
    lastModified: 0,
  } as unknown as StackState;
}

describe('maskCreateOnlyCredentialCopies (go-to-k/cdkd#8832)', () => {
  it('returns the SAME object when no record holds a plaintext credential', () => {
    const state = stateWith();
    const masked = { Key: keyRecord('***'), Reader: reader() };
    expect(maskCreateOnlyCredentialCopies(masked, state)).toBe(state);
    expect(maskCreateOnlyCredentialCopies({}, state)).toBe(state);
  });

  it('masks an embedding leaf in every container of the saved state', () => {
    const state = stateWith();
    const out = maskCreateOnlyCredentialCopies(state.resources, state) as unknown as {
      resources: Record<string, ResourceState>;
      outputs: Record<string, string>;
      orphans: Array<{ state: ResourceState }>;
      supersededResources: Array<{ state: ResourceState }>;
    };
    const readers = [
      out.resources['Reader']!,
      out.orphans[0]!.state,
      out.supersededResources[0]!.state,
    ];
    for (const r of readers) {
      expect(r.properties['Value']).toBe('***');
      expect(r.properties['List']).toEqual(['x', '***']);
      expect(r.properties['Name']).toBe('n');
      expect(r.observedProperties?.['Value']).toBe('***');
      expect(r.attributes?.['Out']).toBe('***');
    }
    expect(out.outputs['O']).toBe('***');
    expect(out.outputs['Plain']).toBe('plain');
    expect(out.resources['Key']!.attributes?.['SecretAccessKey']).toBe('***');
    expect(out.resources['Key']!.attributes?.['Id']).toBe('AKIAEXAMPLE');
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('takes no needle from a masked attribute', () => {
    const state = stateWith();
    state.resources['Key'] = keyRecord('***');
    expect(maskCreateOnlyCredentialCopies(state.resources, state)).toBe(state);
  });

  it('takes no needle from a non-credential type attribute', () => {
    const state = stateWith();
    state.resources['Key'] = {
      ...keyRecord(SECRET),
      resourceType: 'AWS::SSM::Parameter',
    } as ResourceState;
    expect(maskCreateOnlyCredentialCopies(state.resources, state)).toBe(state);
  });

  it('leaves a leaf that does not contain the needle untouched (same references)', () => {
    const state = stateWith();
    const out = maskCreateOnlyCredentialCopies(state.resources, state);
    const other = { Key: keyRecord(SECRET) };
    const clean = {
      ...state,
      resources: {
        Other: {
          physicalId: 'p',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Value: 'nothing' },
        } as ResourceState,
      },
      outputs: {},
      orphans: [],
      supersededResources: [],
    } as unknown as StackState;
    const res = maskCreateOnlyCredentialCopies(other, clean);
    expect(res).toBe(clean);
    expect(out).not.toBe(state);
  });
});
