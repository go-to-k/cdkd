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
      config: { region: () => Promise.resolve('us-west-2') },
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
  STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS,
  VIEW_UPDATE_ACTION,
} from '../../../src/provisioning/providers/glue/table-write.js';
import { loadSchemaFixture } from './_property-coverage-utils.js';

/**
 * go-to-k/cdkd#7871: every update of a Glue multi-dialect view (no
 * `ViewUpdateAction`) and of a schema-registry table (registry-derived
 * `Columns` carried back beside `SchemaReference`) was refused by AWS.
 *
 * Expected requests are CloudFormation's own, read from the CloudTrail
 * `UpdateTable` events `cloudformation.amazonaws.com` sent in the #7683
 * batch-7 measurement (us-west-2, 2026-12-08): `viewUpdateAction:
 * "ADD_OR_REPLACE"` beside every `viewDefinition`, and a `storageDescriptor`
 * holding the template's `schemaReference` with no `columns`.
 */

const fixture = loadSchemaFixture('AWS::Glue::Table') as unknown as {
  nestedPropertyPaths: Record<string, string[]>;
};
const tableInputPaths = fixture.nestedPropertyPaths['TableInput']!;
/** Every top-level CFn `TableInput` member, from the schema fixture. */
const TABLE_INPUT_MEMBERS = tableInputPaths.filter((p) => !p.includes('.')).sort();
/** Every CFn `StorageDescriptor` member, from the schema fixture. */
const SD_MEMBERS = tableInputPaths
  .filter((p) => p.startsWith('StorageDescriptor.') && p.split('.').length === 2)
  .map((p) => p.slice('StorageDescriptor.'.length))
  .sort();

const VIEW_DEFINITION = {
  Definer: 'arn:aws:iam::123456789012:role/definer',
  Representations: [
    {
      Dialect: 'SPARK',
      DialectVersion: '1.0',
      ViewOriginalText: 'select a from db.tgt',
      ViewExpandedText: 'select a from db.tgt',
    },
  ],
};

/** A value for every CFn `TableInput` member; the ratchet below keeps it complete. */
const TABLE_INPUT_SAMPLES: Record<string, unknown> = {
  Description: 'd',
  Name: 'tbl',
  Owner: 'o',
  Parameters: { k: 'v' },
  PartitionKeys: [{ Name: 'dt', Type: 'string' }],
  Retention: 1,
  StorageDescriptor: { Columns: [{ Name: 'a', Type: 'string' }] },
  TableType: 'EXTERNAL_TABLE',
  TargetTable: { CatalogId: '123456789012', DatabaseName: 'db', Name: 'tgt' },
  ViewDefinition: VIEW_DEFINITION,
  ViewExpandedText: 'select 1',
  ViewOriginalText: 'select 1',
};

/** A value for every CFn `StorageDescriptor` member, as `GetTable` answers it. */
const SD_SAMPLES: Record<string, unknown> = {
  BucketColumns: ['a'],
  Columns: [{ Name: 'a', Type: 'string', Comment: '' }],
  Compressed: false,
  InputFormat: 'in',
  Location: 's3://bucket/t/',
  NumberOfBuckets: 0,
  OutputFormat: 'out',
  Parameters: { sp: 'x' },
  SchemaReference: { SchemaId: { RegistryName: 'reg', SchemaName: 'sch' }, SchemaVersionNumber: 1 },
  SerdeInfo: { SerializationLibrary: 'lib' },
  SkewedInfo: { SkewedColumnNames: ['a'] },
  SortColumns: [],
  StoredAsSubDirectories: false,
};
/** The template's spelling of the same members (a different value, so the template's wins visibly). */
const templateValue = (member: string): unknown =>
  member === 'Columns'
    ? [{ Name: 'tpl', Type: 'int' }]
    : member === 'SchemaReference'
      ? { SchemaId: { RegistryName: 'treg', SchemaName: 'tsch' }, SchemaVersionNumber: 2 }
      : SD_SAMPLES[member];

function armLive(table: Record<string, unknown>): void {
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetTableCommand) {
      return { Table: { Name: 'tbl', DatabaseName: 'db', VersionId: '7', ...table } };
    }
    return {};
  });
}

