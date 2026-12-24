/**
 * go-to-k/cdkd#9140: `cdkd diff` keeps a reader on the version a rollback proved equal, as the
 * deploy does: the reader's row, a nested stack's parameter, the child's own rows and an output.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

import { buildDiffTree, diffTreeToJson } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const VERSION = { 'Fn::GetAtt': ['Lt', 'LatestVersionNumber'] };
const reader = (version: unknown, extra: Record<string, unknown> = {}) => ({
  LaunchTemplate: { LaunchTemplateId: 'lt-1', Version: version },
  ...extra,
});

const child: CloudFormationTemplate = {
  Parameters: { V: { Type: 'String' }, Other: { Type: 'String' } },
  Resources: {
    ChildInst: { Type: 'AWS::EC2::Instance', Properties: reader({ Ref: 'V' }) },
    Param: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Other' } } },
  },
};

let dir: string;
let childPath: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-9140-'));
  childPath = join(dir, 'child.json');
  writeFileSync(childPath, JSON.stringify(child));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const template = (extra: Record<string, unknown>, other: string): CloudFormationTemplate => ({
  Resources: {
    Lt: { Type: 'AWS::EC2::LaunchTemplate', Properties: { LaunchTemplateData: { ImageId: 'ami-1' } } },
    Inst: { Type: 'AWS::EC2::Instance', Properties: reader(VERSION, extra) },
    Child: {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { Parameters: { V: VERSION, Other: other } },
      Metadata: { 'aws:asset:path': 'child.json' },
    },
  },
  Outputs: { Version: { Value: VERSION } },
});

const stateOf = (stackName: string, resources: unknown, outputs = {}): StackState =>
  ({ stackName, region: 'us-east-1', version: 10, resources, outputs, lastModified: 0 }) as StackState;

async function changesOf(proven: boolean, extra = {}, other = 'a') {
  const parent = stateOf(
    'S',
    {
      Lt: {
        physicalId: 'lt-1',
        resourceType: 'AWS::EC2::LaunchTemplate',
        properties: { LaunchTemplateData: { ImageId: 'ami-1' } },
        attributes: { LatestVersionNumber: '3', DefaultVersionNumber: '1' },
        ...(proven && {
          sameContentVersions: { LatestVersionNumber: { current: '3', earlier: ['1'] } },
        }),
      },
      Inst: { physicalId: 'i-1', resourceType: 'AWS::EC2::Instance', properties: reader('1'), dependencies: ['Lt'] },
      Child: {
        physicalId: 'S~Child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { Parameters: { V: '1', Other: 'a' } },
        dependencies: ['Lt'],
      },
    },
    { Version: '1' }
  );
  const nested = stateOf('S~Child', {
    ChildInst: { physicalId: 'i-2', resourceType: 'AWS::EC2::Instance', properties: reader('1') },
    Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: { Type: 'String', Value: 'a' } },
  });
  const node = await buildDiffTree({
    stackName: 'S',
    displayName: 'S',
    region: 'us-east-1',
    template: template(extra, other),
    nestedTemplates: { Child: childPath },
    recursive: true,
    stateBackend: {
      getState: async (name: string) =>
        name === 'S' ? { state: parent, etag: 'e' } : name === 'S~Child' ? { state: nested, etag: 'e' } : null,
    } as unknown as S3StateBackend,
    diffCalculator: new DiffCalculator(),
    isNestedChild: false,
  });
  return JSON.stringify(diffTreeToJson(node));
}

describe('cdkd diff after a rolled-back launch template (#9140)', () => {
  it('plans nothing for any reader while the earlier version has the same content', async () => {
    const json = await changesOf(true);
    for (const id of ['"Inst"', '"ChildInst"', '"Version"']) expect(json).not.toContain(id);
  });

  it('plans every reader when no revert proved it (the premise)', async () => {
    const json = await changesOf(false);
    for (const id of ['"Inst"', '"ChildInst"', '"Version"']) expect(json).toContain(id);
  });

  it('plans only the parameter that changed in a nested stack', async () => {
    const json = await changesOf(true, {}, 'b');
    expect(json).toContain('"Param"');
    expect(json).not.toContain('"ChildInst"');
  });
});
