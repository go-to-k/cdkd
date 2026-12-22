import { afterEach, beforeEach, describe, it, expect, vi } from 'vite-plus/test';
import {
  containsCreateOnlyCredential,
  holdsPlaintextCreateOnlyCredential,
  maskCreateOnlyCredentialCopies,
  maskCreateOnlyCredentialCopiesCounted,
  maskCreateOnlyCredentialText,
  noteCreateOnlyCredentials,
  resetCreateOnlyCredentialNeedles,
} from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import { MIN_NEEDLE_LENGTH } from '../../../src/deployment/secret-redaction/rules.js';
import { buildDisplayOutputs } from '../../../src/deployment/deploy-engine/outputs/resolve.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// An obvious fake of an access key secret's length (40).
const SECRET = 'fake/unit-test/secret/value/0123456789AB';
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

function stateWith(key: ResourceState = keyRecord(SECRET)): StackState {
  return {
    version: 18,
    stackName: 's',
    region: 'us-east-1',
    resources: { Key: key, Reader: reader() },
    outputs: { O: EMBED, Plain: 'plain' },
    orphans: [{ logicalId: 'Old', state: reader() }],
    supersededResources: [{ logicalId: 'Old2', state: reader() }],
    lastModified: 0,
  } as unknown as StackState;
}

/** The base64 core of `value` when it starts `pad` bytes into an encoded run. */
function embeddedBase64(value: string, pad: number): string {
  return Buffer.from(`${'a'.repeat(pad)}${value}!`).toString('base64');
}

// The needle set is process-global (`tests/setup.ts` also resets it after each
// case); reset here too, so each case states what it has noted.
beforeEach(() => {
  resetCreateOnlyCredentialNeedles();
});

describe('maskCreateOnlyCredentialCopies (go-to-k/cdkd#8832)', () => {
  it('returns the SAME object when no record anywhere holds a plaintext credential', () => {
    const state = stateWith(keyRecord('***'));
    expect(maskCreateOnlyCredentialCopies({ Key: keyRecord('***'), Reader: reader() }, state)).toBe(
      state
    );
    expect(maskCreateOnlyCredentialCopies({}, state)).toBe(state);
  });

  it('masks a state whose OWN legacy key record holds the plaintext, with no sources', () => {
    // The state being written is noted too: a legacy record loaded by a path
    // that did not note it (a mocked backend) is still masked at the save.
    const out = maskCreateOnlyCredentialCopies({}, stateWith());
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out.resources['Key']!.attributes?.['SecretAccessKey']).toBe('***');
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
    const state = stateWith(keyRecord('***'));
    expect(maskCreateOnlyCredentialCopies(state.resources, state)).toBe(state);
    expect(containsCreateOnlyCredential('***')).toBe(false);
    expect(containsCreateOnlyCredential(EMBED)).toBe(false);
  });

  it('takes no needle from a non-credential type attribute', () => {
    const state = stateWith({ ...keyRecord(SECRET), resourceType: 'AWS::SSM::Parameter' });
    expect(maskCreateOnlyCredentialCopies(state.resources, state)).toBe(state);
  });

  it('a needle noted once masks a later write that does not hold the key record', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const later = {
      version: 18,
      resources: { Reader: reader() },
      outputs: {},
    } as unknown as StackState;
    const out = maskCreateOnlyCredentialCopies({}, later);
    expect(out).not.toBe(later);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('leaves a state that does not contain the needle untouched (same reference)', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const clean = {
      version: 18,
      resources: {
        Other: {
          physicalId: 'p',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Value: 'nothing' },
        } as ResourceState,
      },
      outputs: {},
    } as unknown as StackState;
    expect(maskCreateOnlyCredentialCopies({}, clean)).toBe(clean);
  });

  it('ignores a value shorter than the 16-character floor, which a whole-state walk would match by chance', () => {
    const short = 'abcdefghijklmnop'.slice(0, Math.max(MIN_NEEDLE_LENGTH, 16) - 1);
    expect(holdsPlaintextCreateOnlyCredential({ Key: keyRecord(short) })).toBe(false);
    expect(containsCreateOnlyCredential(`x${short}x`)).toBe(false);
    const node = { Value: `x${short}x` };
    expect(maskCreateOnlyCredentialCopiesCounted(node)).toEqual({ value: node, masked: 0 });
  });

  it('holdsPlaintextCreateOnlyCredential answers for the clear form only, and notes it', () => {
    expect(holdsPlaintextCreateOnlyCredential({ Key: keyRecord('***') })).toBe(false);
    expect(containsCreateOnlyCredential(SECRET)).toBe(false);
    expect(holdsPlaintextCreateOnlyCredential({ resources: { Key: keyRecord(SECRET) } })).toBe(
      true
    );
    expect(containsCreateOnlyCredential(EMBED)).toBe(true);
  });
});