async function updateRequest(
  tableInput: Record<string, unknown>,
  previousTableInput: Record<string, unknown>
): Promise<Record<string, unknown>> {
  await new GlueProvider().update(
    'T',
    'db|tbl',
    'AWS::Glue::Table',
    { DatabaseName: 'db', TableInput: tableInput },
    { DatabaseName: 'db', TableInput: previousTableInput }
  );
  const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateTableCommand);
  expect(call).toBeDefined();
  return call![0].input as Record<string, unknown>;
}

const sdOf = (input: Record<string, unknown>): Record<string, unknown> | undefined =>
  (input['TableInput'] as { StorageDescriptor?: Record<string, unknown> }).StorageDescriptor;

beforeEach(() => {
  mockSend.mockReset();
});

describe('Glue Table update request shape (#7871)', () => {
  it('the samples cover every TableInput and StorageDescriptor member of the schema', () => {
    expect(Object.keys(TABLE_INPUT_SAMPLES).sort()).toEqual(TABLE_INPUT_MEMBERS);
    expect(Object.keys(SD_SAMPLES).sort()).toEqual(SD_MEMBERS);
    for (const { derived, source } of STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS) {
      expect(SD_MEMBERS).toContain(derived);
      expect(SD_MEMBERS).toContain(source);
    }
  });

  it('sends the measured view update: ADD_OR_REPLACE beside the ViewDefinition', async () => {
    armLive({
      TableType: 'VIRTUAL_VIEW',
      StorageDescriptor: { Columns: [{ Name: 'a', Type: 'string' }] },
      ViewDefinition: { ...VIEW_DEFINITION, IsProtected: true },
    });
    const template = {
      Name: 'tbl',
      TableType: 'VIRTUAL_VIEW',
      StorageDescriptor: { Columns: [{ Name: 'a', Type: 'string' }] },
      ViewDefinition: VIEW_DEFINITION,
    };
    const input = await updateRequest(template, {
      ...template,
      ViewDefinition: { ...VIEW_DEFINITION, IsProtected: true },
    });
    expect(VIEW_UPDATE_ACTION).toBe('ADD_OR_REPLACE');
    expect(input['ViewUpdateAction']).toBe('ADD_OR_REPLACE');
    expect((input['TableInput'] as Record<string, unknown>)['ViewDefinition']).toEqual(
      VIEW_DEFINITION
    );
  });

  // Population: one update per CFn TableInput member — the action rides
  // exactly when the request carries a ViewDefinition, as CloudFormation's.
  it.each(TABLE_INPUT_MEMBERS)(
    'TableInput.%s: ViewUpdateAction only beside a ViewDefinition',
    async (member) => {
      armLive({});
      const template = { Name: 'tbl', [member]: TABLE_INPUT_SAMPLES[member] };
      const input = await updateRequest(template, template);
      const tableInput = input['TableInput'] as Record<string, unknown>;
      if (member === 'ViewDefinition') {
        expect(tableInput['ViewDefinition']).toBeDefined();
        expect(input['ViewUpdateAction']).toBe(VIEW_UPDATE_ACTION);
      } else {
        expect(tableInput['ViewDefinition']).toBeUndefined();
        expect(input).not.toHaveProperty('ViewUpdateAction');
      }
    }
  );

  it('sends the measured schema-registry update: SchemaReference without the derived Columns', async () => {
    const schemaReference = SD_SAMPLES['SchemaReference'];
    armLive({ StorageDescriptor: { ...SD_SAMPLES } });
    const template = { Name: 'tbl', Description: 'x', StorageDescriptor: { SchemaReference: schemaReference } };
    const input = await updateRequest(template, { ...template, Description: undefined });
    const sd = sdOf(input)!;
    expect(sd['SchemaReference']).toEqual(schemaReference);
    expect(sd).not.toHaveProperty('Columns');
  });

  // Population: every subset of at most two template-declared members, with
  // the previous template either equal or also declaring each exclusive
  // pair's source; the live block holds every member.
  const declaredSets: string[][] = [[]];
  for (let i = 0; i < SD_MEMBERS.length; i++) {
    declaredSets.push([SD_MEMBERS[i]!]);
    for (let j = i + 1; j < SD_MEMBERS.length; j++) declaredSets.push([SD_MEMBERS[i]!, SD_MEMBERS[j]!]);
  }
  const cases: Array<[string, string[], string[] | undefined]> = [];
  for (const declared of declaredSets) {
    cases.push([`declared [${declared.join(',')}]`, declared, declared]);
    for (const { source } of STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS) {
      if (!declared.includes(source)) {
        cases.push([`declared [${declared.join(',')}], previous +${source}`, declared, [...declared, source]]);
      }
    }
  }
  cases.push(['StorageDescriptor undeclared on both sides', [], undefined]);

  // The other half: a live block WITHOUT the source (an Iceberg / crawler
  // table) keeps its carried derived member (#1479) whenever neither template
  // side declares the source.
  const sourceFreeCases: Array<[string, string[] | undefined]> = [
    ['StorageDescriptor undeclared on both sides', undefined],
    ...declaredSets
      .filter((d) =>
        STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS.every(
          ({ derived, source }) => !d.includes(derived) && !d.includes(source)
        )
      )
      .map((d): [string, string[]] => [`declared [${d.join(',')}]`, d]),
  ];
  it.each(sourceFreeCases)('%s, live without the source: the derived member is still carried', async (_l, declared) => {
    for (const { derived, source } of STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS) {
      mockSend.mockReset();
      const live = { ...SD_SAMPLES };
      delete live[source];
      armLive({ StorageDescriptor: live });
      const tableInput: Record<string, unknown> =
        declared === undefined
          ? { Name: 'tbl' }
          : { Name: 'tbl', StorageDescriptor: Object.fromEntries(declared.map((m) => [m, templateValue(m)])) };
      const sd = sdOf(await updateRequest(tableInput, tableInput)) ?? {};
      expect(sd[derived]).toEqual(SD_SAMPLES[derived]);
      expect(sd).not.toHaveProperty(source);
    }
  });

  it.each(cases)('%s: no carried member collides; the template wins', async (_l, declared, previous) => {
    armLive({ StorageDescriptor: { ...SD_SAMPLES } });
    const sdFrom = (members: string[]) =>
      Object.fromEntries(members.map((m) => [m, templateValue(m)]));
    const template: Record<string, unknown> =
      previous === undefined ? { Name: 'tbl' } : { Name: 'tbl', StorageDescriptor: sdFrom(declared) };
    const prev: Record<string, unknown> =
      previous === undefined ? { Name: 'tbl' } : { Name: 'tbl', StorageDescriptor: sdFrom(previous) };
    const sd = sdOf(await updateRequest(template, prev)) ?? {};

    // Every member the template declares is sent with the template's value.
    for (const member of declared) {
      if (member === 'SerdeInfo' || member === 'Parameters') {
        expect(sd[member]).toBeDefined();
      } else {
        expect(sd[member]).toEqual(templateValue(member));
      }
    }
    for (const { derived, source } of STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS) {
      const bothDeclared = declared.includes(derived) && declared.includes(source);
      // AWS refuses the pair together; only a template sending both may.
      if (!bothDeclared) {
        expect(sd[derived] !== undefined && sd[source] !== undefined).toBe(false);
      }
      // A derived member AWS filled from a source the template declared (now
      // or before) is never sent back as if the user had authored it.
      if (!declared.includes(derived) && (declared.includes(source) || previous?.includes(source))) {
        expect(sd).not.toHaveProperty(derived);
      }
    }
    // Every other live member neither side declared is still carried (#1479).
    const exclusive = new Set<string>(STORAGE_DESCRIPTOR_EXCLUSIVE_MEMBERS.flatMap((p) => [p.derived, p.source]));
    for (const member of SD_MEMBERS) {
      if (exclusive.has(member) || declared.includes(member) || previous?.includes(member)) continue;
      expect(sd[member]).toEqual(SD_SAMPLES[member]);
    }
  });
});
