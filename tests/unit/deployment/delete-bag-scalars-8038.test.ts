/**
 * go-to-k/cdkd#8038: a delete reads the record as an older cdkd wrote it, the
 * template's spelling (`'False'`, `'True'`). Since #8036 the create and update
 * bags reach providers in their schema's scalar types; every external
 * `provider.delete(...)` now receives the record converted by ONE helper,
 * `convertDeleteBag` (the AST fence in `scalar-coerce-callers-7896.test.ts`
 * holds every call site to it), and the delete-path readers that bypass the
 * bag read a boolean in any case.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { convertDeleteBag } from '../../../src/deployment/scalar-coerce.js';
import { deleteSupersededEntry } from '../../../src/deployment/superseded-resources.js';
import {
  ECR_AUTO_DELETE_IMAGES_TAG,
  hasCdkAutoDeleteTag,
  isTruthyCfnBoolean,
} from '../../../src/provisioning/data-delete-intent.js';
import { httpEndpointFlag } from '../../../src/provisioning/providers/rds/cluster-members.js';
import { expressConfigurationFlag } from '../../../src/provisioning/providers/rds/express-writer.js';
import { recordedProtectionEvidence } from '../../../src/provisioning/recorded-protection.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { SupersededResourceRecord } from '../../../src/types/state.js';

const CLUSTER = 'AWS::RDS::DBCluster';

describe('convertDeleteBag (go-to-k/cdkd#8038)', () => {
  it("converts a recorded 'False' / 'True' / '5432' to the schema's types, as a copy", async () => {
    const record = {
      DeleteAutomatedBackups: 'False',
      DeletionProtection: 'True',
      Port: '5432',
      DBClusterIdentifier: 'my-cluster',
    };
    const before = structuredClone(record);
    const sent = await convertDeleteBag(CLUSTER, record, []);
    expect(sent).toEqual({
      DeleteAutomatedBackups: false,
      DeletionProtection: true,
      Port: 5432,
      DBClusterIdentifier: 'my-cluster',
    });
    // The record stays as written.
    expect(record).toEqual(before);
    expect(sent).not.toBe(record);
  });

  it('leaves a redacted leaf and a dynamic reference as recorded, never refused', async () => {
    const record = {
      MasterUserPassword: '***',
      Port: '***',
      DeletionProtection: '{{resolve:ssm:/flag}}',
      DatabaseName: '{{resolve:secretsmanager:db:SecretString:name}}',
    };
    await expect(convertDeleteBag(CLUSTER, record, [])).resolves.toEqual(record);
  });

  it('a bag-less delete stays bag-less; an unschema type is untouched', async () => {
    await expect(convertDeleteBag(CLUSTER, undefined, [])).resolves.toBeUndefined();
    const custom = { Flag: 'False', Count: '3' };
    await expect(convertDeleteBag('Custom::Thing', custom, [])).resolves.toEqual(custom);
  });

  it("never retypes text a masker corpus holds: a secret-served key stays as written", async () => {
    // A secret whose text is `5432` served `Port`: the delete's masker finds
    // it by that text, so the number is not made of it.
    const corpus = new Map([['5432', '{{resolve:secretsmanager:port}}']]);
    const sent = await convertDeleteBag(
      CLUSTER,
      { Port: '5432', DeleteAutomatedBackups: 'False' },
      [corpus]
    );
    expect(sent?.['Port']).toBe('5432');
    expect(sent?.['DeleteAutomatedBackups']).toBe(false);
  });
});

describe('a call site hands the provider the converted record (go-to-k/cdkd#8038)', () => {
  it('a superseded copy keeps its own observed protection (#8310)', async () => {
    const del = vi.fn();
    const outcome = await deleteSupersededEntry({
      logicalId: 'Old',
      supersededAt: 1,
      state: {
        physicalId: 'old', resourceType: 'AWS::ECS::Gateway', properties: {},
        observedProperties: { DeletionProtection: true }, attributes: {}, dependencies: [],
      },
    }, {
      provider: { delete: del } as unknown as ResourceProvider,
      region: 'us-east-1', maskSecrets: (t: string) => t, secretCorpora: [],
      withDeadline: <T>(_c: unknown, send: () => Promise<T>): Promise<T> => send(),
      stop: () => false, once: true,
    });
    expect(outcome).toMatchObject({ kind: 'failed', error: { code: 'UNMEASURED_PROTECTION' } });
    expect(del).not.toHaveBeenCalled();
  });

  it("the superseded sweep's delete receives false for a recorded 'False'", async () => {
    const del = vi.fn(async (..._args: unknown[]) => undefined);
    const provider = { delete: del } as unknown as ResourceProvider;
    const properties = { DBClusterIdentifier: 'old', DeleteAutomatedBackups: 'False' };
    const entry: SupersededResourceRecord = {
      logicalId: 'Db',
      supersededAt: 1,
      state: {
        physicalId: 'old',
        resourceType: CLUSTER,
        properties,
        attributes: {},
        dependencies: [],
      },
    };
    const outcome = await deleteSupersededEntry(entry, {
      provider,
      region: 'us-east-1',
      maskSecrets: (t: string) => t,
      secretCorpora: [],
      withDeadline: <T>(_c: unknown, send: () => Promise<T>): Promise<T> => send(),
      stop: () => false,
      once: true,
    });
    expect(outcome.kind).toBe('deleted');
    expect(del.mock.calls[0]![3]).toEqual({ DBClusterIdentifier: 'old', DeleteAutomatedBackups: false });
    // The record itself is not rewritten.
    expect(entry.state.properties).toEqual({
      DBClusterIdentifier: 'old',
      DeleteAutomatedBackups: 'False',
    });
  });
});

describe('delete-path boolean readers read any case (go-to-k/cdkd#8038)', () => {
  it.each([
    ['True', true],
    ['TRUE', true],
    ['true', true],
    [true, true],
    ['False', false],
    ['false', false],
    [false, false],
    ['yes', false],
    [undefined, false],
  ])('isTruthyCfnBoolean(%j) is %j', (value, expected) => {
    expect(isTruthyCfnBoolean(value)).toBe(expected);
  });

  it("the auto-delete TAG stays exact: CDK's handler empties only on 'true'", () => {
    const tagged = (value: unknown) => ({ Tags: [{ Key: ECR_AUTO_DELETE_IMAGES_TAG, Value: value }] });
    expect(hasCdkAutoDeleteTag(tagged('true'), ECR_AUTO_DELETE_IMAGES_TAG)).toBe(true);
    expect(hasCdkAutoDeleteTag(tagged('True'), ECR_AUTO_DELETE_IMAGES_TAG)).toBe(false);
  });

  it.each([
    ['True', true],
    ['FALSE', false],
    ['true', true],
    [false, false],
    [undefined, undefined],
    ['maybe', 'malformed'],
  ])('httpEndpointFlag / expressConfigurationFlag(%j) is %j', (value, expected) => {
    expect(httpEndpointFlag(value)).toBe(expected);
    // The RDS cluster delete reads WithExpressConfiguration through it.
    expect(expressConfigurationFlag(value)).toBe(expected);
  });

  it("a recorded DeletionProtection 'True' is named as on, spelled true", () => {
    expect(recordedProtectionEvidence(CLUSTER, { DeletionProtection: 'True' }, undefined, 'us-east-1')).toBe(
      "cdkd's recorded properties for this resource carry DeletionProtection: true"
    );
  });
});
