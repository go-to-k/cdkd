import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetTableCommand, UpdateTableCommand } from '@aws-sdk/client-glue';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-glue', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-glue')>('@aws-sdk/client-glue');
  return {
    ...actual,
    GlueClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ ...childLogger, child: () => childLogger }) };
});

import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';
import {
  canonicalizeViewDefinitionForDrift,
  isValidatedViewWithoutSpark,
  viewDefinitionAsCfn,
  viewRevertPlan,
} from '../../../src/provisioning/providers/glue/view-definition.js';
import {
  stampAcceptedLateReadPaths,
  stampLateReadPaths,
  withLateReadPathsHealed,
} from '../../../src/provisioning/late-read-paths.js';

/**
 * go-to-k/cdkd#8457: the shapes are the ones GetTable / UpdateTable answered
 * (us-east-1, 2026-12-17, throwaway views).
 */
const DEFINER = 'arn:aws:iam::123456789012:role/definer';
const SQL = 'select id from db.base';
const PRESTO = '/* Presto View: eyJvcmlnaW5hbFNxbCI6IlNFTEVDVCBpZCJ9 */';
const READ_VIEW = {
  IsProtected: true,
  IsManaged: false,
  Definer: DEFINER,
  ViewVersionId: 0,
  SubObjects: ['arn:aws:glue:us-east-1:123456789012:table/db/base'],
  SubObjectVersionIds: [],
  Representations: [
    { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL, IsStale: false },
    {
      Dialect: 'ATHENA',
      DialectVersion: '3',
      ViewOriginalText: PRESTO,
      ViewExpandedText: '/* Presto View */',
      IsStale: false,
    },
  ],
};
const ATHENA = { Dialect: 'ATHENA', DialectVersion: '3', ViewOriginalText: SQL, ValidationConnection: 'conn' };
const SPARK = { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL };

describe('viewDefinitionAsCfn (go-to-k/cdkd#8457)', () => {
  it('keeps a SPARK representation as read, only Dialect / DialectVersion of an ATHENA one', () => {
    expect(viewDefinitionAsCfn(READ_VIEW)).toStrictEqual({
      Definer: DEFINER,
      IsProtected: true,
      SubObjects: READ_VIEW.SubObjects,
      Representations: [
        { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL },
        { Dialect: 'ATHENA', DialectVersion: '3' },
      ],
    });
  });

  it('keeps a declared SPARK ViewExpandedText, and never a ValidationConnection', () => {
    const read = { Representations: [{ ...SPARK, ViewExpandedText: SQL, ValidationConnection: 'x' }] };
    expect(viewDefinitionAsCfn(read)).toStrictEqual({
      Representations: [{ ...SPARK, ViewExpandedText: SQL }],
    });
  });

  it('is undefined for a table holding no view definition', () => {
    expect(viewDefinitionAsCfn(undefined)).toBeUndefined();
    expect(viewDefinitionAsCfn({})).toBeUndefined();
  });

  it('readCurrentState reports it under TableInput', async () => {
    mockSend.mockReset().mockResolvedValue({
      Table: { Name: 'v', TableType: 'VIRTUAL_VIEW', ViewDefinition: READ_VIEW },
    });
    const read = (await new GlueProvider().readCurrentState('db|v', 'V', 'AWS::Glue::Table', {})) as {
      TableInput: Record<string, unknown>;
    };
    expect(read.TableInput['ViewDefinition']).toStrictEqual(viewDefinitionAsCfn(READ_VIEW));
  });
});