describe('needle spellings (go-to-k/cdkd#8832)', () => {
  it.each([0, 1, 2])(
    'masks a base64 run embedding the secret at byte alignment %i',
    (pad) => {
      noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
      const encoded = embeddedBase64(SECRET, pad);
      expect(encoded).not.toContain(SECRET);
      expect(containsCreateOnlyCredential(encoded)).toBe(true);
      const { value, masked } = maskCreateOnlyCredentialCopiesCounted({
        properties: { UserData: encoded, Other: 'kept' },
      });
      expect(masked).toBe(1);
      expect(value).toEqual({ properties: { UserData: '***', Other: 'kept' } });
    }
  );

  it("never masks a record's physicalId, at any depth", () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const node = {
      resources: {
        Legacy: { physicalId: EMBED, resourceType: 'AWS::SSM::Parameter', properties: { V: EMBED } },
      },
      orphans: [
        {
          logicalId: 'O',
          state: { physicalId: SECRET, resourceType: 'AWS::SSM::Parameter', properties: { V: SECRET } },
        },
      ],
    };
    const { value, masked } = maskCreateOnlyCredentialCopiesCounted(node);
    expect(masked).toBe(2);
    expect(value.resources.Legacy.physicalId).toBe(EMBED);
    expect(value.resources.Legacy.properties.V).toBe('***');
    expect(value.orphans[0]!.state.physicalId).toBe(SECRET);
    expect(value.orphans[0]!.state.properties.V).toBe('***');
  });

  it('masks a physicalId key inside a value bag (an output, a property): only a record is spared', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const node = {
      outputs: { physicalId: EMBED },
      resources: { R: { physicalId: 'p', resourceType: 'X::Y::Z', properties: { physicalId: EMBED } } },
    };
    const { value } = maskCreateOnlyCredentialCopiesCounted(node);
    expect(value.outputs.physicalId).toBe('***');
    expect(value.resources.R.properties.physicalId).toBe('***');
    expect(value.resources.R.physicalId).toBe('p');
  });

  it('masks a state outputs bag holding outputs named resourceType and physicalId', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const state = {
      resources: {},
      outputs: { resourceType: 'x', properties: {}, attributes: {}, physicalId: EMBED },
    };
    const { value } = maskCreateOnlyCredentialCopiesCounted(state);
    expect(value.outputs.physicalId).toBe('***');
  });

  it('masks a record-shaped output value whole, physicalId included (the printed outputs)', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const display = buildDisplayOutputs(
      { Resources: {}, Outputs: { O: { Value: 'x' } } } as never,
      { O: { resourceType: 't', physicalId: EMBED } }
    );
    expect(display).toEqual({ O: { resourceType: 't', physicalId: '***' } });
  });

  it("spares the physicalId of a record whose logical id is outputs, beside one named resources", () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const node = {
      resources: {
        resources: { physicalId: 'r', resourceType: 'AWS::SNS::Topic', properties: {} },
        outputs: { physicalId: EMBED, resourceType: 'AWS::SSM::Parameter', properties: { V: EMBED } },
      },
    };
    const { value } = maskCreateOnlyCredentialCopiesCounted(node);
    expect(value.resources.outputs.physicalId).toBe(EMBED);
    expect(value.resources.outputs.properties.V).toBe('***');
  });

  it('masks the physicalId of a record-shaped object inside a value bag', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const node = {
      resources: {
        R: {
          physicalId: 'p',
          resourceType: 'X::Y::Z',
          properties: { N: { resourceType: 't', physicalId: EMBED } },
        },
      },
      outputs: { O: { resourceType: 't', physicalId: EMBED } },
    };
    const { value } = maskCreateOnlyCredentialCopiesCounted(node);
    expect(value.resources.R.properties.N.physicalId).toBe('***');
    expect(value.outputs.O.physicalId).toBe('***');
    expect(value.resources.R.physicalId).toBe('p');
  });

  it('takes no needle from an object shaped like a key record inside a value bag', () => {
    const lookalike = 'public-value-not-a-secret-0123';
    noteCreateOnlyCredentials({
      resources: {
        // A real key opens the fast-path gate, so the walk does reach the bags.
        Key: keyRecord(SECRET),
        Custom: {
          physicalId: 'c',
          resourceType: 'Custom::Thing',
          properties: { Data: { resourceType: 'AWS::IAM::AccessKey', attributes: { SecretAccessKey: lookalike } } },
          attributes: { Nested: { resourceType: 'AWS::IAM::AccessKey', attributes: { SecretAccessKey: lookalike } } },
        },
      },
      outputs: { O: { resourceType: 'AWS::IAM::AccessKey', attributes: { SecretAccessKey: lookalike } } },
    });
    expect(containsCreateOnlyCredential(SECRET)).toBe(true);
    expect(containsCreateOnlyCredential(lookalike)).toBe(false);
  });

  it('takes no needle from an outputs bag whose outputs are named like a key record', () => {
    const lookalike = 'public-output-not-a-secret-0123';
    noteCreateOnlyCredentials({
      resources: { Key: keyRecord(SECRET) },
      outputs: {
        resourceType: 'AWS::IAM::AccessKey',
        properties: {},
        attributes: { SecretAccessKey: lookalike },
      },
    });
    expect(containsCreateOnlyCredential(lookalike)).toBe(false);
  });

  it('counts each masked leaf and returns the same object when none matched', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const state = stateWith();
    // Key attr, Reader x4 leaves (Value, List[1], observed Value, Out) x3
    // containers, and the output O.
    expect(maskCreateOnlyCredentialCopiesCounted(state).masked).toBe(1 + 4 * 3 + 1);
    const clean = { a: ['x', { b: 'y' }] };
    expect(maskCreateOnlyCredentialCopiesCounted(clean).value).toBe(clean);
  });
});

