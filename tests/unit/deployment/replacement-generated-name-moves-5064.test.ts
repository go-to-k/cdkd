/**
 * go-to-k/cdkd#5064 phase 2: `replacementGeneratedNameMoves`, the name-change
 * arm that lets a replacement of an UN-NAMED resource create first, and the
 * orphan-adoption planner on a stack with an instance id.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  replacementGeneratedNameMoves,
  replacementNameKeyMoves,
} from '../../../src/deployment/replacement-name-holder.js';
import { planOrphanAdoption } from '../../../src/deployment/orphan-adoption.js';
import {
  generatedReplacementHolderAdvice,
  isReplacementNameRefusal,
} from '../../../src/deployment/deploy-engine/name-collision.js';
import { CdkdError, ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  fallbackNamePathFor,
  fallbackNameRuleTypes,
  generatedNameFor,
  stackInstanceNameSuffix,
  withNameGeneration,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackOrphanRecord } from '../../../src/types/state.js';

const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const v13 = { stackName: 'App', stackInstanceId: ID, nameGenerations: new Map<string, number>() };
const legacy = { stackName: 'App', stackInstanceId: undefined, nameGenerations: undefined };
const name = (logicalId: string, g: number) =>
  `App-${logicalId}-${stackInstanceNameSuffix(ID, logicalId, g)}`;

/** The arm, asked at generation 1 for `logicalId` (as `update.ts` binds it). */
const atNext = (
  input: Partial<Parameters<typeof replacementGeneratedNameMoves>[0]> & { logicalId: string },
  scope: typeof v13 | typeof legacy = v13
) =>
  withStackScope(scope, () =>
    withNameGeneration({ logicalId: input.logicalId, generation: 1 }, () =>
      replacementGeneratedNameMoves({
        oldResourceType: 'AWS::DynamoDB::Table',
        newResourceType: 'AWS::DynamoDB::Table',
        createdVia: 'sdk',
        desiredProperties: {},
        physicalId: name(input.logicalId, 0),
        ...input,
      })
    )
  );

describe('replacementGeneratedNameMoves', () => {
  it('a verbatim-generated type moves to the next generation name, marked generated', () => {
    expect(atNext({ logicalId: 'Table' })).toEqual({
      property: 'TableName',
      desiredName: name('Table', 1),
      heldName: undefined,
      heldProperty: undefined,
      physicalId: name('Table', 0),
      generated: true,
    });
  });

  it('a rewriting provider (IAM role) and a derived one (S3 bucket) move too', () => {
    expect(
      atNext({
        logicalId: 'Role',
        oldResourceType: 'AWS::IAM::Role',
        newResourceType: 'AWS::IAM::Role',
        physicalId: name('Role', 0),
      })?.desiredName
    ).toBe(name('Role', 1));
    const bucket = atNext({
      logicalId: 'Bucket',
      oldResourceType: 'AWS::S3::Bucket',
      newResourceType: 'AWS::S3::Bucket',
      physicalId: name('Bucket', 0).toLowerCase(),
    });
    expect(bucket?.desiredName).toBe(name('Bucket', 1).toLowerCase());
  });

  it('an ARN-shaped old id is read by its name segment (an SNS topic)', () => {
    expect(
      atNext({
        logicalId: 'Topic',
        oldResourceType: 'AWS::SNS::Topic',
        newResourceType: 'AWS::SNS::Topic',
        physicalId: `arn:aws:sns:us-east-1:123456789012:${name('Topic', 1)}`,
      })
    ).toBeUndefined();
  });

  it('answers nothing on a legacy stack, a Type change, a declared name or an unknown type', () => {
    expect(atNext({ logicalId: 'Table' }, legacy)).toBeUndefined();
    expect(
      atNext({ logicalId: 'Table', oldResourceType: 'AWS::DynamoDB::GlobalTable' })
    ).toBeUndefined();
    expect(atNext({ logicalId: 'Table', desiredProperties: { TableName: 'mine' } })).toBeUndefined();
    expect(
      atNext({
        logicalId: 'Sg',
        oldResourceType: 'AWS::EC2::SecurityGroup',
        newResourceType: 'AWS::EC2::SecurityGroup',
      })
    ).toBeUndefined();
  });

  it('answers nothing when the old resource already holds the name (no move)', () => {
    expect(atNext({ logicalId: 'Table', physicalId: name('Table', 1) })).toBeUndefined();
  });
});