describe('canonicalizeViewDefinitionForDrift (go-to-k/cdkd#8457)', () => {
  const bag = (view: Record<string, unknown>) => ({ DatabaseName: 'db', TableInput: { Name: 'v', ViewDefinition: view } });

  it('makes a template declared ATHENA first equal to the read', () => {
    const template = bag({
      Definer: DEFINER,
      SubObjects: [...READ_VIEW.SubObjects],
      Representations: [ATHENA, SPARK],
    });
    const read = bag(viewDefinitionAsCfn(READ_VIEW)!);
    const canonical = (b: Record<string, unknown>) =>
      (canonicalizeViewDefinitionForDrift(b)['TableInput'] as Record<string, unknown>)['ViewDefinition'];
    expect((canonical(template) as Record<string, unknown>)['Representations']).toStrictEqual(
      (canonical(read) as Record<string, unknown>)['Representations']
    );
    expect((canonical(template) as Record<string, unknown>)['Representations']).toStrictEqual([
      { Dialect: 'ATHENA', DialectVersion: '3' },
      { Dialect: 'SPARK', DialectVersion: '1.0', ViewOriginalText: SQL },
    ]);
  });

  it('keeps a SPARK representation text, so a change to it stays compared', () => {
    const changed = bag({ Representations: [{ ...SPARK, ViewOriginalText: 'select 2' }] });
    const original = bag({ Representations: [SPARK] });
    expect(canonicalizeViewDefinitionForDrift(changed)).not.toStrictEqual(
      canonicalizeViewDefinitionForDrift(original)
    );
  });

  it('sorts SubObjects, and returns the input by identity when nothing applies', () => {
    const sorted = bag({ SubObjects: ['a', 'b'], Representations: [SPARK] });
    expect(canonicalizeViewDefinitionForDrift(sorted)).toBe(sorted);
    const unsorted = bag({ SubObjects: ['b', 'a'] });
    const out = canonicalizeViewDefinitionForDrift(unsorted);
    expect(((out['TableInput'] as Record<string, unknown>)['ViewDefinition'] as Record<string, unknown>)['SubObjects']).toEqual(['a', 'b']);
    expect((unsorted.TableInput.ViewDefinition as Record<string, unknown>)['SubObjects']).toEqual(['b', 'a']);
    const plain = { DatabaseName: 'db', TableInput: { Name: 't' } };
    expect(canonicalizeViewDefinitionForDrift(plain)).toBe(plain);
  });

  it('is the provider hook for tables only', () => {
    const provider = new GlueProvider();
    const template = bag({ Representations: [ATHENA] });
    expect(provider.canonicalizeDriftProperties!('AWS::Glue::Table', template)).not.toBe(template);
    expect(provider.canonicalizeDriftProperties!('AWS::Glue::Database', template)).toBe(template);
    expect(provider.getDriftLateReadPaths!('AWS::Glue::Table')).toEqual(['TableInput.ViewDefinition']);
    expect(provider.getDriftLateReadPaths!('AWS::Glue::Database')).toEqual([]);
  });
});

describe('isValidatedViewWithoutSpark (go-to-k/cdkd#8457)', () => {
  it('a validated view without SPARK only', () => {
    expect(isValidatedViewWithoutSpark({ Representations: [ATHENA] })).toBe(true);
    expect(isValidatedViewWithoutSpark({ Representations: [ATHENA, SPARK] })).toBe(false);
    expect(isValidatedViewWithoutSpark({ Representations: [{ ...ATHENA, ValidationConnection: undefined }] })).toBe(false);
    expect(isValidatedViewWithoutSpark({ Representations: [] })).toBe(false);
    expect(isValidatedViewWithoutSpark(undefined)).toBe(false);
  });
});

describe('viewRevertPlan (go-to-k/cdkd#8457)', () => {
  const SD = { Columns: [{ Name: 'id', Type: 'bigint' }] };
  const read = (reps: unknown[], extra: Record<string, unknown> = {}) => ({
    Name: 'v',
    StorageDescriptor: SD,
    ViewDefinition: { Definer: DEFINER, IsProtected: true, Representations: reps },
    ...extra,
  });

  it('sends a table that is no view, as before', () => {
    expect(viewRevertPlan({ Name: 't' }, { Name: 't' })).toEqual({ kind: 'send' });
  });

  it('keeps an unchanged view, whatever its dialects or key order', () => {
    for (const reps of [[SPARK], [{ Dialect: 'ATHENA', DialectVersion: '3' }], [SPARK, { Dialect: 'ATHENA', DialectVersion: '3' }]]) {
      const live = read(reps);
      const reordered = { ...live, ViewDefinition: { Representations: [...reps].reverse(), IsProtected: true, Definer: DEFINER } };
      expect(viewRevertPlan(reordered, live)).toEqual({ kind: 'keep-live-view' });
    }
  });

  it('sends a changed SPARK-only view; refuses a changed view holding another dialect', () => {
    expect(viewRevertPlan(read([{ ...SPARK, ViewOriginalText: 'select 1' }]), read([SPARK]))).toEqual({ kind: 'send' });
    const athena = { Dialect: 'ATHENA', DialectVersion: '3' };
    const plan = viewRevertPlan(read([athena], { ViewDefinition: { Definer: DEFINER, IsProtected: false, Representations: [athena] } }), read([athena]));
    expect(plan.kind).toBe('refuse');
    expect(plan.kind === 'refuse' && plan.why).toContain('other than SPARK');
    expect(plan.kind === 'refuse' && plan.why).toContain("'cdkd drift --accept'");
  });

  it('refuses a baseline without the live view', () => {
    const live = read([SPARK]);
    const { ViewDefinition: _v, ...noView } = live;
    expect(viewRevertPlan(noView, live)).toMatchObject({ kind: 'refuse' });
  });

  it('a storage descriptor changed without the view: sent with a SPARK-only view, refused otherwise', () => {
    const spark = read([SPARK]);
    expect(viewRevertPlan({ ...spark, StorageDescriptor: { Columns: [] } }, spark)).toEqual({ kind: 'send' });
    const multi = read([SPARK, { Dialect: 'ATHENA', DialectVersion: '3' }]);
    expect(viewRevertPlan({ ...multi, StorageDescriptor: { Columns: [] } }, multi)).toMatchObject({ kind: 'refuse' });
  });
});

