import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { acceptedWriteNoter } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import { isCustomResourceType } from '../../../src/provisioning/custom-resource-secure-references.js';
import { isWriteCommand } from '../../../src/utils/accepted-writes.js';
import { loadProviderRegistries } from '../_provider-registries.js';

/**
 * The class of go-to-k/cdkd#5487, #5505 and #9326: a failed update AWS had accepted was reverted
 * only when its provider marked its own keys. Every registered type is covered without a list.
 */
const { realAws } = loadProviderRegistries();
const types = realAws.getRegisteredTypes();

/** The nested stack's own resources answer for its writes. */
const answeredElsewhere = (type: string): boolean => type === 'AWS::CloudFormation::Stack';

describe('an accepted write of a failed update is noted for every SDK type (go-to-k/cdkd#9326)', () => {
  it('reads the real registry', () => {
    expect(types.length).toBeGreaterThan(100);
  });

  it.each(types.filter((type) => !answeredElsewhere(type)))('%s', (resourceType) => {
    const acceptedWrites = new Set<string>();
    const engine = { replacementRun: { acceptedWrites }, unsettledMarks: new Map() };
    const { note } = acceptedWriteNoter(engine as never, {
      logicalId: 'R',
      resourceType,
      provider: realAws.getProvider(resourceType),
      provisionedBy: 'sdk',
    });
    note?.(isCustomResourceType(resourceType) ? 'InvokeCommand' : 'UpdateThingCommand');
    expect([...acceptedWrites]).toEqual(['R']);
  });
});

describe('a Cloud Control update is noted apart, for a force-quit only (go-to-k/cdkd#9940)', () => {
  const noter = () => {
    const replacementRun = { acceptedWrites: new Set(), acceptedCcUpdates: new Set() };
    const made = acceptedWriteNoter({ replacementRun, unsettledMarks: new Map() } as never, {
      logicalId: 'R',
      resourceType: 'AWS::ElastiCache::ReplicationGroup',
      provider: realAws.getProvider('AWS::SQS::Queue'),
      provisionedBy: 'cc-api',
    });
    return { ...made, replacementRun };
  };
  const lost = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const refused = Object.assign(new Error('no'), { $metadata: { httpStatusCode: 400 } });

  it.each([
    ['its request', (n: ReturnType<typeof noter>) => n.noteRequest?.(), ['R']],
    ["a service's own call", (n: ReturnType<typeof noter>) => n.note?.('TagResourceCommand'), ['R']],
    ['a call whose answer was lost', (n: ReturnType<typeof noter>) => n.note?.('TagResourceCommand', lost), ['R']],
    ['a refused call', (n: ReturnType<typeof noter>) => n.note?.('TagResourceCommand', refused), []],
    [
      'a call to the copy that replaces it',
      (n: ReturnType<typeof noter>) => (n.stop(), n.noteRequest?.()),
      [],
    ],
  ])('%s', (_what, act, expected) => {
    const made = noter();
    act(made);
    expect([...made.replacementRun.acceptedCcUpdates]).toEqual(expected);
    expect(made.replacementRun.acceptedWrites.size).toBe(0);
  });
});

describe('a provider that marks its own keys (go-to-k/cdkd#9326)', () => {
  // A new entry must mark before every write of a property.
  it('is trusted to describe the whole update only when reviewed by name', () => {
    expect(
      types.filter((type) => realAws.getProvider(type).marksEveryWrite === true).sort()
    ).toEqual([
      'AWS::DynamoDB::GlobalTable',
      'AWS::DynamoDB::Table',
      'AWS::Kinesis::Stream',
      'AWS::Lambda::Function',
    ]);
  });

  it.each([
    ['AWS::RDS::DBInstance', ['R']],
    ['AWS::AutoScaling::AutoScalingGroup', ['R']],
    ['AWS::DynamoDB::Table', []],
  ])('%s, with a key marked: %j', (resourceType, expected) => {
    const acceptedWrites = new Set<string>();
    const engine = {
      replacementRun: { acceptedWrites },
      unsettledMarks: new Map([['R', new Set(['X'])]]),
    };
    acceptedWriteNoter(engine as never, {
      logicalId: 'R',
      resourceType,
      provider: realAws.getProvider(resourceType),
      provisionedBy: 'sdk',
    }).note?.('UpdateThingCommand');
    expect([...acceptedWrites]).toEqual(expected);
  });
});

describe('every AWS command cdkd can send counts as a write unless it is a known read', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? sources(join(dir, entry.name))
        : entry.name.endsWith('.ts')
          ? [readFileSync(join(dir, entry.name), 'utf8')]
          : []
    );
  const commands = new Set(
    ['provisioning', 'deployment', 'utils'].flatMap((dir) =>
      sources(join(import.meta.dirname, '../../../src', dir)).flatMap(
        (text) => text.match(/\b[A-Z][A-Za-z0-9]+Command\b/g) ?? []
      )
    )
  );

  // A new entry needs the API reference to say the call changes nothing.
  it('reads whose name does not start with Get, List, Describe or Head are reviewed by name', () => {
    expect(commands.size).toBeGreaterThan(500);
    const others = [...commands]
      .filter((name) => !isWriteCommand('AnyClient', name))
      .filter((name) => !/^(Get|List|Describe|Head)[A-Z]/.test(name));
    expect(others.sort()).toEqual([
      'AssumeRoleCommand',
      'BatchDescribeTypeConfigurationsCommand',
      'BatchGetProjectsCommand',
      'BatchGetReportGroupsCommand',
      'FilterLogEventsCommand',
      'LookupEventsCommand',
    ]);
  });
});
