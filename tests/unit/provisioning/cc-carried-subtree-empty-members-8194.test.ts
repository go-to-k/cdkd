import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import {
  clearRemovableMembersCache,
  removableMembersOf,
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  carriedLivePaths,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8194 (the #8078 / #8190 class, at the carry entry point): a
// deploy's op that omits the object holding a nested read-only member gets
// that object copied whole from the LIVE model (#6561). Its other members are
// read-model content, so an undeclared empty list or string among them is
// removed as a read-back's; the template's own op value is sent as written.

// AWS::Bedrock::DataSource's registry schema, trimmed to the paths below.
const SCHEMA = {
  properties: {
    Name: { type: 'string' },
    DataSourceConfiguration: { $ref: '#/definitions/DataSourceConfiguration' },
  },
  definitions: {
    DataSourceConfiguration: {
      type: 'object',
      properties: {
        Type: { type: 'string' },
        WebConfiguration: { $ref: '#/definitions/WebDataSourceConfiguration' },
      },
      required: ['Type'],
    },
    WebDataSourceConfiguration: {
      type: 'object',
      properties: {
        SourceConfiguration: { type: 'object' },
        CrawlerConfiguration: { $ref: '#/definitions/WebCrawlerConfiguration' },
      },
      required: ['SourceConfiguration'],
    },
    WebCrawlerConfiguration: {
      type: 'object',
      properties: {
        InclusionFilters: { type: 'array', items: { type: 'string' } },
        ExclusionFilters: { type: 'array', items: { type: 'string' } },
        Scope: { type: 'string' },
        UserAgentHeader: { type: 'string' },
      },
    },
  },
  readOnlyProperties: [
    '/properties/DataSourceConfiguration/WebConfiguration/CrawlerConfiguration/UserAgentHeader',
  ],
  createOnlyProperties: ['/properties/DataSourceConfiguration/Type'],
};
const REMOVABLE = removableMembersOf(SCHEMA);
const READ_ONLY = [['DataSourceConfiguration', 'WebConfiguration', 'CrawlerConfiguration', 'UserAgentHeader']];

const source = (url: string) => ({ UrlConfiguration: { SeedUrls: [{ Url: url }] } });
// The template declares no CrawlerConfiguration; the read model fills it in.
const TEMPLATE = {
  Name: 'ds',
  DataSourceConfiguration: { Type: 'WEB', WebConfiguration: { SourceConfiguration: source('https://b') } },
};
const PREVIOUS = {
  Name: 'ds',
  DataSourceConfiguration: { Type: 'WEB', WebConfiguration: { SourceConfiguration: source('https://a') } },
};
const CRAWLER = { InclusionFilters: [], ExclusionFilters: ['x'], Scope: '', UserAgentHeader: 'bedrock' };
const LIVE = {
  Name: 'ds',
  DataSourceConfiguration: {
    Type: 'WEB',
    WebConfiguration: { SourceConfiguration: source('https://a'), CrawlerConfiguration: CRAWLER },
  },
};
const OP: JsonPatchOp = {
  op: 'replace',
  path: '/DataSourceConfiguration',
  value: TEMPLATE.DataSourceConfiguration,
};
const AT = '/DataSourceConfiguration/WebConfiguration/CrawlerConfiguration';

/** The deploy's patch as `CloudControlProvider.update` builds it: the gap carried from the live model. */
function carriedPatch(live: Record<string, unknown> = LIVE): JsonPatchOp[] {
  const gaps = nestedReadOnlyGaps([OP], READ_ONLY, PREVIOUS, 'AWS::Bedrock::DataSource');
  expect(gaps).toEqual([['DataSourceConfiguration', 'WebConfiguration', 'CrawlerConfiguration']]);
  return withCarriedCreateOnlyMembers([OP], gaps, live);
}

describe('undeclared empty members inside a subtree carried from the live model (go-to-k/cdkd#8194)', () => {
  it('records what the carry copied, on the op it returns', () => {
    const [op] = carriedPatch();
    expect(carriedLivePaths(op!)).toEqual([
      ['DataSourceConfiguration', 'WebConfiguration', 'CrawlerConfiguration'],
    ]);
    expect(carriedLivePaths(OP)).toEqual([]);
    // A copy of the op carries none: provenance never leaks onto a new op.
    expect(carriedLivePaths({ ...op! })).toEqual([]);
  });

  it('removes the carried empty list and string, keeps the read-only and non-empty members', async () => {
    const patch = carriedPatch();
    let sent: readonly JsonPatchOp[] | undefined;
    await sendWithEmptyKeyRetry({
      patch,
      desired: TEMPLATE,
      resourceType: 'AWS::Bedrock::DataSource',
      removable: () => Promise.resolve(REMOVABLE),
      send: (ops) => {
        sent = ops;
        return Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(LIVE),
      onRetry: () => undefined,
      retryNamedUndeclaredMembers: true,
    });
    expect(sent).toEqual([
      ...patch,
      { op: 'remove', path: `${AT}/InclusionFilters` },
      { op: 'remove', path: `${AT}/Scope` },
    ]);
  });

  it('re-sends without a carried removal the refusal names (#8145), keeping the carry', async () => {
    const patch = carriedPatch();
    const sends: Array<readonly JsonPatchOp[]> = [];
    const refused = Object.assign(new Error('Updates are not allowed for property - InclusionFilters'), {
      name: 'ValidationException',
    });
    await sendWithEmptyKeyRetry({
      patch,
      desired: TEMPLATE,
      resourceType: 'AWS::Bedrock::DataSource',
      removable: () => Promise.resolve(REMOVABLE),
      send: (ops) => {
        sends.push(ops);
        return sends.length === 1 ? Promise.reject(refused) : Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(LIVE),
      onRetry: () => undefined,
    });
    expect(sends).toEqual([
      [...patch, { op: 'remove', path: `${AT}/InclusionFilters` }, { op: 'remove', path: `${AT}/Scope` }],
      [...patch, { op: 'remove', path: `${AT}/Scope` }],
    ]);
    // The re-sent op is the carry's own object: its provenance is intact.
    expect(sends[1]![0]).toBe(patch[0]);
  });

  it('sends a template op value as written: a declared [] is the template', () => {
    const declared = {
      ...TEMPLATE,
      DataSourceConfiguration: {
        Type: 'WEB',
        WebConfiguration: {
          SourceConfiguration: source('https://b'),
          CrawlerConfiguration: { InclusionFilters: [] },
        },
      },
    };
    const op: JsonPatchOp = { ...OP, value: declared.DataSourceConfiguration };
    expect(withUndeclaredEmptyMembersRemoved([op], declared, LIVE, REMOVABLE)).toEqual([op]);
    // Nor is an undeclared [] the template op carries removed without a carry.
    expect(withUndeclaredEmptyMembersRemoved([op], TEMPLATE, LIVE, REMOVABLE)).toEqual([op]);
  });

  it('keeps a carried member whose value is no longer the one the live model holds', () => {
    // The carry copied [] and "", but the model read before the send holds
    // a value, or none: the carried value is not the read model's any more.
    const patch = carriedPatch();
    const now = structuredClone(LIVE);
    const crawler: Record<string, unknown> = now.DataSourceConfiguration.WebConfiguration.CrawlerConfiguration;
    crawler['InclusionFilters'] = ['y'];
    delete crawler['Scope'];
    expect(withUndeclaredEmptyMembersRemoved(patch, TEMPLATE, now, REMOVABLE)).toEqual(patch);
  });
});

describe('CloudControlProvider.update of a Bedrock data source (go-to-k/cdkd#8194)', () => {
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'kb|ds', ResourceModel: JSON.stringify(LIVE) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'kb|ds', Properties: JSON.stringify(LIVE) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('carries the crawler configuration without its undeclared empty members, in one UpdateResource', async () => {
    await new CloudControlProvider().update('Ds', 'kb|ds', 'AWS::Bedrock::DataSource', TEMPLATE, PREVIOUS);
    const [patch, ...rest] = sentPatches();
    expect(rest).toEqual([]);
    const op = patch!.find((o) => o.path === '/DataSourceConfiguration');
    // The carried object went out, with its read-only member...
    expect(
      (op!.value as { WebConfiguration: { CrawlerConfiguration: unknown } }).WebConfiguration
        .CrawlerConfiguration
    ).toEqual(CRAWLER);
    // ...and the empty members it holds removed after it.
    expect(patch).toContainEqual({ op: 'remove', path: `${AT}/InclusionFilters` });
    expect(patch).toContainEqual({ op: 'remove', path: `${AT}/Scope` });
  });
});
