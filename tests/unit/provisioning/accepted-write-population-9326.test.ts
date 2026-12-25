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

/** Answered elsewhere: the nested stack's own resources, and go-to-k/cdkd#9329. */
const answeredElsewhere = (type: string): boolean =>
  type === 'AWS::CloudFormation::Stack' || isCustomResourceType(type);

describe('an accepted write of a failed update is noted for every SDK type (go-to-k/cdkd#9326)', () => {
  it('reads the real registry', () => {
    expect(types.length).toBeGreaterThan(100);
  });

  it.each(types.filter((type) => !answeredElsewhere(type)))('%s', (resourceType) => {
    const acceptedWrites = new Set<string>();
    const { note } = acceptedWriteNoter({ replacementRun: { acceptedWrites } } as never, {
      logicalId: 'R',
      resourceType,
      provider: realAws.getProvider(resourceType),
    });
    note?.();
    expect([...acceptedWrites]).toEqual(['R']);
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