describe('a view update (go-to-k/cdkd#8457)', () => {
  const LIVE_SD = { Columns: [{ Name: 'id', Type: 'bigint' }], Compressed: false, NumberOfBuckets: 0 };

  async function updateRequest(
    tableInput: Record<string, unknown>,
    context?: Record<string, unknown>,
    previous: Record<string, unknown> = tableInput
  ): Promise<Record<string, unknown>> {
    mockSend.mockReset().mockImplementation(async (command: unknown) =>
      command instanceof GetTableCommand
        ? { Table: { Name: 'v', DatabaseName: 'db', VersionId: '7', StorageDescriptor: LIVE_SD } }
        : {}
    );
    await new GlueProvider().update(
      'V',
      'db|v',
      'AWS::Glue::Table',
      { DatabaseName: 'db', TableInput: tableInput },
      { DatabaseName: 'db', TableInput: previous },
      context
    );
    const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTableCommand);
    return call![0].input as Record<string, unknown>;
  }
  const tableInputOf = (input: Record<string, unknown>) => input['TableInput'] as Record<string, unknown>;

  it('a deploy of an ATHENA-only validated view carries no live StorageDescriptor (AWS refuses one)', async () => {
    const sent = tableInputOf(
      await updateRequest({
        Name: 'v',
        Description: 'd',
        ViewDefinition: { Definer: DEFINER, Representations: [ATHENA] },
      })
    );
    expect(sent['StorageDescriptor']).toBeUndefined();
    expect(sent['ViewDefinition']).toStrictEqual({ Definer: DEFINER, Representations: [ATHENA] });
  });

  it('a deploy of a view with a SPARK representation still carries the live members', async () => {
    const sent = tableInputOf(
      await updateRequest({
        Name: 'v',
        StorageDescriptor: { Columns: LIVE_SD.Columns },
        ViewDefinition: { Definer: DEFINER, Representations: [ATHENA, SPARK] },
      })
    );
    expect(sent['StorageDescriptor']).toStrictEqual(LIVE_SD);
  });

  it('a revert of other drift on an unchanged view sends neither the view nor its storage descriptor', async () => {
    const view = { Definer: DEFINER, IsProtected: true, SubObjects: ['s'], Representations: [{ Dialect: 'ATHENA', DialectVersion: '3' }] };
    const live = { Name: 'v', Description: 'live', StorageDescriptor: LIVE_SD, ViewDefinition: view };
    const input = await updateRequest({ ...live, Description: 'recorded' }, { desiredFromAwsReadback: true }, live);
    expect(tableInputOf(input)['ViewDefinition']).toBeUndefined();
    expect(tableInputOf(input)['StorageDescriptor']).toBeUndefined();
    expect(tableInputOf(input)['Description']).toBe('recorded');
    expect(input['ViewUpdateAction']).toBeUndefined();
  });

  it('a revert of a changed SPARK view sends the view with its storage descriptor', async () => {
    const live = { Name: 'v', StorageDescriptor: LIVE_SD, ViewDefinition: { Definer: DEFINER, SubObjects: [], Representations: [SPARK] } };
    const desired = { ...live, ViewDefinition: { ...live.ViewDefinition, Representations: [{ ...SPARK, ViewOriginalText: 'select 1' }] } };
    const input = await updateRequest(desired, { desiredFromAwsReadback: true }, live);
    expect(tableInputOf(input)['ViewDefinition']).toStrictEqual(desired.ViewDefinition);
    expect(tableInputOf(input)['StorageDescriptor']).toStrictEqual(LIVE_SD);
    expect(input['ViewUpdateAction']).toBe('ADD_OR_REPLACE');
  });

  it('a revert of a changed ATHENA view is refused before any call; the same deploy is not', async () => {
    const athena = { Dialect: 'ATHENA', DialectVersion: '3' };
    const live = { Name: 'v', ViewDefinition: { Definer: DEFINER, IsProtected: true, Representations: [athena] } };
    const desired = { ...live, ViewDefinition: { ...live.ViewDefinition, Definer: 'arn:aws:iam::123456789012:role/other' } };
    await expect(updateRequest(desired, { desiredFromAwsReadback: true }, live)).rejects.toThrow(
      'drift --revert not sent'
    );
    expect(mockSend).not.toHaveBeenCalled();
    await expect(updateRequest(desired, undefined, live)).resolves.toBeDefined();
  });
});

