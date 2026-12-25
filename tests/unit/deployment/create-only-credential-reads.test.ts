import { afterEach, describe, it, expect, vi } from 'vite-plus/test';
import { noteOwedRow } from '../../../src/deployment/owed-public-parts.js';
import {
  findCreateOnlyCredentialReads,
  findMaskedCrossStackReads,
  recordUnsentCredentialUpdates,
  renderCreateOnlyCredentialReads,
  renderCredentialIdentityReads,
  renderMaskedCrossStackReads,
  unsentCredentialKeysOf,
  type CreateOnlyCredentialFindings,
} from '../../../src/deployment/create-only-credential-reads.js';
import {
  noteCreateOnlyCredentials,
  resetCreateOnlyCredentialNeedles,
} from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import type { RedactedAttributeRead } from '../../../src/deployment/intrinsic-resolver/context/refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const KEY_TYPE = 'AWS::IAM::AccessKey';
const PARAM_TYPE = 'AWS::SSM::Parameter';
const SECRET_TYPE = 'AWS::SecretsManager::Secret';
const OBJ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

function keyRecord(attributes?: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'AKIAEXAMPLE',
    resourceType: KEY_TYPE,
    properties: { UserName: 'u' },
    ...(attributes ? { attributes } : {}),
  } as ResourceState;
}

const MASKED = (): ResourceState => keyRecord({ SecretAccessKey: '***', Id: 'AKIAEXAMPLE' });

function change(
  logicalId: string,
  resourceType: string,
  changeType: ResourceChange['changeType'],
  extra: Partial<ResourceChange> = {}
): ResourceChange {
  return { logicalId, changeType, resourceType, ...extra } as ResourceChange;
}

const NO_PATHS = (): Promise<ReadonlyArray<readonly string[]>> => Promise.resolve([]);

async function find(opts: {
  value: unknown;
  record?: ResourceState | undefined;
  consumer?: ResourceChange;
  producer?: ResourceChange;
  keyType?: string;
  conditions?: Record<string, boolean>;
  parameters?: Record<string, unknown>;
  recreateTargets?: ReadonlySet<string>;
}): Promise<CreateOnlyCredentialFindings> {
  const changes = new Map<string, ResourceChange>([
    ['Param', opts.consumer ?? change('Param', PARAM_TYPE, 'CREATE')],
  ]);
  if (opts.producer) changes.set('Key', opts.producer);
  const resources: Record<string, ResourceState> = {};
  const record = 'record' in opts ? opts.record : MASKED();
  if (record) resources['Key'] = record;
  return findCreateOnlyCredentialReads({
    changes,
    resources,
    template: {
      Resources: {
        Key: { Type: opts.keyType ?? KEY_TYPE, Properties: { UserName: 'u' } },
        Param: { Type: PARAM_TYPE, Properties: { Name: '/p', Type: 'String', Value: opts.value } },
      },
    },
    conditions: opts.conditions,
    parameters: opts.parameters,
    recreateTargets: opts.recreateTargets,
    createOnlyPaths: NO_PATHS,
  });
}

const READ = {
  consumer: 'Param',
  producer: 'Key',
  producerType: KEY_TYPE,
  attribute: 'SecretAccessKey',
  property: 'Value',
};

const refused = async (opts: Parameters<typeof find>[0]): Promise<boolean> =>
  (await find(opts)).unavailable.length > 0;