describe('replacementGeneratedNameMoves for a Cloud Control directory bucket (#5095)', () => {
  const dir = {
    oldResourceType: 'AWS::S3Express::DirectoryBucket',
    newResourceType: 'AWS::S3Express::DirectoryBucket',
    createdVia: 'cc-api' as const,
    physicalId: `app-bucket-${stackInstanceNameSuffix(ID, 'Bucket', 0)}--use1-az5--x-s3`,
  };

  it('moves to the next generation name, zone suffix included, read from the desired LocationName', () => {
    expect(
      atNext({ ...dir, logicalId: 'Bucket', desiredProperties: { LocationName: 'use1-az5' } })?.desiredName
    ).toBe(`app-bucket-${stackInstanceNameSuffix(ID, 'Bucket', 1)}--use1-az5--x-s3`);
  });

  it('answers undefined, never throws, when LocationName is not a zone id', () => {
    expect(
      atNext({ ...dir, logicalId: 'Bucket', desiredProperties: { LocationName: 'us-east-1a' } })
    ).toBeUndefined();
  });
});

describe('replacementGeneratedNameMoves for a name inside a block (#9017)', () => {
  const nested = fallbackNameRuleTypes().filter((type) => fallbackNamePathFor(type)!.length === 2);
  const block = (type: string) => fallbackNamePathFor(type)![0]!;
  const leaf = (type: string) => fallbackNamePathFor(type)![1]!;
  const ask = (type: string, inner: Record<string, unknown>, createdVia: 'sdk' | 'cc-api', at0 = 0) => {
    const id = withStackScope(v13, () =>
      withNameGeneration({ logicalId: 'Thing', generation: at0 }, () => generatedNameFor(type, 'Thing'))
    );
    return atNext({
      logicalId: 'Thing',
      oldResourceType: type,
      newResourceType: type,
      createdVia,
      desiredProperties: { DatabaseName: 'db', [block(type)]: inner },
      physicalId: type === 'AWS::Glue::Table' ? `db|${id}` : id,
    });
  };

  it('the population is every nested generated name', () => {
    expect([...nested].sort()).toEqual([
      'AWS::Budgets::Budget',
      'AWS::Glue::Connection',
      'AWS::Glue::Database',
      'AWS::Glue::Table',
    ]);
  });

  it.each(['sdk', 'cc-api'] as const)('an un-named one moves to the next generation via %s', (via) => {
    for (const type of nested) {
      // The database's own top-level name spelling is `DatabaseName`.
      if (type === 'AWS::Glue::Database') continue;
      for (const inner of [{}, { [leaf(type)]: '' }]) {
        const change = ask(type, inner, via);
        const next = withStackScope(v13, () =>
          withNameGeneration({ logicalId: 'Thing', generation: 1 }, () => generatedNameFor(type, 'Thing'))
        );
        expect(change, type).toMatchObject({
          property: `${block(type)}.${leaf(type)}`,
          desiredName: next,
          generated: true,
        });
      }
      expect(ask(type, { [leaf(type)]: 'mine' }, via), type).toBeUndefined();
      expect(ask(type, {}, via, 1), type).toBeUndefined();
    }
    const db = 'AWS::Glue::Database';
    const move = (desiredProperties: Record<string, unknown>) =>
      atNext({ logicalId: 'Db', oldResourceType: db, newResourceType: db, createdVia: via, desiredProperties, physicalId: 'old' });
    expect(move({ DatabaseInput: {} })?.desiredName).toBe(`app-db-${stackInstanceNameSuffix(ID, 'Db', 1)}`);
    expect(move({ DatabaseInput: {}, DatabaseName: 'top' })).toBeUndefined();
    expect(move({ DatabaseInput: { Name: 'mine' } })).toBeUndefined();
  });

  it('an id that only ends in the next name still moves, the whole id under its scope does not', () => {
    for (const type of nested) {
      const next = withStackScope(v13, () =>
        withNameGeneration({ logicalId: 'Thing', generation: 1 }, () => generatedNameFor(type, 'Thing'))
      );
      const at = (physicalId: string, oldVia: 'sdk' | 'cc-api' = 'sdk') =>
        atNext({
          oldVia,
          logicalId: 'Thing',
          oldResourceType: type,
          newResourceType: type,
          createdVia: 'sdk',
          desiredProperties: {
            CatalogId: '1',
            ...(type === 'AWS::Glue::Table' && { DatabaseName: 'DB' }),
            [block(type)]: {},
          },
          physicalId,
        });
      expect(at(`archive|${next}`)?.desiredName, type).toBe(next);
      expect(at(`1|archive|${next}`)?.desiredName, type).toBe(next);
      const [whole, viaCc] = {
        'AWS::Glue::Table': [`db|${next}`, `1|db|${next}`],
        'AWS::Glue::Connection': [next, `1|${next}`],
        'AWS::Glue::Database': [next, next],
        'AWS::Budgets::Budget': [next, undefined],
      }[type] as [string, string | undefined];
      expect(at(whole), type).toBeUndefined();
      if (viaCc !== undefined) expect(at(viaCc, 'cc-api'), type).toBeUndefined();
      expect(at(`1|${whole}`, 'sdk')?.desiredName, type).toBe(next);
      // Glue folds database and table names.
      const folds = type === 'AWS::Glue::Table' || type === 'AWS::Glue::Database';
      expect(at(whole.toUpperCase()) === undefined, type).toBe(folds);
    }
  });

  it('a declared rename to the end of the old id moves, not to the whole of it', () => {
    const type = 'AWS::Glue::Connection';
    const ask = (physicalId: string) =>
      replacementNameKeyMoves({
        resourceType: type,
        desiredProperties: { CatalogId: '1', ConnectionInput: { Name: 'orders' } },
        recorded: { CatalogId: '1', ConnectionInput: { Name: 'archive|orders' } },
        observed: undefined,
        physicalId,
      });
    expect(ask('archive|orders')?.desiredName).toBe('orders');
    expect(ask('orders')).toBeUndefined();
  });

  it('on a stack without an instance id, only a resource imported under another name moves', () => {
    const legacy = { stackName: 'App', stackInstanceId: undefined, nameGenerations: undefined };
    for (const type of nested) {
      withStackScope(legacy, () => {
        const own = generatedNameFor(type, 'Thing');
        const at = (physicalId: string, oldVia: 'sdk' | 'cc-api' = 'sdk') =>
          replacementGeneratedNameMoves({
            logicalId: 'Thing',
            oldResourceType: type,
            newResourceType: type,
            createdVia: 'sdk',
            oldVia,
            desiredProperties: {
              ...(type === 'AWS::Glue::Table' && { DatabaseName: 'db' }),
              [block(type)]: {},
            },
            physicalId,
          });
        expect(at(type === 'AWS::Glue::Table' ? `db|${own}` : own), type).toBeUndefined();
        expect(at('imported')?.desiredName, type).toBe(own);
        // A Cloud Control budget id does not show the name, so the order stays.
        if (type === 'AWS::Budgets::Budget') expect(at('opaque', 'cc-api')).toBeUndefined();
      });
    }
  });
});