describe('late-read paths (go-to-k/cdkd#8456)', () => {
  const provider = { getDriftLateReadPaths: () => ['TableInput.ViewDefinition'] };
  const aws = { TableInput: { Name: 'v', ViewDefinition: { Definer: DEFINER } } };

  it('a capture stamps the declared paths on its own route only', () => {
    const record: Parameters<typeof stampLateReadPaths>[0] = {
      resourceType: 'AWS::Glue::Table',
      observedProperties: aws,
    };
    stampLateReadPaths(record, provider, 'sdk');
    // The read returned the view: nothing is unset.
    expect(record.lateReadPathsUnsetAtCapture).toBeUndefined();
    record.observedProperties = { TableInput: { Name: 't' } };
    stampLateReadPaths(record, provider, 'sdk');
    expect(record.lateReadPathsUnsetAtCapture).toEqual(['TableInput.ViewDefinition']);
    stampLateReadPaths(record, provider, 'cc-api');
    expect(record.lateReadPathsUnsetAtCapture).toBeUndefined();
    const unread: Parameters<typeof stampLateReadPaths>[0] = {
      resourceType: 'AWS::Glue::Table',
      lateReadPathsUnsetAtCapture: ['TableInput.ViewDefinition'],
    };
    stampLateReadPaths(unread, provider, 'sdk');
    expect(unread.lateReadPathsUnsetAtCapture).toBeUndefined();
  });

  it('--accept lists a path its seeded or accepted baseline lacks, and drops one it holds', () => {
    const lacking = { TableInput: { Name: 't' } };
    const seeded: Parameters<typeof stampAcceptedLateReadPaths>[0] = { resourceType: 'T', observedProperties: lacking };
    stampAcceptedLateReadPaths(seeded, provider, true, []);
    expect(seeded.lateReadPathsUnsetAtCapture).toEqual(['TableInput.ViewDefinition']);
    const other: Parameters<typeof stampAcceptedLateReadPaths>[0] = { resourceType: 'T', observedProperties: lacking };
    stampAcceptedLateReadPaths(other, provider, false, ['TableInput.Description']);
    expect(other.lateReadPathsUnsetAtCapture).toBeUndefined();
    const removal: Parameters<typeof stampAcceptedLateReadPaths>[0] = { resourceType: 'T', observedProperties: lacking };
    stampAcceptedLateReadPaths(removal, provider, false, ['TableInput.ViewDefinition']);
    expect(removal.lateReadPathsUnsetAtCapture).toEqual(['TableInput.ViewDefinition']);
    const added: Parameters<typeof stampAcceptedLateReadPaths>[0] = {
      resourceType: 'T',
      observedProperties: aws,
      lateReadPathsUnsetAtCapture: ['TableInput.ViewDefinition'],
    };
    stampAcceptedLateReadPaths(added, provider, false, ['TableInput.ViewDefinition']);
    expect(added.lateReadPathsUnsetAtCapture).toBeUndefined();
  });

  it('an unstamped baseline lacking the block takes the live one; a stamped one does not', () => {
    const baseline = { TableInput: { Name: 'v' } };
    const healed = withLateReadPathsHealed({ resourceType: 'AWS::Glue::Table', observedProperties: baseline }, provider, baseline, aws);
    expect(healed).toStrictEqual(aws);
    expect(baseline).toStrictEqual({ TableInput: { Name: 'v' } });
    const stamped = { resourceType: 'AWS::Glue::Table', observedProperties: baseline, lateReadPathsUnsetAtCapture: ['TableInput.ViewDefinition'] };
    expect(withLateReadPathsHealed(stamped, provider, baseline, aws)).toBe(baseline);
    // A template baseline is compared as it is.
    expect(withLateReadPathsHealed({ resourceType: 'AWS::Glue::Table' }, provider, baseline, aws)).toBe(baseline);
  });

  it('a baseline holding the block, or no container, or a live read without it, is left as it is', () => {
    const record = { resourceType: 'AWS::Glue::Table', observedProperties: {} };
    const holding = { TableInput: { Name: 'v', ViewDefinition: { Definer: 'other' } } };
    expect(withLateReadPathsHealed(record, provider, holding, aws)).toBe(holding);
    const noContainer = { DatabaseName: 'db' };
    expect(withLateReadPathsHealed(record, provider, noContainer, aws)).toBe(noContainer);
    const baseline = { TableInput: { Name: 'v' } };
    expect(withLateReadPathsHealed(record, provider, baseline, { TableInput: { Name: 'v' } })).toBe(baseline);
    expect(withLateReadPathsHealed(record, undefined, baseline, aws)).toBe(baseline);
  });
});