describe('findCreateOnlyCredentialReads: intrinsic forms (go-to-k/cdkd#8832)', () => {
  it('reports an array-form Fn::GetAtt of a masked record', async () => {
    expect((await find({ value: OBJ })).unavailable).toEqual([READ]);
  });
  it('reports a string-form GetAtt "Key.SecretAccessKey"', async () => {
    expect((await find({ value: { 'Fn::GetAtt': 'Key.SecretAccessKey' } })).unavailable).toEqual([
      READ,
    ]);
  });
  it('reports an attribute name a Ref binds to SecretAccessKey', async () => {
    const value = { 'Fn::GetAtt': ['Key', { Ref: 'Attr' }] };
    expect(await refused({ value, parameters: { Attr: 'SecretAccessKey' } })).toBe(true);
    expect(await refused({ value, parameters: { Attr: 'Id' } })).toBe(false);
  });
  it('reports, conservatively, an attribute name the plan cannot bind', async () => {
    expect(await refused({ value: { 'Fn::GetAtt': ['Key', { Ref: 'Attr' }] } })).toBe(true);
    expect(
      await refused({ value: { 'Fn::GetAtt': ['Key', { 'Fn::Select': [0, ['SecretAccessKey']] }] } })
    ).toBe(true);
  });
  it('reports a read inside Fn::Sub ${Key.SecretAccessKey}', async () => {
    expect(await refused({ value: { 'Fn::Sub': 'k=${Key.SecretAccessKey}' } })).toBe(true);
    expect(await refused({ value: { 'Fn::Sub': ['k=${ Key.SecretAccessKey }', {}] } })).toBe(true);
  });
  it('does not report a ${!...} literal', async () => {
    expect(await refused({ value: { 'Fn::Sub': 'k=${!Key.SecretAccessKey}' } })).toBe(false);
  });
  it('does not report a placeholder the Fn::Sub variable map defines (the variable wins)', async () => {
    const value = { 'Fn::Sub': ['k=${Key.SecretAccessKey}', { 'Key.SecretAccessKey': 'literal' }] };
    expect(await refused({ value })).toBe(false);
  });
  it('reports a read inside an Fn::Sub variable map value', async () => {
    expect(await refused({ value: { 'Fn::Sub': ['k=${V}', { V: OBJ }] } })).toBe(true);
  });
  it('follows an evaluated Fn::If to its chosen branch', async () => {
    const value = { 'Fn::If': ['UseKey', OBJ, 'literal'] };
    expect(await refused({ value, conditions: { UseKey: true } })).toBe(true);
    expect(await refused({ value, conditions: { UseKey: false } })).toBe(false);
  });
  it('takes both branches of an Fn::If on an unknown condition', async () => {
    expect(await refused({ value: { 'Fn::If': ['Unknown', 'literal', OBJ] } })).toBe(true);
  });
  it('reports a read nested in Fn::Join, Fn::Base64 and Fn::Select', async () => {
    expect(await refused({ value: { 'Fn::Join': ['', ['a', OBJ]] } })).toBe(true);
    expect(await refused({ value: { 'Fn::Base64': OBJ } })).toBe(true);
    expect(await refused({ value: { 'Fn::Select': [0, { 'Fn::Split': ['/', OBJ] }] } })).toBe(true);
  });
  it('reports one entry for a repeated read', async () => {
    const value = { 'Fn::Join': ['', [OBJ, OBJ]] };
    expect((await find({ value })).unavailable).toEqual([READ]);
  });
  it('does not report a Ref of the key (its access key id) or a non-credential attribute', async () => {
    expect(await refused({ value: { Ref: 'Key' } })).toBe(false);
    expect(await refused({ value: { 'Fn::GetAtt': ['Key', 'Id'] } })).toBe(false);
  });
});