describe('generatedReplacementHolderAdvice', () => {
  const base = {
    stackName: 'App',
    logicalId: 'Table',
    change: { desiredName: 'App-Table-abc', generated: true as const },
    oldPhysicalId: 'App-Table-old',
    oldResourceType: 'AWS::DynamoDB::Table',
    mask: (text: string) => text,
  };
  it('names the import command for a top-level stack', () => {
    const text = generatedReplacementHolderAdvice(base);
    expect(text).toContain("cdkd import App --resource 'Table=App-Table-abc'");
    expect(text).toContain('delete App-Table-old by hand');
  });
  it('a nested child names the top-level stack, never an unrunnable command', () => {
    const text = generatedReplacementHolderAdvice({ ...base, stackName: 'App~Child' });
    expect(text).toContain('through the top-level stack');
    expect(text).not.toContain('cdkd import App~Child');
  });
  it('a command the mask would change is withheld', () => {
    const text = generatedReplacementHolderAdvice({
      ...base,
      mask: (t: string) => t.replaceAll('App-Table-abc', '***'),
    });
    expect(text).toContain('adopt it with `cdkd import`');
    expect(text).not.toContain('App-Table-abc');
  });
  it('says nothing for a name that is not a generated move', () => {
    expect(generatedReplacementHolderAdvice({ ...base, change: { desiredName: 'x' } })).toBe('');
    expect(generatedReplacementHolderAdvice({ ...base, change: undefined })).toBe('');
  });
});

