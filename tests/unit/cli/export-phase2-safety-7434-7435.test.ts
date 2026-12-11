/**
 * `cdkd export`'s phase-1 template and phase-2 safety (go-to-k/cdkd#7434,
 * go-to-k/cdkd#7435):
 *
 * - the phase-1 IMPORT template drops `DependsOn` entries naming a resource
 *   phase 1 does not carry (a granted Lambda's `DependsOn` on its
 *   `DefaultPolicy`), which CloudFormation refused as unresolved;
 * - the pre-delete journals each inline policy's live document before
 *   removing it, and a later failure puts it back, after CloudFormation's
 *   rollback has ended;
 * - the stack's assets are published to the locations its template names
 *   before the first change, or the export refuses naming them.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const iamSend = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
vi.mock('@aws-sdk/client-iam', () => {
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  const named = (name: string) =>
    class extends Cmd {
      readonly cmdName = name;
    };
  return {
    IAMClient: class {
      send = iamSend;
    },
    GetRolePolicyCommand: named('GetRolePolicy'),
    GetUserPolicyCommand: named('GetUserPolicy'),
    GetGroupPolicyCommand: named('GetGroupPolicy'),
    PutRolePolicyCommand: named('PutRolePolicy'),
    PutUserPolicyCommand: named('PutUserPolicy'),
    PutGroupPolicyCommand: named('PutGroupPolicy'),
    DeleteRolePolicyCommand: named('DeleteRolePolicy'),
    DeleteUserPolicyCommand: named('DeleteUserPolicy'),
    DeleteGroupPolicyCommand: named('DeleteGroupPolicy'),
    NoSuchEntityException: class extends Error {
      override readonly name = 'NoSuchEntityException';
    },
  };
});

import { NoSuchEntityException } from '@aws-sdk/client-iam';
import { filterTemplateForImport } from '../../../src/cli/commands/export/template-overlay.js';
import { invokePreDeleteHandler } from '../../../src/cli/commands/export/pre-delete.js';
import {
  restorePreDeletedPolicies,
  waitForStackToSettle,
  type PreDeleteJournal,
} from '../../../src/cli/commands/export/pre-delete-restore.js';
import {
  phase2FailureError,
  putBackPreDeleted,
} from '../../../src/cli/commands/export/phase2-recovery.js';
import { publishAssetsForExport } from '../../../src/cli/commands/export/phase2-assets.js';
import type { ImportPlanEntry } from '../../../src/cli/commands/export/plan-types.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { WorkGraph } from '../../../src/deployment/work-graph.js';

type Sent = { cmdName: string; input: Record<string, unknown> };
const sent = (): Sent[] => iamSend.mock.calls.map((c) => c[0] as Sent);
const DOC = '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"*"}]}';

beforeEach(() => {
  iamSend.mockReset();
});

// ─── go-to-k/cdkd#7434 ─────────────────────────────────────────────────────

describe('filterTemplateForImport drops DependsOn entries outside the IMPORT set (go-to-k/cdkd#7434)', () => {
  const entry = (logicalId: string, resourceType: string): ImportPlanEntry => ({
    logicalId,
    resourceType,
    physicalId: `${logicalId}-phys`,
    resourceIdentifier: {},
  });
  // The CDK shape: a granted Lambda depends on its role AND its DefaultPolicy.
  const template = (): Record<string, unknown> => ({
    Resources: {
      WorkerServiceRole: { Type: 'AWS::IAM::Role', Properties: {} },
      WorkerServiceRoleDefaultPolicy: {
        Type: 'AWS::IAM::Policy',
        Properties: { PolicyName: 'p', Roles: [{ Ref: 'WorkerServiceRole' }] },
      },
      Worker: {
        Type: 'AWS::Lambda::Function',
        Properties: {},
        DependsOn: ['WorkerServiceRoleDefaultPolicy', 'WorkerServiceRole'],
      },
      Site: { Type: 'Custom::CDKBucketDeployment', Properties: {} },
      Table: { Type: 'AWS::DynamoDB::Table', Properties: {}, DependsOn: 'Site' },
      Queue: { Type: 'AWS::SQS::Queue', Properties: {}, DependsOn: ['Site'] },
      Topic: { Type: 'AWS::SNS::Topic', Properties: {}, DependsOn: 'WorkerServiceRole' },
    },
  });
  const imports = [
    entry('WorkerServiceRole', 'AWS::IAM::Role'),
    entry('Worker', 'AWS::Lambda::Function'),
    entry('Table', 'AWS::DynamoDB::Table'),
    entry('Queue', 'AWS::SQS::Queue'),
    entry('Topic', 'AWS::SNS::Topic'),
  ];

  it('keeps the entries naming an imported resource and drops the rest (list form)', () => {
    const out = filterTemplateForImport(template(), imports, false, undefined);
    const r = out['Resources'] as Record<string, Record<string, unknown>>;
    expect(r['Worker']!['DependsOn']).toEqual(['WorkerServiceRole']);
  });

  it('drops the key when nothing is left, in both the string and the list form', () => {
    const r = filterTemplateForImport(template(), imports, false, undefined)['Resources'] as Record<
      string,
      Record<string, unknown>
    >;
    expect(Object.hasOwn(r['Table']!, 'DependsOn')).toBe(false);
    expect(Object.hasOwn(r['Queue']!, 'DependsOn')).toBe(false);
    // A string naming an imported resource stays a string.
    expect(r['Topic']!['DependsOn']).toBe('WorkerServiceRole');
  });

  it('leaves no DependsOn naming a resource absent from the IMPORT template', () => {
    const r = filterTemplateForImport(template(), imports, false, undefined)['Resources'] as Record<
      string,
      Record<string, unknown>
    >;
    for (const resource of Object.values(r)) {
      const d = resource['DependsOn'];
      for (const name of d === undefined ? [] : Array.isArray(d) ? d : [d]) {
        expect(Object.keys(r)).toContain(name);
      }
    }
  });

  it('does not touch the template phase 2 submits', () => {
    const t = template();
    filterTemplateForImport(t, imports, false, undefined);
    const r = t['Resources'] as Record<string, Record<string, unknown>>;
    expect(r['Worker']!['DependsOn']).toEqual(['WorkerServiceRoleDefaultPolicy', 'WorkerServiceRole']);
    expect(r['Table']!['DependsOn']).toBe('Site');
  });
});

// ─── go-to-k/cdkd#7435: the pre-delete journal ─────────────────────────────

const policyEntry = (properties: Record<string, unknown>) => ({
  logicalId: 'WorkerServiceRoleDefaultPolicy',
  resourceType: 'AWS::IAM::Policy',
  physicalId: 'WorkerPolicy',
  properties,
});

describe('the IAM::Policy pre-delete journals the live document before each delete (go-to-k/cdkd#7435)', () => {
  it('reads, then deletes, per principal, and journals the decoded document', async () => {
    iamSend.mockImplementation(async (cmd) =>
      (cmd as Sent).cmdName.startsWith('Get') ? { PolicyDocument: encodeURIComponent(DOC) } : {}
    );
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler(
      'AWS::IAM::Policy',
      policyEntry({ Roles: ['RoleA'], Users: ['UserA'] }),
      journal
    );
    expect(sent().map((c) => c.cmdName)).toEqual([
      'GetRolePolicy',
      'DeleteRolePolicy',
      'GetUserPolicy',
      'DeleteUserPolicy',
    ]);
    expect(journal).toEqual([
      {
        logicalId: 'WorkerServiceRoleDefaultPolicy',
        kind: 'role',
        principal: 'RoleA',
        policyName: 'WorkerPolicy',
        document: DOC,
      },
      {
        logicalId: 'WorkerServiceRoleDefaultPolicy',
        kind: 'user',
        principal: 'UserA',
        policyName: 'WorkerPolicy',
        document: DOC,
      },
    ]);
  });

  it('journals nothing for a principal that does not hold the policy', async () => {
    iamSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetRolePolicy') throw new NoSuchEntityException({ message: 'x', $metadata: {} });
      return {};
    });
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler('AWS::IAM::Policy', policyEntry({ Roles: ['RoleA'] }), journal);
    expect(journal).toEqual([]);
  });

  const denied = (): Error => Object.assign(new Error('not authorized'), { name: 'AccessDenied' });

  it('falls back to the recorded document when the read is denied', async () => {
    iamSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetRolePolicy') throw denied();
      return {};
    });
    const journal: PreDeleteJournal = [];
    await invokePreDeleteHandler(
      'AWS::IAM::Policy',
      policyEntry({ Roles: ['RoleA'], PolicyDocument: JSON.parse(DOC) }),
      journal
    );
    expect(journal.map((j) => ('document' in j ? j.document : undefined))).toEqual([DOC]);
  });

  it.each([
    ['absent', undefined],
    ['masked', { Statement: [{ Resource: '***' }] }],
    ['an embedded mask', { Statement: [{ Resource: 'arn:aws:s3:::***' }] }],
    ['a dynamic reference', { Statement: [{ Resource: '{{resolve:ssm:/arn}}' }] }],
  ])(
    'refuses BEFORE the delete when the read is denied and the record is %s',
    async (_label, recorded) => {
      iamSend.mockImplementation(async (cmd) => {
        if ((cmd as Sent).cmdName === 'GetRolePolicy') throw denied();
        return {};
      });
      const journal: PreDeleteJournal = [];
      await expect(
        invokePreDeleteHandler(
          'AWS::IAM::Policy',
          policyEntry({ Roles: ['RoleA'], ...(recorded && { PolicyDocument: recorded }) }),
          journal
        )
      ).rejects.toThrow(/so it was not removed/);
      expect(sent().map((c) => c.cmdName)).toEqual(['GetRolePolicy']);
      expect(journal).toEqual([]);
    }
  );

  it('refuses BEFORE the delete on a read failure other than a denial, even with a usable record', async () => {
    iamSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'GetRolePolicy') {
        throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
      }
      return {};
    });
    const journal: PreDeleteJournal = [];
    await expect(
      invokePreDeleteHandler(
        'AWS::IAM::Policy',
        policyEntry({ Roles: ['RoleA'], PolicyDocument: JSON.parse(DOC) }),
        journal
      )
    ).rejects.toThrow(/so it was not removed/);
    expect(sent().map((c) => c.cmdName)).toEqual(['GetRolePolicy']);
  });

  it('sends no read without a journal (the plan-parity callers)', async () => {
    iamSend.mockResolvedValue({});
    await invokePreDeleteHandler('AWS::IAM::Policy', policyEntry({ Roles: ['RoleA'] }));
    expect(sent().map((c) => c.cmdName)).toEqual(['DeleteRolePolicy']);
  });
});

describe('restorePreDeletedPolicies puts each journaled attachment back (go-to-k/cdkd#7435)', () => {
  const journal: PreDeleteJournal = [
    { logicalId: 'P', kind: 'role', principal: 'RoleA', policyName: 'Pol', document: DOC },
    { logicalId: 'P', kind: 'user', principal: 'UserA', policyName: 'Pol', document: DOC },
    { logicalId: 'P', kind: 'group', principal: 'GroupA', policyName: 'Pol', document: DOC },
  ];

  it('sends one Put per attachment with the journaled document', async () => {
    iamSend.mockResolvedValue({});
    const out = await restorePreDeletedPolicies(journal);
    expect(sent()).toEqual([
      { cmdName: 'PutRolePolicy', input: { PolicyName: 'Pol', PolicyDocument: DOC, RoleName: 'RoleA' } },
      { cmdName: 'PutUserPolicy', input: { PolicyName: 'Pol', PolicyDocument: DOC, UserName: 'UserA' } },
      { cmdName: 'PutGroupPolicy', input: { PolicyName: 'Pol', PolicyDocument: DOC, GroupName: 'GroupA' } },
    ]);
    expect(out.restored).toHaveLength(3);
    expect(out.failed).toEqual([]);
  });

  it('carries on past a failed Put and reports it', async () => {
    iamSend.mockImplementation(async (cmd) => {
      if ((cmd as Sent).cmdName === 'PutUserPolicy') throw new Error('LimitExceeded');
      return {};
    });
    const out = await restorePreDeletedPolicies(journal);
    expect(out.restored.map((e) => e.kind)).toEqual(['role', 'group']);
    expect(out.failed.map((f) => f.entry.kind)).toEqual(['user']);
  });
});

function cfnWithStatuses(statuses: Array<string | Error>): AwsClients['cloudFormation'] {
  let i = 0;
  return {
    send: vi.fn(async () => {
      const s = statuses[Math.min(i++, statuses.length - 1)]!;
      if (s instanceof Error) throw s;
      return { Stacks: [{ StackStatus: s }] };
    }),
  } as unknown as AwsClients['cloudFormation'];
}

describe('waitForStackToSettle (go-to-k/cdkd#7435)', () => {
  it('waits through UPDATE_FAILED and the rollback, and returns where it ends', async () => {
    const sleep = vi.fn(async () => {});
    const status = await waitForStackToSettle(
      cfnWithStatuses(['UPDATE_FAILED', 'UPDATE_ROLLBACK_IN_PROGRESS', new Error('throttled'), 'UPDATE_ROLLBACK_COMPLETE']),
      'S',
      { sleep }
    );
    expect(status).toBe('UPDATE_ROLLBACK_COMPLETE');
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('answers undefined when the stack is still changing at the deadline', async () => {
    let t = 0;
    const status = await waitForStackToSettle(cfnWithStatuses(['UPDATE_ROLLBACK_IN_PROGRESS']), 'S', {
      maxWaitMs: 100,
      pollMs: 40,
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
    });
    expect(status).toBeUndefined();
  });
});

describe('putBackPreDeleted (go-to-k/cdkd#7435)', () => {
  const journal: PreDeleteJournal = [
    { logicalId: 'P', kind: 'role', principal: 'RoleA', policyName: 'Pol', document: DOC },
  ];
  const recreate = [policyEntry({ Roles: ['RoleA'] })];

  it('puts back once the rollback has ended, and says to delete them again before phase 2', async () => {
    const restore = vi.fn(async (j: readonly unknown[]) => ({ restored: [...j], failed: [] }));
    const out = await putBackPreDeleted({
      journal,
      recreate,
      stack: { cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_COMPLETE']), cfnStackName: 'S' },
      restore: restore as never,
    });
    expect(restore).toHaveBeenCalledWith(journal);
    expect(out.restored).toBe(1);
    expect(out.text).toContain('cdkd put back the 1 inline policy attachment(s)');
    expect(out.text).toContain('Pol on role RoleA');
  });

  it('puts back after UPDATE_ROLLBACK_FAILED, warning that continue-update-rollback can remove them', async () => {
    const out = await putBackPreDeleted({
      journal,
      recreate,
      stack: { cfnClient: cfnWithStatuses(['UPDATE_ROLLBACK_FAILED']), cfnStackName: 'S' },
      restore: (async (j: readonly unknown[]) => ({ restored: [...j], failed: [] })) as never,
    });
    expect(out.restored).toBe(1);
    expect(out.text).toContain('The stack is UPDATE_ROLLBACK_FAILED: a continue-update-rollback');
  });

  it.each([
    ['still changing', [], 'did NOT put back'],
    ['UPDATE_COMPLETE after all', ['UPDATE_COMPLETE'], 'phase 2 completed after all'],
  ])('does not write when the stack is %s', async (_label, statuses, text) => {
    const restore = vi.fn();
    const out = await putBackPreDeleted({
      journal,
      recreate,
      stack: {
        cfnClient: cfnWithStatuses(
          statuses.length > 0 ? statuses : ['UPDATE_ROLLBACK_IN_PROGRESS']
        ),
        cfnStackName: 'S',
        settle: { maxWaitMs: 0, sleep: async () => {} },
      },
      restore: restore as never,
    });
    expect(restore).not.toHaveBeenCalled();
    expect(out.restored).toBe(0);
    expect(out.text).toContain(text);
    // Only the completed stack tells the caller not to ask for a phase-2 re-run.
    expect(out.phase2Completed).toBe(statuses[0] === 'UPDATE_COMPLETE' ? true : undefined);
  });

  it('names an attachment it could not put back', async () => {
    const out = await putBackPreDeleted({
      journal,
      recreate,
      restore: (async () => ({
        restored: [],
        failed: [{ entry: journal[0]!, reason: 'AccessDenied' }],
      })) as never,
    });
    expect(out.text).toContain('could NOT put back Pol on role RoleA (AccessDenied)');
  });

  it('a phase 2 that completed after all asks for the record clean-up only', () => {
    const err = phase2FailureError({
      err: new Error('Waiter timed out'),
      cfnStackName: 'S',
      phase2Creates: 1,
      recreate,
      putBack: { text: '', restored: 0, phase2Completed: true },
      orphan: { note: '', command: 'cdkd state orphan S' },
    });
    expect(err.message).toContain("reports 'S' UPDATE_COMPLETE: phase 2 completed");
    expect(err.message).toContain('Run: cdkd state orphan S');
    expect(err.message).not.toContain('Re-run the phase 2 UPDATE');
  });

  it('says nothing when nothing was removed', async () => {
    expect(await putBackPreDeleted({ journal: [], recreate })).toEqual({ text: '', restored: 0 });
  });
});

// ─── go-to-k/cdkd#7435: assets ─────────────────────────────────────────────

describe('publishAssetsForExport (go-to-k/cdkd#7435)', () => {
  const manifest = (files: Record<string, unknown>, dockerImages: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-export-assets-'));
    const path = join(dir, 'Serverless.assets.json');
    writeFileSync(path, JSON.stringify({ version: '36.0.0', files, dockerImages }));
    return { dir, path };
  };
  const siteAsset = {
    abc123: {
      displayName: 'Site/Asset1',
      source: { path: 'asset.abc123', packaging: 'zip' },
      destinations: {
        d: {
          bucketName: 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
          objectKey: 'abc123.zip',
        },
      },
    },
  };
  const stackWith = (path: string | undefined, extra: Partial<StackInfo> = {}): StackInfo =>
    ({ stackName: 'Serverless', displayName: 'Serverless', assetManifestPath: path, ...extra }) as StackInfo;
  const fakePublisher = (fail?: Error) => ({
    addAssetsToGraph: vi.fn((graph: WorkGraph, _path: string, _opts: unknown) => {
      graph.addNode({ id: 'asset-publish:x', type: 'asset-publish', dependencies: new Set(), state: 'pending', data: {} });
      return ['asset-publish:x'];
    }),
    executeNode: vi.fn(async () => {
      if (fail) throw fail;
    }),
  });

  it('publishes to the manifest destinations verbatim (no redirect) in the stack region', async () => {
    const { path } = manifest(siteAsset);
    const publisher = fakePublisher();
    const assertBucketOwner = vi.fn(async () => {});
    const n = await publishAssetsForExport(stackWith(path), {
      region: 'us-east-1',
      accountId: async () => '123456789012',
      publisher,
      assertBucketOwner,
    });
    expect(assertBucketOwner.mock.calls).toEqual([
      ['cdk-hnb659fds-assets-123456789012-us-east-1', '123456789012', 'us-east-1'],
    ]);
    expect(assertBucketOwner.mock.invocationCallOrder[0]!).toBeLessThan(
      publisher.addAssetsToGraph.mock.invocationCallOrder[0]!
    );
    expect(n).toBe(1);
    expect(publisher.executeNode).toHaveBeenCalledTimes(1);
    const opts = publisher.addAssetsToGraph.mock.calls[0]![2] as Record<string, unknown>;
    expect(opts['region']).toBe('us-east-1');
    expect(opts['accountId']).toBe('123456789012');
    expect(opts).not.toHaveProperty('redirect');
  });

  it('refuses naming each asset and its destination when the publish fails', async () => {
    const { path } = manifest(siteAsset);
    await expect(
      publishAssetsForExport(stackWith(path), {
        region: 'us-east-1',
        accountId: async () => '123456789012',
        publisher: fakePublisher(new Error('NoSuchBucket')),
        assertBucketOwner: async () => {},
      })
    ).rejects.toThrow(
      /Refusing to export 'Serverless'[\s\S]*NoSuchBucket[\s\S]*'Site\/Asset1' → 's3:\/\/cdk-hnb659fds-assets-123456789012-us-east-1\/abc123\.zip'[\s\S]*No CloudFormation stack was created/
    );
  });

  it('refuses before any upload when a destination bucket is not the account\'s', async () => {
    const { path } = manifest(siteAsset);
    const publisher = fakePublisher();
    await expect(
      publishAssetsForExport(stackWith(path), {
        region: 'us-east-1',
        accountId: async () => '123456789012',
        publisher,
        assertBucketOwner: async () => {
          throw new Error('bucket is missing or not owned by this account');
        },
      })
    ).rejects.toThrow(/Refusing to export 'Serverless'[\s\S]*not owned by this account/);
    expect(publisher.addAssetsToGraph).not.toHaveBeenCalled();
    expect(publisher.executeNode).not.toHaveBeenCalled();
  });

  it('checks the bucket the publisher writes: placeholders take the stack region, the probe the destination\'s', async () => {
    const { path } = manifest({
      x: {
        displayName: 'X',
        source: { path: 'asset.x', packaging: 'zip' },
        destinations: {
          d: {
            bucketName: 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
            objectKey: 'x.zip',
            region: 'eu-west-1',
          },
        },
      },
    });
    const assertBucketOwner = vi.fn(async () => {});
    await publishAssetsForExport(stackWith(path), {
      region: 'us-east-1',
      accountId: async () => '123456789012',
      publisher: fakePublisher(),
      assertBucketOwner,
    });
    expect(assertBucketOwner.mock.calls).toEqual([
      ['cdk-hnb659fds-assets-123456789012-us-east-1', '123456789012', 'eu-west-1'],
    ]);
  });

  it('refuses naming the assets when the account lookup fails', async () => {
    const { path } = manifest(siteAsset);
    await expect(
      publishAssetsForExport(stackWith(path), {
        region: 'us-east-1',
        accountId: async () => {
          throw new Error('ExpiredToken');
        },
        publisher: fakePublisher(),
        assertBucketOwner: async () => {},
      })
    ).rejects.toThrow(/Refusing to export 'Serverless'[\s\S]*ExpiredToken[\s\S]*'Site\/Asset1'/);
  });

  it('publishes a Service Catalog product template but not the stack template (go-to-k/cdkd#8027)', async () => {
    // Distinct buckets, so a stack template wrongly kept would add an owner check.
    const tmpl = (path: string, bucketName: string) => ({
      displayName: path,
      source: { path, packaging: 'file' },
      destinations: { d: { bucketName, objectKey: 'k.json' } },
    });
    const { path } = manifest({
      t: tmpl('Serverless.template.json', 'stack-template-bucket'),
      p: tmpl('ServerlessPsA1B2C3D4.product.template.json', 'product-template-bucket'),
    });
    const publisher = fakePublisher();
    const assertBucketOwner = vi.fn(async () => {});
    const n = await publishAssetsForExport(stackWith(path), {
      region: 'us-east-1',
      accountId: async () => '123456789012',
      publisher,
      assertBucketOwner,
    });
    expect(n).toBe(1);
    expect(assertBucketOwner.mock.calls).toEqual([
      ['product-template-bucket', '123456789012', 'us-east-1'],
    ]);
    expect(publisher.addAssetsToGraph).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no stack (--template)', () => undefined],
    ['no asset manifest', () => stackWith(undefined)],
    ['a LegacyStackSynthesizer stack', () => stackWith(manifest(siteAsset).path, { legacyAssets: {} as never })],
    [
      'a manifest holding only the template',
      () =>
        stackWith(
          manifest({
            t: {
              displayName: 't',
              source: { path: 'Serverless.template.json', packaging: 'file' },
              destinations: {},
            },
          }).path
        ),
    ],
  ])('costs nothing for %s', async (_label, stack) => {
    const accountId = vi.fn(async () => '1');
    const publisher = fakePublisher();
    const assertBucketOwner = vi.fn(async () => {});
    expect(
      await publishAssetsForExport(stack(), { region: 'us-east-1', accountId, publisher, assertBucketOwner })
    ).toBe(0);
    expect(assertBucketOwner).not.toHaveBeenCalled();
    expect(accountId).not.toHaveBeenCalled();
    expect(publisher.addAssetsToGraph).not.toHaveBeenCalled();
  });
});