describe('maskCreateOnlyCredentialText (go-to-k/cdkd#8832)', () => {
  it('returns the body itself when no needle was seen', () => {
    const body = JSON.stringify({ outputs: { O: EMBED } });
    expect(maskCreateOnlyCredentialText(body)).toBe(body);
  });

  it('notes a JSON body and masks its leaves whole, re-serialized', () => {
    const body = JSON.stringify({ previousState: { Key: keyRecord(SECRET), R: reader() } });
    const out = maskCreateOnlyCredentialText(body);
    expect(out).not.toContain(SECRET);
    const parsed = JSON.parse(out) as {
      previousState: { Key: ResourceState; R: ResourceState };
    };
    expect(parsed.previousState.Key.attributes?.['SecretAccessKey']).toBe('***');
    expect(parsed.previousState.Key.physicalId).toBe('AKIAEXAMPLE');
    expect(parsed.previousState.R.properties['Value']).toBe('***');
    expect(parsed.previousState.R.properties['Name']).toBe('n');
    // ...and the needle now masks a later write.
    expect(containsCreateOnlyCredential(EMBED)).toBe(true);
  });

  it('masks a non-JSON body inline, in every spelling', () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const b64 = embeddedBase64(SECRET, 1);
    const body = `line one ${EMBED}\nline two ${b64}\n{not json`;
    const out = maskCreateOnlyCredentialText(body);
    expect(out).not.toContain(SECRET);
    expect(containsCreateOnlyCredential(out)).toBe(false);
    expect(out.startsWith('line one k=***;\nline two ')).toBe(true);
    expect(out.endsWith('\n{not json')).toBe(true);
  });

  it('a JSON body holding the mask adds no needle and is returned as is', () => {
    const body = JSON.stringify({ resources: { Key: keyRecord('***') } });
    expect(maskCreateOnlyCredentialText(body)).toBe(body);
    expect(maskCreateOnlyCredentialText(JSON.stringify({ x: '***' }))).toBe(
      JSON.stringify({ x: '***' })
    );
  });

  it("keeps a JSON body whose needle sits only in a record's physicalId byte for byte", () => {
    noteCreateOnlyCredentials({ Key: keyRecord(SECRET) });
    const body = JSON.stringify({ physicalId: EMBED, resourceType: 'AWS::SSM::Parameter' });
    expect(maskCreateOnlyCredentialText(body)).toBe(body);
  });
});