describe('planOrphanAdoption on a stack with an instance id', () => {
  const record: StackOrphanRecord = {
    logicalId: 'Kept',
    orphanedAt: 1,
    state: {
      physicalId: name('Kept', 0),
      resourceType: 'AWS::SQS::Queue',
      properties: {},
    },
  };
  const template = {
    Resources: { Kept: { Type: 'AWS::SQS::Queue', Properties: {} } },
  } as unknown as CloudFormationTemplate;
  const plan = (newScheme: boolean, managed: string[] = []) => {
    const provider = { import: vi.fn(async () => ({ physicalId: name('Kept', 0), attributes: {} })) };
    return {
      provider,
      result: planOrphanAdoption({
        records: [record],
        managedLogicalIds: new Set(managed),
        template,
        stackName: 'App',
        region: 'us-east-1',
        getProvider: () => provider as never,
        nameProperties: () => ['QueueName'],
        readSiblingClaims: async () => new Set(),
        logger: { debug: () => undefined },
        newScheme,
      }),
    };
  };

  it('takes nothing back, reads nothing from AWS, and keeps the record without a warning', async () => {
    // Its create asks for a new name, so nothing collides; the rollback that
    // kept it listed it.
    const { provider, result } = plan(true);
    const outcome = await result;
    expect(outcome.adopted).toEqual({});
    expect(outcome.remaining).toEqual([record]);
    expect(outcome.warnings).toEqual([]);
    expect(provider.import).not.toHaveBeenCalled();
  });

  it('drops the record once its logical id is managed again, silently', async () => {
    const outcome = await plan(true, ['Kept']).result;
    expect(outcome.remaining).toEqual([]);
    expect(outcome.warnings).toEqual([]);
  });

  it('keeps the record, silently, whether or not the template declares it again', async () => {
    const run = async (resources: Record<string, unknown>) => {
      const outcome = await planOrphanAdoption({
        records: [record],
        managedLogicalIds: new Set(),
        template: { Resources: resources } as unknown as CloudFormationTemplate,
        stackName: 'App',
        region: 'us-east-1',
        getProvider: () => ({}) as never,
        nameProperties: () => ['QueueName'],
        readSiblingClaims: async () => new Set(),
        logger: { debug: () => undefined },
        newScheme: true,
      });
      return outcome;
    };
    const undeclared = await run({});
    expect(undeclared.warnings).toEqual([]);
    expect(undeclared.remaining).toEqual([record]);
    const retyped = await run({ Kept: { Type: 'AWS::SNS::Topic', Properties: {} } });
    expect(retyped.warnings).toEqual([]);
    expect(retyped.remaining).toEqual([record]);
  });

  it('a legacy stack still adopts (unchanged)', async () => {
    const { provider, result } = plan(false);
    const outcome = await result;
    expect(Object.keys(outcome.adopted)).toEqual(['Kept']);
    expect(provider.import).toHaveBeenCalled();
  });
});

describe('isReplacementNameRefusal (a refused replacement keeps its generation)', () => {
  const refusal = () => new CdkdError('refused', 'NAMED_REPLACEMENT_COLLISION');
  const wrap = (logicalId: string, cause: Error) =>
    new ProvisioningError(`Failed to update resource ${logicalId}`, 'AWS::ECR::Repository', logicalId, undefined, cause);

  it("reads the refusal under the row's own wrap", () => {
    expect(isReplacementNameRefusal(refusal(), 'Repo')).toBe(true);
    expect(isReplacementNameRefusal(wrap('Repo', refusal()), 'Repo')).toBe(true);
  });

  it('any other failure is not a refusal: the record still moves past its generation', () => {
    expect(isReplacementNameRefusal(new CdkdError('boom', 'PROVISIONING_ERROR'), 'Repo')).toBe(false);
    expect(isReplacementNameRefusal(wrap('Repo', new Error('throttled')), 'Repo')).toBe(false);
    expect(isReplacementNameRefusal(undefined, 'Repo')).toBe(false);
  });

  it("stops at a link naming another logical id (a nested child's refusal under the parent row)", () => {
    expect(isReplacementNameRefusal(wrap('Child', wrap('Inner', refusal())), 'Child')).toBe(false);
  });
});