describe('findCreateOnlyCredentialReads: producer state (go-to-k/cdkd#8832)', () => {
  it('does not report when the producer is CREATEd in the plan', async () => {
    expect(await refused({ value: OBJ, producer: change('Key', KEY_TYPE, 'CREATE') })).toBe(false);
  });
  it('does not report a certain replacement of the producer (Serial)', async () => {
    const producer = change('Key', KEY_TYPE, 'UPDATE', {
      propertyChanges: [{ path: 'Serial', oldValue: 1, newValue: 2, requiresReplacement: true }],
    });
    expect(await refused({ value: OBJ, producer })).toBe(false);
  });
  it('still reports a producer replacement that is only a ceiling (unconfirmed)', async () => {
    const row = (flag: Partial<PropertyChange>): ResourceChange =>
      change('Key', KEY_TYPE, 'UPDATE', {
        propertyChanges: [
          { path: 'UserName', oldValue: 'u', newValue: {}, requiresReplacement: true, ...flag },
        ],
      });
    expect(await refused({ value: OBJ, producer: row({ replacementPropagated: true }) })).toBe(true);
    expect(await refused({ value: OBJ, producer: row({ inPlacePropagated: true }) })).toBe(true);
  });
  it('does not report when the producer changes Type', async () => {
    const producer = change('Key', 'AWS::SSM::Parameter', 'UPDATE');
    expect(await refused({ value: OBJ, producer })).toBe(false);
  });
  it('does not report a producer that is a --recreate-via target', async () => {
    expect(await refused({ value: OBJ, recreateTargets: new Set(['Key']) })).toBe(false);
  });
  it('reports a producer in-place UPDATE without replacement', async () => {
    const producer = change('Key', KEY_TYPE, 'UPDATE', {
      propertyChanges: [{ path: 'Status', oldValue: 'Active', newValue: 'Inactive', requiresReplacement: false }],
    });
    expect(await refused({ value: OBJ, producer })).toBe(true);
  });
  it('does not report a record still holding the plaintext', async () => {
    const record = keyRecord({ SecretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' });
    expect(await refused({ value: OBJ, record })).toBe(false);
  });
  it('reports a record without the attribute (an imported key)', async () => {
    expect(await refused({ value: OBJ, record: keyRecord() })).toBe(true);
  });
  it('does not report when the producer has no record', async () => {
    expect(await refused({ value: OBJ, record: undefined })).toBe(false);
  });
  it('takes the producer type from the template, over the record', async () => {
    expect(await refused({ value: OBJ, keyType: 'AWS::SSM::Parameter' })).toBe(false);
  });
  it('falls back to the record type when the producer left the template', async () => {
    const changes = new Map<string, ResourceChange>([['Param', change('Param', PARAM_TYPE, 'CREATE')]]);
    const found = await findCreateOnlyCredentialReads({
      changes,
      resources: { Key: MASKED() },
      template: { Resources: { Param: { Type: PARAM_TYPE, Properties: { Value: OBJ } } } },
      createOnlyPaths: NO_PATHS,
    });
    expect(found.unavailable).toEqual([READ]);
  });
});

describe('findCreateOnlyCredentialReads: consumer change kinds (go-to-k/cdkd#8832)', () => {
  it('reports a CREATE and an UPDATE consumer', async () => {
    expect(await refused({ value: OBJ, consumer: change('Param', PARAM_TYPE, 'UPDATE') })).toBe(true);
    expect(await refused({ value: OBJ })).toBe(true);
  });
  it('does not report a NO_CHANGE or DELETE consumer', async () => {
    expect(await refused({ value: OBJ, consumer: change('Param', PARAM_TYPE, 'NO_CHANGE') })).toBe(
      false
    );
    expect(await refused({ value: OBJ, consumer: change('Param', PARAM_TYPE, 'DELETE') })).toBe(
      false
    );
  });
  it('reports a --recreate-via consumer the diff calls NO_CHANGE (it is promoted later)', async () => {
    expect(
      await refused({
        value: OBJ,
        consumer: change('Param', PARAM_TYPE, 'NO_CHANGE'),
        recreateTargets: new Set(['Param']),
      })
    ).toBe(true);
  });
});

describe('findCreateOnlyCredentialReads: the allowed Secret UPDATE (go-to-k/cdkd#8832)', () => {
  const FP = maskedPropertyFingerprint(OBJ);
  const INPUT = `inputs-sha256:${'a'.repeat(64)}+${FP}`;
  const secretRecord = (extra: Partial<ResourceState> = {}): ResourceState =>
    ({
      physicalId: 'arn:secret',
      resourceType: SECRET_TYPE,
      provisionedBy: 'sdk',
      properties: { Name: 'k', SecretString: '***', Description: 'd1' },
      maskedPropertyFingerprints: { SecretString: FP },
      maskedPropertyInputFingerprints: { SecretString: INPUT },
      ...extra,
    }) as ResourceState;
  const descriptionRow: PropertyChange = {
    path: 'Description',
    oldValue: 'd1',
    newValue: 'd2',
    requiresReplacement: false,
  };

  async function findSecret(opts: {
    props?: Record<string, unknown>;
    record?: ResourceState;
    rows?: PropertyChange[];
    routesToSdk?: ((id: string) => boolean) | undefined;
    changeType?: ResourceChange['changeType'];
    recreateTargets?: ReadonlySet<string>;
    resourceType?: string;
  }): Promise<CreateOnlyCredentialFindings> {
    const props = opts.props ?? { Name: 'k', SecretString: OBJ, Description: 'd2' };
    return findCreateOnlyCredentialReads({
      changes: new Map([
        [
          'Secret',
          change('Secret', opts.resourceType ?? SECRET_TYPE, opts.changeType ?? 'UPDATE', {
            propertyChanges: opts.rows ?? [descriptionRow],
          }),
        ],
      ]),
      resources: { Key: MASKED(), Secret: opts.record ?? secretRecord() },
      template: {
        Resources: {
          Key: { Type: KEY_TYPE, Properties: { UserName: 'u' } },
          Secret: { Type: opts.resourceType ?? SECRET_TYPE, Properties: props },
        },
      },
      routesToSdk: 'routesToSdk' in opts ? opts.routesToSdk : () => true,
      recreateTargets: opts.recreateTargets,
      createOnlyPaths: NO_PATHS,
    });
  }
  const allowed = (found: CreateOnlyCredentialFindings): boolean =>
    found.unavailable.length === 0 && found.unsentUpdates.get('Secret')?.has('SecretString') === true;

  it('allows a Description-only UPDATE of a whole-value SecretString read', async () => {
    expect(allowed(await findSecret({}))).toBe(true);
    expect(
      allowed(await findSecret({ props: { SecretString: { 'Fn::GetAtt': 'Key.SecretAccessKey' } } }))
    ).toBe(true);
  });
  it('refuses when the route is not proven SDK (predicate false or absent)', async () => {
    expect(allowed(await findSecret({ routesToSdk: () => false }))).toBe(false);
    expect(allowed(await findSecret({ routesToSdk: undefined }))).toBe(false);
  });
  it('refuses a record on Cloud Control', async () => {
    expect(allowed(await findSecret({ record: secretRecord({ provisionedBy: 'cc-api' }) }))).toBe(
      false
    );
  });
  it('refuses without both fingerprints (an equal mask is no proof)', async () => {
    expect(
      allowed(await findSecret({ record: secretRecord({ maskedPropertyFingerprints: undefined }) }))
    ).toBe(false);
    expect(
      allowed(
        await findSecret({ record: secretRecord({ maskedPropertyInputFingerprints: undefined }) })
      )
    ).toBe(false);
  });
  it('refuses a record whose SecretString is not masked', async () => {
    const record = secretRecord({ properties: { SecretString: 'other', Description: 'd1' } });
    expect(allowed(await findSecret({ record }))).toBe(false);
  });
  it('refuses when SecretString itself changes', async () => {
    const rows = [{ path: 'SecretString', oldValue: '***', newValue: OBJ, requiresReplacement: false }];
    expect(allowed(await findSecret({ rows }))).toBe(false);
  });
  it('refuses a replacement, a ceiling included', async () => {
    const rows = [{ path: 'Name', oldValue: 'k', newValue: 'k2', requiresReplacement: true }];
    expect(allowed(await findSecret({ rows }))).toBe(false);
    const ceiling = [{ ...rows[0]!, replacementPropagated: true as const }];
    expect(allowed(await findSecret({ rows: ceiling }))).toBe(false);
  });
  it('refuses a --recreate-via target and a CREATE', async () => {
    expect(allowed(await findSecret({ recreateTargets: new Set(['Secret']) }))).toBe(false);
    expect(allowed(await findSecret({ changeType: 'CREATE' }))).toBe(false);
  });
  it('refuses when another property reads the key too (the provider always sends it)', async () => {
    const props = { SecretString: OBJ, Description: { 'Fn::Join': ['', ['k=', OBJ]] } };
    expect(allowed(await findSecret({ props }))).toBe(false);
  });
  it('refuses a SecretString built around the read (Fn::Join JSON)', async () => {
    const props = { SecretString: { 'Fn::Join': ['', ['{"k":"', OBJ, '"}']] } };
    expect(allowed(await findSecret({ props }))).toBe(false);
  });
  it('refuses the same shape on any other type (SSM Parameter Value)', async () => {
    expect(
      allowed(
        await findSecret({
          resourceType: PARAM_TYPE,
          props: { SecretString: OBJ },
        })
      )
    ).toBe(false);
  });
});

describe('findCreateOnlyCredentialReads: create-only paths (item 9, go-to-k/cdkd#8832)', () => {
  async function identity(
    props: Record<string, unknown>,
    changeType: ResourceChange['changeType'],
    producer?: ResourceChange
  ): Promise<CreateOnlyCredentialFindings['identity']> {
    const changes = new Map<string, ResourceChange>([
      ['Secret', change('Secret', SECRET_TYPE, changeType)],
    ]);
    if (producer) changes.set('Key', producer);
    return (
      await findCreateOnlyCredentialReads({
        changes,
        resources: producer?.changeType === 'CREATE' ? {} : { Key: MASKED() },
        template: {
          Resources: {
            Key: { Type: KEY_TYPE, Properties: {} },
            Secret: { Type: SECRET_TYPE, Properties: props },
          },
        },
        createOnlyPaths: (type) =>
          Promise.resolve(type === SECRET_TYPE ? [['Name'], ['Nested', '*', 'Id']] : []),
      })
    ).identity;
  }

  it('refuses a Name built from a credential the same deploy creates', async () => {
    const found = await identity(
      { Name: { 'Fn::Sub': 'n-${Key.SecretAccessKey}' } },
      'CREATE',
      change('Key', KEY_TYPE, 'CREATE')
    );
    expect(found).toEqual([
      {
        consumer: 'Secret',
        producer: 'Key',
        producerType: KEY_TYPE,
        attribute: 'SecretAccessKey',
        property: 'Name',
      },
    ]);
  });
  it('refuses it on an UPDATE too', async () => {
    expect(await identity({ Name: OBJ }, 'UPDATE')).toHaveLength(1);
  });
  it('matches a nested create-only path through an array index', async () => {
    expect(await identity({ Nested: [{ Id: OBJ }] }, 'UPDATE')).toHaveLength(1);
    expect(await identity({ Nested: [{ Other: OBJ }] }, 'UPDATE')).toHaveLength(0);
  });
  it('does not refuse a read in an updatable property', async () => {
    expect(await identity({ Description: OBJ, Name: 'fixed' }, 'CREATE', change('Key', KEY_TYPE, 'CREATE'))).toEqual(
      []
    );
  });
});

describe('findCreateOnlyCredentialReads: early return (go-to-k/cdkd#8832)', () => {
  it('walks nothing and looks nothing up when no credential type is in play', async () => {
    const createOnlyPaths = vi.fn(NO_PATHS);
    const found = await findCreateOnlyCredentialReads({
      changes: new Map([['Param', change('Param', PARAM_TYPE, 'CREATE')]]),
      resources: {},
      template: { Resources: { Param: { Type: PARAM_TYPE, Properties: { Value: OBJ } } } },
      createOnlyPaths,
    });
    expect(found.unavailable).toEqual([]);
    expect(createOnlyPaths).not.toHaveBeenCalled();
  });
});

describe('unsent credential approvals (go-to-k/cdkd#8832)', () => {
  it('are kept per engine and stack and replaced by the next plan', () => {
    const engine = {};
    recordUnsentCredentialUpdates(engine, 'S', new Map([['Secret', new Set(['SecretString'])]]));
    expect(unsentCredentialKeysOf(engine, 'S', 'Secret')?.has('SecretString')).toBe(true);
    expect(unsentCredentialKeysOf(engine, 'T', 'Secret')).toBeUndefined();
    expect(unsentCredentialKeysOf({}, 'S', 'Secret')).toBeUndefined();
    recordUnsentCredentialUpdates(engine, 'S', new Map());
    expect(unsentCredentialKeysOf(engine, 'S', 'Secret')).toBeUndefined();
  });
});

describe('findMaskedCrossStackReads (go-to-k/cdkd#8832)', () => {
  const importNode = { 'Fn::ImportValue': 'exp' };
  async function crossStack(
    value: unknown,
    opts: {
      conditions?: Record<string, boolean>;
      changeType?: ResourceChange['changeType'];
      recreateTargets?: ReadonlySet<string>;
    } = {}
  ): Promise<number> {
    const resolve = vi.fn((_node: unknown, reads: RedactedAttributeRead[]) => {
      reads.push({ kind: 'cross-stack', display: "Fn::ImportValue 'exp'" } as RedactedAttributeRead);
      return Promise.resolve('***');
    });
    const found = await findMaskedCrossStackReads({
      changes: new Map([['Param', change('Param', PARAM_TYPE, opts.changeType ?? 'UPDATE')]]),
      template: { Resources: { Param: { Type: PARAM_TYPE, Properties: { Value: value } } } },
      resolve,
      conditions: opts.conditions,
      recreateTargets: opts.recreateTargets,
    });
    return found.length;
  }
  it('follows an evaluated Fn::If, both branches when unknown', async () => {
    const value = { 'Fn::If': ['C', importNode, 'x'] };
    expect(await crossStack(value, { conditions: { C: true } })).toBe(1);
    expect(await crossStack(value, { conditions: { C: false } })).toBe(0);
    expect(await crossStack(value)).toBe(1);
  });
  // The resolver dispatches on key presence: an extra key does not hide the read.
  it('finds a multi-key Fn::ImportValue or Fn::If read', async () => {
    expect(await crossStack({ ...importNode, Extra: 'x' })).toBe(1);
    expect(await crossStack({ 'Fn::If': ['C', importNode, 'x'], Extra: 'x' }, { conditions: { C: true } })).toBe(1);
  });
  it.each([
    ['Other', 'text'],
    ['Ref', 'text'],
    ['Fn::Join', 'text'],
    ['Fn::ImportValue', 'text'],
  ])('reads each value of an Fn::Sub variable map beside a variable named %s', async (name, text) => {
    expect(await crossStack({ 'Fn::Sub': ['${X}', { [name]: text, X: importNode }] })).toBe(1);
  });
  it('checks a --recreate-via target the diff calls NO_CHANGE', async () => {
    expect(await crossStack(importNode, { changeType: 'NO_CHANGE' })).toBe(0);
    expect(
      await crossStack(importNode, { changeType: 'NO_CHANGE', recreateTargets: new Set(['Param']) })
    ).toBe(1);
  });
});

describe('findMaskedCrossStackReads: a credential this run serves feeding a create-only property (go-to-k/cdkd#8832)', () => {
  const SERVED = 'served-secret-for-identity-check-0001';
  const SECRET_TYPE = 'AWS::SecretsManager::Secret';
  afterEach(() => resetCreateOnlyCredentialNeedles());
  async function identity(property: string, createOnly: string[][]): Promise<unknown[]> {
    noteCreateOnlyCredentials({
      Key: { physicalId: 'AKIA', resourceType: KEY_TYPE, properties: {}, attributes: { SecretAccessKey: SERVED } },
    });
    return findMaskedCrossStackReads({
      changes: new Map([['Secret', change('Secret', SECRET_TYPE, 'CREATE')]]),
      template: {
        Resources: {
          Secret: {
            Type: SECRET_TYPE,
            Properties: { [property]: { 'Fn::Join': ['-', ['p', { 'Fn::ImportValue': 'exp' }]] } },
          },
        },
      },
      resolve: () => Promise.resolve(`p-${SERVED}`),
      createOnlyPaths: () => Promise.resolve(createOnly),
    });
  }
  it('refuses the value under a create-only property', async () => {
    const found = await identity('Name', [['Name']]);
    expect(found).toEqual([expect.objectContaining({ consumer: 'Secret', identity: true, display: 'Name' })]);
    expect(renderMaskedCrossStackReads(found as never)).toContain('Do not name a resource from the secret');
  });
  it('leaves it alone under any other property', async () => {
    expect(await identity('SecretString', [['Name']])).toEqual([]);
  });
});

describe('refusal texts (go-to-k/cdkd#8832)', () => {
  it('names consumer, producer, attribute, the allowed update and the Serial remedy', () => {
    const text = renderCreateOnlyCredentialReads([READ]);
    expect(text).toContain('Param');
    expect(text).toContain('Key.SecretAccessKey');
    expect(text).toContain(KEY_TYPE);
    expect(text).toContain('stays unchanged');
    expect(text).toContain('Serial');
  });
  it('names the create-only property and says not to name a resource from the secret', () => {
    const text = renderCredentialIdentityReads([{ ...READ, consumer: 'Secret', property: 'Name' }]);
    expect(text).toContain('Secret.Name reads Key.SecretAccessKey');
    expect(text).toContain('Do not name a resource from the secret');
  });
});

describe('another stack\'s masked output in a resource only a mark asks to send', () => {
  const find = (rows: PropertyChange[], recreated = false) =>
    findMaskedCrossStackReads({
      changes: new Map([
        [
          'Reader',
          {
            logicalId: 'Reader',
            changeType: 'UPDATE',
            resourceType: 'AWS::SSM::Parameter',
            propertyChanges: rows,
          } as unknown as ResourceChange,
        ],
      ]),
      template: {
        Resources: {
          Reader: { Type: 'AWS::SSM::Parameter', Properties: { Value: { 'Fn::ImportValue': 'E' } } },
        },
      } as unknown as CloudFormationTemplate,
      resolve: async (_node, reads) => {
        reads.push({ kind: 'cross-stack', display: 'E' });
        return '***';
      },
      ...(recreated && { recreateTargets: new Set(['Reader']) }),
    });
  const row = (path: string, owed: boolean): PropertyChange => {
    const pc: PropertyChange = { path, oldValue: '***', newValue: '***', requiresReplacement: false };
    if (owed) noteOwedRow(pc);
    return pc;
  };

  it('does not refuse the plan', async () => {
    expect(await find([row('Value', true)])).toEqual([]);
  });

  it.each([
    ['beside another change', [row('Value', true), row('Description', false)], false],
    ['without a mark', [row('Value', false)], false],
    ['when it is recreated', [row('Value', true)], true],
  ])('refuses %s', async (_name, rows, recreated) => {
    expect(await find(rows, recreated)).toEqual([{ consumer: 'Reader', display: 'E' }]);
  });
});