describe('the no-credential fast path (go-to-k/cdkd#8832 performance)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses no journal or sidecar body that names no credential type while no needle is known', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const body = JSON.stringify({ resourceType: 'AWS::SQS::Queue', properties: { Q: 'v' } });
    expect(maskCreateOnlyCredentialText(body)).toBe(body);
    expect(parse).not.toHaveBeenCalled();
  });

  it('does not walk a state body with no credential-typed record', () => {
    // A record whose leaves count each read: the gate reads only `resourceType`.
    let leafReads = 0;
    const counted = (): ResourceState => {
      const record = reader();
      return new Proxy(record, {
        get: (target, key, receiver) => {
          if (key === 'properties' || key === 'attributes' || key === 'observedProperties') {
            leafReads++;
          }
          return Reflect.get(target, key, receiver);
        },
      });
    };
    const clean = {
      version: 18,
      stackName: 's',
      resources: { Reader: counted() },
      outputs: {},
      orphans: [{ logicalId: 'Old', state: counted() }],
      lastModified: 0,
    } as unknown as StackState;
    expect(holdsPlaintextCreateOnlyCredential(clean)).toBe(false);
    expect(maskCreateOnlyCredentialCopies({}, clean)).toBe(clean);
    expect(leafReads).toBe(0);
  });

  it.each([
    ['resources', (key: ResourceState) => ({ resources: { Key: key } })],
    ['orphans', (key: ResourceState) => ({ resources: {}, orphans: [{ logicalId: 'K', state: key }] })],
    [
      'supersededResources',
      (key: ResourceState) => ({ resources: {}, supersededResources: [{ logicalId: 'K', state: key }] }),
    ],
    // Fail closed: a container this gate cannot read is walked.
    ['a malformed orphans container', (key: ResourceState) => ({ resources: {}, orphans: { K: key } })],
    ['a malformed resources container', (key: ResourceState) => ({ resources: [key] })],
    ['an orphans entry that is itself the record', (key: ResourceState) => ({ resources: {}, orphans: [key] })],
    [
      'an entry whose record sits one level deeper',
      (key: ResourceState) => ({ resources: {}, supersededResources: [{ logicalId: 'K', state: { state: key } }] }),
    ],
    ['a resources value wrapping the record', (key: ResourceState) => ({ resources: { K: { record: key } } })],
    ['a key whose logical id is outputs', (key: ResourceState) => ({ resources: { outputs: key } })],
    [
      'a key whose logical id is outputs beside one named resources',
      (key: ResourceState) => ({
        resources: { resources: { physicalId: 'r', resourceType: 'AWS::SNS::Topic', properties: {} }, outputs: key },
      }),
    ],
  ])('still finds a plaintext key record in %s', (_label, shape) => {
    expect(holdsPlaintextCreateOnlyCredential(shape(keyRecord(SECRET)))).toBe(true);
  });
});
