import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  return { ...actual, getCreateOnlyPropertyPaths: async () => [] };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { overlayDeployedProperties } from '../../../src/cli/commands/import/deployed-properties.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { ConsoleLogger } from '../../../src/utils/logger.js';

const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as ConsoleLogger;

const parent = (templateUrl: string): CloudFormationTemplate =>
  ({
    Resources: {
      Inner: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: templateUrl } },
    },
  }) as CloudFormationTemplate;

async function rowAfterMigration(deployedUrl: string, synthUrl: string) {
  const recorded = overlayDeployedProperties(parent(synthUrl), parent(deployedUrl), logger, 'P')
    .template;
  const state: StackState = {
    version: 1,
    stackName: 'P',
    resources: {
      Inner: {
        physicalId: 'arn:aws:cloudformation:us-east-1:123:stack/P-Inner/cdkd',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: recorded.Resources['Inner']!.Properties ?? {},
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const changes = await new DiffCalculator().calculateDiff(state, parent(synthUrl));
  return changes.get('Inner');
}

describe('a migrated nested-stack row (go-to-k/cdkd#7402)', () => {
  it('diffs as an UPDATE changing TemplateURL when the code changed the child since the last deploy', async () => {
    const row = await rowAfterMigration('https://s3/bucket/v1.json', 'https://s3/bucket/v2.json');
    expect(row?.changeType).toBe('UPDATE');
    expect(row?.propertyChanges?.map((c) => c.path)).toEqual(['TemplateURL']);
  });

  it('stays NO_CHANGE when the child is what CloudFormation deployed', async () => {
    const row = await rowAfterMigration('https://s3/bucket/v1.json', 'https://s3/bucket/v1.json');
    expect(row?.changeType).toBe('NO_CHANGE');
  });
});
