/**
 * `runPerStackImportLoop`'s failure messages render AWS's text through
 * `displayAwsMessage` (go-to-k/cdkd#3910): the Phase 1A / 1B `Cause:` lines,
 * which carry the waiter's bare rethrow, and the nested pre-delete, which used
 * to reach the terminal unwrapped. AWS's text can quote a recorded value back,
 * so a planted newline must not start a line and a planted flood must be cut.
 *
 * A separate file from `export-nested-loop.test.ts` (held by another open PR),
 * with the same mock shape: fake CloudFormation command classes, stubbed
 * waiters, and a stubbed template upload.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OPERATOR_FLIP,
  PASTE_PAYLOADS,
  filesTouchedBy,
  segmentsOf,
  spanRun,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

/**
 * The files go-to-k/cdkd#4230's hole inversion creates or truncates (see its
 * case): each a `>` target spelled from cdkd's OWN text around a quoted hole,
 * its apostrophes consumed by the shell's quoting. Sorted, as the case sorts.
 */
const KNOWN_4230: string[] = [
  '\n  For the record targeting CloudFormation stack ChildBCfn: The next lines',
  '\n  cdkd state orphan Root~B --stack-region us-east-1\nOnce this stacks',
  '\nOnce this stacks',
  ' --stack-region ',
];
import { shellQuote } from '../../../src/utils/pasteable-command.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';

vi.mock('../../../src/utils/logger.js', () => {
  const sink = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...sink, child: () => sink }) };
});

const waitChangeSetCreate = vi.hoisted(() => vi.fn(async () => undefined));
const waitStackImport = vi.hoisted(() => vi.fn(async () => undefined));
const waitStackUpdate = vi.hoisted(() => vi.fn(async () => undefined));

const cfnCommands = vi.hoisted(() => {
  class FakeCommand {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  const make = (name: string) =>
    class extends FakeCommand {
      constructor(input: Record<string, unknown>) {
        super(name, input);
      }
    };
  return {
    CreateChangeSetCommand: make('CreateChangeSet'),
    ExecuteChangeSetCommand: make('ExecuteChangeSet'),
    DescribeChangeSetCommand: make('DescribeChangeSet'),
    DescribeStacksCommand: make('DescribeStacks'),
    DescribeTypeCommand: make('DescribeType'),
    DescribeStackEventsCommand: make('DescribeStackEvents'),
    DeleteChangeSetCommand: make('DeleteChangeSet'),
    GetTemplateCommand: make('GetTemplate'),
    UpdateStackCommand: make('UpdateStack'),
  };
});

vi.mock('@aws-sdk/client-cloudformation', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-cloudformation');
  return {
    ...real,
    ...cfnCommands,
    waitUntilChangeSetCreateComplete: waitChangeSetCreate,
    waitUntilStackImportComplete: waitStackImport,
    waitUntilStackUpdateComplete: waitStackUpdate,
  };
});

vi.mock('../../../src/cli/upload-cfn-template.js', async () => {
  const real = await vi.importActual<Record<string, unknown>>(
    '../../../src/cli/upload-cfn-template.js'
  );
  return {
    ...real,
    uploadCfnTemplate: vi.fn(async (opts: { stackName: string }) => ({
      url: `https://bucket.s3.amazonaws.com/cdkd-migrate-tmp/${opts.stackName}/template.json`,
      cleanup: vi.fn(async () => undefined),
    })),
  };
});

// The IAM::Policy pre-delete builds its OWN client. Its document reads
// (go-to-k/cdkd#7435) go to `iamGet`, so `iamSend` sees the deletes and puts.
const iamSend = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
const iamGet = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<unknown>>());
vi.mock('@aws-sdk/client-iam', () => {
  class Cmd {
    constructor(public input: Record<string, unknown>) {}
  }
  class GetCmd extends Cmd {}
  return {
    IAMClient: class {
      send = (cmd: unknown) => (cmd instanceof GetCmd ? iamGet(cmd) : iamSend(cmd));
    },
    GetRolePolicyCommand: class extends GetCmd {},
    GetUserPolicyCommand: class extends GetCmd {},
    GetGroupPolicyCommand: class extends GetCmd {},
    PutRolePolicyCommand: class extends Cmd {},
    PutUserPolicyCommand: class extends Cmd {},
    PutGroupPolicyCommand: class extends Cmd {},
    DeleteRolePolicyCommand: class extends Cmd {},
    DeleteUserPolicyCommand: class extends Cmd {},
    DeleteGroupPolicyCommand: class extends Cmd {},
    NoSuchEntityException: class extends Error {},
  };
});

// The tree-wide confirmation reads stdin through readline.
const question = vi.hoisted(() => vi.fn(async (_prompt: string) => 'n'));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question, close: vi.fn() }),
}));

import { setStdinIsTty } from '../../stdin-tty.js';
import { getLogger } from '../../../src/utils/logger.js';
import { runPerStackImportLoop, type CdkdStateStackTree } from '../../../src/cli/commands/export.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import { uploadCfnTemplate } from '../../../src/cli/upload-cfn-template.js';

/** No case here reads SSM (go-to-k/cdkd#3915); a read would fail the case by name. */
const UNUSED_SSM = {
  send: () => Promise.reject(new Error('unexpected SSM read')),
} as unknown as AwsClients['ssm'];

/** Every `logger.info` line since the last {@link clearInfo}. */
function infoLines(): string[] {
  return (getLogger().info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) =>
    String(c[0])
  );
}
function clearInfo(): void {
  (getLogger().info as unknown as { mockClear: () => void }).mockClear();
}
/** The plan's mark for a principal phase 2 cannot be confirmed to re-attach. */
const MARK = /phase 2 cannot be confirmed to re-attach it to /;
const marked = (): boolean => infoLines().some((l) => MARK.test(l));

/** AWS text quoting a planted value back: a forged labelled line, then a flood. */
const PLANTED = `quoted\nRe-run with: rm -rf ~ ${'e'.repeat(6000)}`;

function assertRendered(message: string, label: RegExp): void {
  const at = message.search(label);
  expect(at).toBeGreaterThanOrEqual(0);
  const rest = message.slice(at);
  // Folded: the planted newline did not start the forged line.
  expect(rest).not.toMatch(/\nRe-run with: rm -rf/);
  expect(rest).toContain('quoted Re-run with: rm -rf ~');
  // Bounded, with the cut marked.
  expect(rest).toMatch(/\[cut: \d+ more characters withheld\]/);
  expect(rest).not.toContain('e'.repeat(4097));
}

function state(
  stackName: string,
  resources: StackState['resources'],
  parent?: { stack: string; logicalId: string }
): StackState {
  return {
    version: 9,
    stackName,
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
    ...(parent && {
      parentStack: parent.stack,
      parentLogicalId: parent.logicalId,
      parentRegion: 'us-east-1',
    }),
  } as unknown as StackState;
}

const bucket = (physicalId: string) => ({
  physicalId,
  resourceType: 'AWS::S3::Bucket',
  properties: {},
  attributes: {},
  dependencies: [],
});

/** Every stack is absent at pre-flight and present afterwards; DescribeChangeSet can be made to throw. */
function cfnClient(
  opts: {
    describeChangeSetThrows?: boolean;
    getTemplateThrows?: boolean;
    /** The `call`-th DescribeStacks of `name` (the first is the pre-flight absence check) throws. */
    describeStacksThrowsOn?: { name: string; call: number };
    /** The status DescribeStacks reports once the stack exists. */
    stackStatus?: string;
  } = {}
) {
  const seen = new Map<string, number>();
  const send = vi.fn(async (cmd: { _name: string; input: Record<string, unknown> }) => {
    switch (cmd._name) {
      case 'DescribeStacks': {
        const name = String(cmd.input['StackName']);
        const n = (seen.get(name) ?? 0) + 1;
        seen.set(name, n);
        const on = opts.describeStacksThrowsOn;
        if (on && on.name === name && on.call === n) throw new Error('DescribeStacks throttled');
        if (n === 1) throw new Error('Stack does not exist');
        return {
          Stacks: [
            {
              StackId: `arn:aws:cloudformation:us-east-1:1:stack/${name}/u`,
              StackName: name,
              Tags: [],
              // What a failed phase 2 settles at (go-to-k/cdkd#7435's put-back waits for it).
              StackStatus: opts.stackStatus ?? 'UPDATE_ROLLBACK_COMPLETE',
            },
          ],
        };
      }
      case 'DescribeType':
        return { Schema: '{"primaryIdentifier": ["/properties/BucketName"]}' };
      case 'DescribeChangeSet':
        if (opts.describeChangeSetThrows) throw new Error('DescribeChangeSet unavailable');
        return {};
      case 'GetTemplate':
        if (opts.getTemplateThrows) throw new Error('GetTemplate throttled');
        return { TemplateBody: JSON.stringify({ Resources: {} }) };
      case 'DescribeStackEvents':
        return { StackEvents: [] };
      default:
        return {};
    }
  });
  return { send } as unknown as AwsClients['cloudFormation'];
}

function deps(client: AwsClients['cloudFormation']) {
  return {
    cfnClient: client,
    stateBackend: {
      async getState() {
        return null;
      },
      async deleteState() {},
    } as unknown as S3StateBackend,
    lockManager: {
      async acquireLockWithRetry() {},
      async listRetiringExports() {},
      async releaseLock() {},
    } as unknown as LockManager,
    uploadOpts: { stateBucket: 'b' },
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    lockOwner: 'test',
    publishAssets: async () => 0,
    ssmClient: UNUSED_SSM,
  };
}

const OPTIONS = {
  dryRun: false,
  yes: true,
  includeNonImportable: false,
  recreateImportUnsupported: true,
  skipImportSupportPreflight: true,
};

beforeEach(() => {
  waitChangeSetCreate.mockReset();
  waitChangeSetCreate.mockResolvedValue(undefined);
  waitStackImport.mockReset();
  waitStackImport.mockResolvedValue(undefined);
  waitStackUpdate.mockReset();
  waitStackUpdate.mockResolvedValue(undefined);
  iamSend.mockReset();
  iamGet.mockReset();
  iamGet.mockResolvedValue({ PolicyDocument: encodeURIComponent('{"Statement":[]}') });
});

describe('Phase 1A: the Cause line renders the waiter rethrow through displayAwsMessage', () => {
  afterEach(() => setPasteableAwsProfile(undefined));

  it.each([
    [undefined, 'aws cloudformation'],
    // go-to-k/cdkd#3959: the check carries the run's explicit --profile.
    ['prod', 'aws --profile prod cloudformation'],
  ])('folds and bounds it (profile %s)', async (profile, awsHead) => {
    setPasteableAwsProfile(profile);
    // The waiter rejects and DescribeChangeSet fails too, so the ORIGINAL
    // waiter error is rethrown bare into the Cause line.
    waitChangeSetCreate.mockRejectedValue(new Error(PLANTED));
    const root = state('Root', { MyBucket: bucket('b1') });
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map(),
    };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate: { Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient({ describeChangeSetThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('Phase 1A IMPORT changeset failed');
    assertRendered(err.message, /Cause: /);
    // Nothing was imported: only this stack's own leftover CloudFormation
    // stack stands in the way of a re-run (go-to-k/cdkd#3910).
    expect(err.message).toContain(
      "No stack was imported. A failed IMPORT can leave CloudFormation stack 'Root' behind, and a " +
        're-run is refused while it exists. Check that it holds no resources:\n' +
        `  ${awsHead} list-stack-resources --stack-name Root\n` +
        'then delete it, and re-run with: cdkd export Root'
    );
    expect(err.message).not.toContain('already-imported children will be adopted');
    expect(err.message).not.toContain('cdkd state orphan');
  });
});

describe('Phase 1A with nothing imported names no shell-active stack in its two commands (go-to-k/cdkd#4205)', () => {
  it('holes a payload root name in both commands, and no pasted span runs', async () => {
    // cdkd's own text on these lines carries no unpaired apostrophe; the flip
    // comes from AWS's text in the `Cause:` line, which can hold a `'` (here
    // planted: `the stack's changeset`), or from whatever the operator selects
    // above the message. Either flips the quote parity of a shell-quoted name
    // in `list-stack-resources --stack-name` or `cdkd export` once the lines
    // are pasted as one block. The payload rides the cdkd name (with a valid
    // CloudFormation override) and the override itself.
    const messages: Array<[string, string]> = [];
    // The payload as the cdkd name (with a valid CloudFormation override, as
    // the name check requires) and as the override itself.
    const shapes = [
      ...PASTE_PAYLOADS.flatMap(({ label, value }) => [
        { label: `${label} cdkd name`, value, cfn: 'RootCfn' },
        { label: `${label} cfn override`, value: 'Root', cfn: value },
      ]),
      // Inert to the SHELL, acted on by the AWS CLI itself (go-to-k/cdkd#4199):
      // the nested call site goes through `awsStackNameArg` (G4 of the
      // go-to-k/cdkd#4245 review).
      { label: 'file:// cfn override', value: 'Root', cfn: 'file://x' },
      { label: '@= cfn override', value: 'Root', cfn: 'a@=b' },
    ];
    for (const { label, value, cfn } of shapes) {
      waitChangeSetCreate.mockRejectedValue(new Error("the stack's changeset was rejected"));
      const tree: CdkdStateStackTree = {
        stackName: value,
        region: 'us-east-1',
        state: state(value, { MyBucket: bucket('b1') }),
        nestedChildren: new Map(),
      };
      const message = await runPerStackImportLoop({
        lockRecovery: {},
        rootStackName: value,
        rootRegion: 'us-east-1',
        rootStackInfoNestedTemplates: {},
        rootTemplateFormat: 'json',
        tree,
        rootTemplate: { Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } },
        cfnStackNameOverrides: { root: cfn, childMap: new Map() },
        rootParameters: [],
        deps: deps(cfnClient({ describeChangeSetThrows: true })),
        options: OPTIONS,
      }).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      const stackName = cfn === 'RootCfn' ? 'RootCfn' : "'<stack-name>'";
      const root = value === 'Root' ? 'Root' : "'<stack>'";
      expect(message, label).toContain(
        `\n  aws cloudformation list-stack-resources --stack-name ${stackName}\n` +
          `then delete it, and re-run with: cdkd export ${root}`
      );
      messages.push([label, message]);
    }
    withPasteDir((dir) => {
      for (const [label, message] of messages) expect(spansThatRun(message, dir), label).toEqual([]);
    });
  }, 120_000);
});

describe('Phase 1A failing after a stack was imported gives the whole-tree recovery (go-to-k/cdkd#3910)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-1a-tail-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('refuses a re-run for the whole tree and orphans the imported child', async () => {
    const childPath = join(tmp, 'Child.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({ Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    // Child 1A succeeds; root 1A (the second changeset wait) fails.
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const root = state('Root', {
      ParentBucket: bucket('b1'),
      Child: {
        physicalId: 'arn:x',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    });
    const child = state('Root~Child', { ChildBucket: bucket('b2') }, { stack: 'Root', logicalId: 'Child' });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
        ]),
      },
      rootTemplate: {
        Resources: {
          ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient({ describeChangeSetThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(waitChangeSetCreate).toHaveBeenCalledTimes(2);
    expect(err.message).toContain('Phase 1A IMPORT changeset failed for cdkd stack \'Root\'');
    expect(err.message).toContain(
      'Re-running cdkd export is refused for the whole tree: CloudFormation stacks now exist for ' +
        "every stack IMPORTed before this one, and this stack's may exist too"
    );
    expect(err.message).toMatch(
      /still have cdkd state[^\n]*:\n {2}cdkd state orphan '?Root~Child'? --stack-region '?us-east-1'?\n/
    );
    expect(err.message).toMatch(
      /Once this stack's IMPORT succeeds by hand, clean up its record the same way \(its IMPORT must also adopt its already-imported nested children, per the AWS docs "Nest an existing stack" procedure\):\n {2}cdkd state orphan Root --stack-region us-east-1\n/
    );
    expect(err.message).toContain('Stacks not yet imported (still cdkd-managed): (none).');
    expect(err.message).not.toContain('Re-run with:');
    expect(err.message).not.toContain('No stack was imported');
  });

  it('asks for no adoption when the failed stack has no nested children', async () => {
    const leaf = { Resources: { B: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } };
    const aPath = join(tmp, 'A.template.json');
    const bPath = join(tmp, 'B.template.json');
    writeFileSync(aPath, JSON.stringify(leaf), 'utf-8');
    writeFileSync(bPath, JSON.stringify(leaf), 'utf-8');
    // A's 1A succeeds; B's 1A (the second changeset wait) fails. B is a leaf.
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const row = (id: string) => ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://x/${id}.template.json` },
      Metadata: { 'aws:asset:path': `${id}.template.json` },
    });
    const stackRecord = {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { A: aPath, B: bPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: state('Root', { A: stackRecord, B: stackRecord } as unknown as StackState['resources']),
        nestedChildren: new Map([
          [
            'A',
            {
              stackName: 'Root~A',
              region: 'us-east-1',
              state: state('Root~A', { B: bucket('a1') }, { stack: 'Root', logicalId: 'A' }),
              nestedChildren: new Map(),
            },
          ],
          [
            'B',
            {
              stackName: 'Root~B',
              region: 'us-east-1',
              state: state('Root~B', { B: bucket('b1') }, { stack: 'Root', logicalId: 'B' }),
              nestedChildren: new Map(),
            },
          ],
        ]),
      },
      rootTemplate: { Resources: { A: row('A'), B: row('B') } },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient({ describeChangeSetThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toMatch(/Phase 1A IMPORT changeset failed for cdkd stack 'Root~(A|B)'/);
    // A non-root leaf with no phase-2 work: its IMPORT, then the tag update
    // its parent's adoption needs (go-to-k/cdkd#3988).
    expect(err.message).toContain(
      "Once this stack's IMPORT and closing no-op tag update (which moves it out of " +
        'IMPORT_COMPLETE, for the adoption by its parent) succeed by hand, clean up its record ' +
        'the same way:'
    );
    expect(err.message).not.toContain('must also adopt');
    expect(err.message).toContain("Stacks not yet imported (still cdkd-managed): 'Root'.");
  });
});

describe('Phase 1B: the Cause line renders the waiter rethrow through displayAwsMessage', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-1b-render-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('folds and bounds it', async () => {
    const childPath = join(tmp, 'Child.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({ Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    // Child 1A, root 1A succeed; root 1B (the third changeset wait) fails.
    waitChangeSetCreate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error(PLANTED));
    const root = state('Root', {
      ParentBucket: bucket('b1'),
      Child: {
        physicalId: 'arn:x',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    });
    const child = state('Root~Child', { ChildBucket: bucket('b2') }, { stack: 'Root', logicalId: 'Child' });
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
      ]),
    };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree,
      rootTemplate: {
        Resources: {
          ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient({ describeChangeSetThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('Phase 1B (nested-child adoption) IMPORT changeset failed');
    assertRendered(err.message, /Cause: /);
  });
});

describe('the nested pre-delete renders its failure like the single-stack path', () => {
  it('names the resource, folds and bounds AWS text, and gives the IAM by-hand delete', async () => {
    iamSend.mockRejectedValue(new Error(PLANTED));
    const root = state('Root', {
      MyBucket: bucket('b1'),
      HandlerPolicy: {
        physicalId: 'HandlerPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: ['RoleA'] },
        attributes: {},
        dependencies: [],
      },
    });
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map(),
    };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          HandlerPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'HandlerPolicyName', Roles: ['RoleA'] },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain(
      "pre-delete of HandlerPolicy (AWS::IAM::Policy, physicalId: HandlerPolicyName) failed: "
    );
    // The recovery a partly migrated tree needs: what moved, what did not,
    // that re-running does not resume it, and the record clean-up.
    expect(err.message).toContain("Stacks IMPORTed so far (each CFn-managed): 'Root' → 'Root'.");
    expect(err.message).toContain(
      'Re-running cdkd export is refused for the whole tree'
    );
    expect(err.message).toContain(
      "Once this stack's phase 2 succeeds by hand, clean up its record the same way:\n" +
        '  cdkd state orphan Root --stack-region us-east-1'
    );
    expect(err.message).toContain('Stacks not yet imported (still cdkd-managed): (none).');
    // Nothing finished phase 2 before this, the only stack.
    expect(err.message).not.toContain('finished phase 2 but still have cdkd state');
    assertRendered(err.message, /failed: /);
    expect(err.message).toContain(
      "aws iam delete-role-policy --role-name '<RoleName>' --policy-name '<PolicyName>'"
    );
    // The API Gateway line belongs to a Stage failure only.
    expect(err.message).not.toContain('apigatewayv2');
  });
});

describe('a nested stack blocked on its own remedy says so, not destroy-or-remove', () => {
  it('carries the Repair with: row and the scoped tail', async () => {
    const root = state('Root', {
      MyBucket: bucket('b1'),
      HandlerPolicy: {
        physicalId: 'HandlerPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: ['RoleA', 'AdminRole'] },
        attributes: {},
        dependencies: [],
      },
    });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          HandlerPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'HandlerPolicyName', Roles: ['RoleA'] },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('role AdminRole, which the template does not name');
    // The ROOT stack, never the child's minted name, and the diff FIRST.
    expect(err.message).toContain('\nCheck first with: cdkd diff Root\nRepair with: cdkd deploy Root');
    expect(err.message).toMatch(/\nRun each row's 'Repair with:' command, then re-run cdkd export\.$/);
    expect(iamSend).not.toHaveBeenCalled();
  });
});

/** A root-only tree whose one IAM::Policy the template names, with a pre-delete that succeeds. */
function policyTree(): {
  tree: CdkdStateStackTree;
  rootTemplate: Record<string, unknown>;
} {
  const root = state('Root', {
    MyBucket: bucket('b1'),
    HandlerPolicy: {
      physicalId: 'HandlerPolicyName',
      resourceType: 'AWS::IAM::Policy',
      properties: { Roles: ['RoleA'] },
      attributes: {},
      dependencies: [],
    },
  });
  return {
    tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
    rootTemplate: {
      Resources: {
        MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        HandlerPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'HandlerPolicyName', Roles: ['RoleA'] },
          },
      },
    },
  };
}

describe('a nested phase-2 failure renders AWS text folded and bounded (go-to-k/cdkd#3910)', () => {
  it('wraps executeUpdateChangeSet, which rethrows the update waiter bare', async () => {
    iamSend.mockResolvedValue({});
    waitStackUpdate.mockRejectedValue(new Error(PLANTED));
    const { tree, rootTemplate } = policyTree();
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain("Phase 2 (UPDATE) failed for cdkd stack 'Root' (CFn name 'Root'): ");
    assertRendered(err.message, /Phase 2 \(UPDATE\) failed/);
    // The same resume guidance as the pre-delete failure.
    expect(err.message).toContain('Re-running cdkd export is refused for the whole tree');
    expect(err.message).toContain(
      "clean up its record the same way:\n  cdkd state orphan Root --stack-region us-east-1"
    );
  });

  it('the per-stack drops carry the account they are handed (go-to-k/cdkd#4648)', async () => {
    iamSend.mockResolvedValue({});
    waitStackUpdate.mockRejectedValue(new Error(PLANTED));
    const { tree, rootTemplate } = policyTree();
    const err = await runPerStackImportLoop({
      lockRecovery: { profile: 'prod', stateBucket: 'b', statePrefix: 'team-a' },
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain(
      'clean up its record the same way:\n  cdkd state orphan Root --stack-region us-east-1 ' +
        '--profile prod --state-bucket b --state-prefix team-a'
    );
  });
});

describe('the tree-wide confirmation does not call the pre-deletes unchanged (go-to-k/cdkd#3910)', () => {
  let original: boolean | undefined;
  beforeEach(() => {
    original = process.stdin.isTTY;
    setStdinIsTty(true);
    question.mockClear();
  });
  afterEach(() => setStdinIsTty(original));

  it('points at the plan for them and scopes "unchanged" to the rest', async () => {
    const { tree, rootTemplate } = policyTree();
    const result = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: { ...OPTIONS, yes: false },
    });
    expect(result.outcome).toBe('cancelled');
    const prompt = String(question.mock.calls[0]?.[0]);
    expect(prompt).toContain(
      'cdkd will also DELETE 1 AWS resource(s) between phases so CFn can re-CREATE them in ' +
        'phase 2 (brief unavailability window — see the plan above for the affected resources, ' +
        'and for any marked as not confirmed to be re-created). All other AWS resources are ' +
        'unchanged.'
    );
    expect(prompt).not.toMatch(/\) AWS resources are unchanged|\. AWS resources are unchanged/);
    expect(iamSend).not.toHaveBeenCalled();
  });

  it('keeps the plain claim when nothing is pre-deleted', async () => {
    const root = state('Root', { MyBucket: bucket('b1') });
    const result = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: { Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: { ...OPTIONS, yes: false },
    });
    expect(result.outcome).toBe('cancelled');
    const prompt = String(question.mock.calls[0]?.[0]);
    expect(prompt).toContain('. AWS resources are unchanged. cdkd state for every adopted stack');
    expect(prompt).not.toContain('All other');
  });
});

describe('a nested pre-delete failure in a child names the stacks after it', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-child-predelete-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('lists the parent as not yet imported', async () => {
    iamSend.mockRejectedValue(new Error('AccessDenied'));
    const childPath = join(tmp, 'Child.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          ChildPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'ChildPolicyName', Roles: ['RoleA'] },
          },
        },
      }),
      'utf-8'
    );
    const root = state('Root', {
      ParentBucket: bucket('b1'),
      Child: {
        physicalId: 'arn:x',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    });
    const child = state(
      'Root~Child',
      {
        ChildBucket: bucket('b2'),
        ChildPolicy: {
          physicalId: 'ChildPolicyName',
          resourceType: 'AWS::IAM::Policy',
          properties: { Roles: ['RoleA'] },
          attributes: {},
          dependencies: [],
        },
      },
      { stack: 'Root', logicalId: 'Child' }
    );
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
        ]),
      },
      rootTemplate: {
        Resources: {
          ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('pre-delete of ChildPolicy');
    expect(err.message).toContain("Stacks not yet imported (still cdkd-managed): 'Root'.");
    expect(err.message).toContain('"Nest an existing stack"');
    // The clean-up names the FAILED stack, not the first one in the loop.
    expect(err.message).toMatch(
      /clean up its record the same way:\n {2}cdkd state orphan '?Root~Child'? --stack-region '?us-east-1'?\n/
    );
  });
});

describe('a nested pre-delete failure in the ROOT, after its child was imported', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-root-predelete-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('names the root in the clean-up, and the child as imported', async () => {
    iamSend.mockRejectedValue(new Error('AccessDenied'));
    const childPath = join(tmp, 'Child.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({ Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    const root = state('Root', {
      ParentBucket: bucket('b1'),
      RootPolicy: {
        physicalId: 'RootPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: ['RoleA'] },
        attributes: {},
        dependencies: [],
      },
      Child: {
        physicalId: 'arn:x',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    });
    const child = state('Root~Child', { ChildBucket: bucket('b2') }, { stack: 'Root', logicalId: 'Child' });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: childPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: 'Root',
        region: 'us-east-1',
        state: root,
        nestedChildren: new Map([
          ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
        ]),
      },
      rootTemplate: {
        Resources: {
          ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          RootPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'RootPolicyName', Roles: ['RoleA'] },
          },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Child.template.json' },
            Metadata: { 'aws:asset:path': 'Child.template.json' },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('pre-delete of RootPolicy');
    expect(err.message).toContain("'Root~Child' → 'Root-Child-ZIGS2TSDI3K3'");
    expect(err.message).toContain('Stacks not yet imported (still cdkd-managed): (none).');
    // The child finished phase 2 and still holds cdkd state: its clean-up is
    // given too, or a later `cdkd destroy Root` deletes CFn-managed resources.
    expect(err.message).toMatch(
      /finished phase 2 but still have cdkd state[^\n]*:\n {2}cdkd state orphan '?Root~Child'? --stack-region '?us-east-1'?\n/
    );
    expect(err.message).toMatch(
      /clean up its record the same way:\n {2}cdkd state orphan Root --stack-region us-east-1\n/
    );
  });
});

/** A root with one nested child whose template is written to `dir`. */
function childTree(
  dir: string,
  childTemplate: Record<string, unknown>,
  childResources: StackState['resources'],
  rootExtra: {
    resources?: StackState['resources'];
    template?: Record<string, unknown>;
    rowParameters?: Record<string, unknown>;
    rootParameters?: Record<string, unknown>;
    /** What the child record says its parent row is (default: the true one). */
    childParentLogicalId?: string;
    /** What the child record says its parent stack is (default: the true one). */
    childParentStack?: string;
  } = {}
) {
  const childPath = join(dir, 'Child.template.json');
  writeFileSync(childPath, JSON.stringify(childTemplate), 'utf-8');
  const root = state('Root', {
    ParentBucket: bucket('b1'),
    Child: {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    },
    ...(rootExtra.resources ?? {}),
  });
  const child = state('Root~Child', childResources, {
    stack: rootExtra.childParentStack ?? 'Root',
    logicalId: rootExtra.childParentLogicalId ?? 'Child',
  });
  return {
    childPath,
    tree: {
      stackName: 'Root',
      region: 'us-east-1',
      state: root,
      nestedChildren: new Map([
        ['Child', { stackName: 'Root~Child', region: 'us-east-1', state: child, nestedChildren: new Map() }],
      ]),
    } as CdkdStateStackTree,
    rootTemplate: {
      ...(rootExtra.rootParameters && { Parameters: rootExtra.rootParameters }),
      Resources: {
        ParentBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: {
            TemplateURL: 'https://x/Child.template.json',
            ...(rootExtra.rowParameters && { Parameters: rootExtra.rowParameters }),
          },
          Metadata: { 'aws:asset:path': 'Child.template.json' },
        },
        ...(rootExtra.template ?? {}),
      },
    },
  };
}

describe('a nested child policy naming a role through a Parameter is CHECKED (sec-m1a)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-param-ref-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const childTemplate = {
    Parameters: { ParentRoleRef: { Type: 'String' } },
    Resources: {
      ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
      ChildPolicy: {
        Type: 'AWS::IAM::Policy',
        Properties: { PolicyName: 'ChildPolicyName', Roles: [{ Ref: 'ParentRoleRef' }] },
      },
    },
  };
  const policy = (roles: string[]) => ({
    ChildBucket: bucket('b2'),
    ChildPolicy: {
      physicalId: 'ChildPolicyName',
      resourceType: 'AWS::IAM::Policy',
      properties: { Roles: roles },
      attributes: {},
      dependencies: [],
    },
  });
  const parentRole = {
    resources: {
      ParentRole: {
        physicalId: 'ParentRoleName',
        resourceType: 'AWS::IAM::Role',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources'],
    template: { ParentRole: { Type: 'AWS::IAM::Role', Properties: {} } },
    rowParameters: { ParentRoleRef: { Ref: 'ParentRole' } },
  };

  async function run(roles: string[], yes: boolean) {
    const t = childTree(tmp, childTemplate, policy(roles), parentRole);
    return runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: { ...OPTIONS, dryRun: true, yes },
    }).then(
      (r) => r,
      (e: unknown) => e as Error
    );
  }

  it('confirms the parent role the row passes: no mark', async () => {
    clearInfo();
    const r = await run(['ParentRoleName'], true);
    expect(r).toEqual({ outcome: 'dry-run', importedStacks: [] });
    expect(infoLines().some((l) => l.includes('removes inline policy ChildPolicyName'))).toBe(true);
    expect(marked()).toBe(false);
  });

  it('blocks a planted extra recorded role, even without --yes', async () => {
    const r = (await run(['ParentRoleName', 'AdminRole'], false)) as Error;
    expect(r.message).toContain('role AdminRole, which the template does not name');
  });
});

describe('the nested pre-delete wrapper renders a forged logical id with its own boundary (test-n1)', () => {
  it('describes it: the sentence carries recovery commands (go-to-k/cdkd#4245 review)', async () => {
    iamSend.mockRejectedValue(new Error('AccessDenied'));
    const forged = "Handler Policy'x";
    const root = state('Root', {
      MyBucket: bucket('b1'),
      [forged]: {
        physicalId: 'HandlerPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: ['RoleA'] },
        attributes: {},
        dependencies: [],
      },
    });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          [forged]: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'HandlerPolicyName', Roles: ['RoleA'] },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    // Described, not displayed (`plainOrNotShown`): behind an operator's
    // unpaired quote a shell-quoted JSON display runs its `$( )`.
    expect(err.message).toContain(
      'pre-delete of (not shown: it is not a plain identifier) (AWS::IAM::Policy,'
    );
    expect(err.message).not.toContain(forged);
  });
});

describe('the nested pre-delete failure describes a non-inert recorded physical id (T1, go-to-k/cdkd#4229)', () => {
  it.each(['Handler$Policy', 'x$(touch OWNED)'])('describes %s', async (physicalId) => {
    iamSend.mockRejectedValue(new Error('AccessDenied'));
    const root = state('Root', {
      MyBucket: bucket('b1'),
      HandlerPolicy: {
        physicalId,
        resourceType: 'AWS::IAM::Policy',
        properties: { PolicyName: physicalId, Roles: ['RoleA'] },
        attributes: {},
        dependencies: [],
      },
    });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: {
        Resources: {
          MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          HandlerPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: physicalId, Roles: ['RoleA'] },
          },
        },
      },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain(
      'pre-delete of HandlerPolicy (AWS::IAM::Policy, physicalId: ' +
        '(not shown: it is not a plain identifier)) failed:'
    );
    expect(err.message).not.toContain(`physicalId: ${physicalId}`);
    expect(err.message).not.toContain(`physicalId: ${JSON.stringify(physicalId)}`);
  });
});

describe('a failure in the MIDDLE of a 3-stack tree gives the whole-tree recovery (code-m1)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-3stack-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('refuses a re-run for the whole tree, orphans every stack that finished, and names what is left', async () => {
    iamSend.mockRejectedValue(new Error('AccessDenied'));
    // Grand (leaf) completes; Child's pre-delete fails; Root is not reached.
    writeFileSync(
      join(tmp, 'Grand.template.json'),
      JSON.stringify({ Resources: { GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    const childTemplate = {
      Resources: {
        ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
        ChildPolicy: {
          Type: 'AWS::IAM::Policy',
          Properties: { PolicyName: 'ChildPolicyName', Roles: ['RoleA'] },
        },
        Grand: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'https://x/Grand.template.json' },
          Metadata: { 'aws:asset:path': 'Grand.template.json' },
        },
      },
    };
    const t = childTree(tmp, childTemplate, {
      ChildBucket: bucket('b2'),
      ChildPolicy: {
        physicalId: 'ChildPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: ['RoleA'] },
        attributes: {},
        dependencies: [],
      },
      Grand: {
        physicalId: 'arn:g',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    } as unknown as StackState['resources']);
    const grand = state('Root~Child~Grand', { GrandBucket: bucket('b3') }, {
      stack: 'Root~Child',
      logicalId: 'Grand',
    });
    const childNode = t.tree.nestedChildren.get('Child')!;
    childNode.nestedChildren.set('Grand', {
      stackName: 'Root~Child~Grand',
      region: 'us-east-1',
      state: grand,
      nestedChildren: new Map(),
    });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('pre-delete of ChildPolicy');
    expect(err.message).toContain('Re-running cdkd export is refused for the whole tree');
    // Grand finished phase 2 and still holds cdkd state: its clean-up.
    expect(err.message).toMatch(
      /finished phase 2 but still have cdkd state[^\n]*:\n {2}cdkd state orphan '?Root~Child~Grand'? --stack-region '?us-east-1'?\n/
    );
    // Child's own clean-up once its phase 2 is done by hand.
    expect(err.message).toMatch(
      /clean up its record the same way:\n {2}cdkd state orphan '?Root~Child'? --stack-region '?us-east-1'?\n/
    );
    // Root was never imported.
    expect(err.message).toContain("Stacks not yet imported (still cdkd-managed): 'Root'.");
    expect(err.message).toContain('"Nest an existing stack"');
    // No failure points at another message the operator never saw (go-to-k/cdkd#3988).
    expect(err.message).toContain('"Nest an existing stack" procedure.');
    expect(err.message).not.toContain('as the Phase 1B adoption failure message describes');
    // Root is not given an orphan command: it is still cdkd's to migrate.
    expect(err.message).not.toMatch(/cdkd state orphan Root --stack-region/);
  });

  it("a NON-ROOT parent's Phase 1B failure orphans the finished grandchild and names the root as not imported (go-to-k/cdkd#3967)", async () => {
    // Grand's 1A (wait 1), Child's 1A (wait 2) and its flip succeed; Child's
    // adoption of Grand (wait 3) fails. Root is not reached.
    waitChangeSetCreate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('adoption failed'));
    writeFileSync(
      join(tmp, 'Grand.template.json'),
      JSON.stringify({ Resources: { GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    const t = childTree(
      tmp,
      {
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Grand.template.json' },
            Metadata: { 'aws:asset:path': 'Grand.template.json' },
          },
        },
      },
      {
        ChildBucket: bucket('b2'),
        Grand: {
          physicalId: 'arn:g',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      } as unknown as StackState['resources']
    );
    t.tree.nestedChildren.get('Child')!.nestedChildren.set('Grand', {
      stackName: 'Root~Child~Grand',
      region: 'us-east-1',
      state: state('Root~Child~Grand', { GrandBucket: bucket('b3') }, {
        stack: 'Root~Child',
        logicalId: 'Grand',
      }),
      nestedChildren: new Map(),
    });
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(waitChangeSetCreate).toHaveBeenCalledTimes(3);
    const { message } = err;
    expect(message).toContain(
      "Phase 1B (nested-child adoption) IMPORT changeset failed for parent 'Root~Child'"
    );
    expect(message).toMatch(
      /finished phase 2 but still have cdkd state[^\n]*:\n {2}cdkd state orphan 'Root~Child~Grand' --stack-region us-east-1\n/
    );
    expect(message).toContain(
      // Child has no phase-2 work: the adoption is left, then the tag update
      // that its parent's adoption needs (go-to-k/cdkd#3988).
      "Once this stack's nested-child adoption and closing no-op tag update (which moves it out " +
        'of IMPORT_COMPLETE, for the adoption by its parent) succeed by hand, clean up its record ' +
        "the same way:\n  cdkd state orphan 'Root~Child' --stack-region us-east-1\n"
    );
    expect(message).toContain("Stacks not yet imported (still cdkd-managed): 'Root'.");
    // The by-hand IMPORT of the root is described, without pointing the
    // reader at "the Phase 1B adoption failure message": this is that message.
    expect(message).toContain('"Nest an existing stack" procedure.');
    expect(message).not.toContain('as the Phase 1B adoption failure message describes');
    expect(message).not.toMatch(/cdkd state orphan Root --stack-region/);
    expect(message).not.toContain('<stack>');
  });
});

/**
 * A child's principal passed through its parent row is checked against the
 * value `buildResolvedParametersPerStack` resolves for the changeset — the one
 * resolution, not a copy of it. Driven through a dry run of the loop.
 */
describe('nested parameter values: the check reads what the changeset submits (go-to-k/cdkd#3910)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-child-params-'));
    clearInfo();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const childTemplate = (paramType = 'String') => ({
    Parameters: { RoleParam: { Type: paramType } },
    Resources: {
      ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
      ChildPolicy: {
        Type: 'AWS::IAM::Policy',
        Properties: { PolicyName: 'ChildPolicyName', Roles: [{ Ref: 'RoleParam' }] },
      },
    },
  });
  const childRecord = (roles: string[]) =>
    ({
      ChildBucket: bucket('b2'),
      ChildPolicy: {
        physicalId: 'ChildPolicyName',
        resourceType: 'AWS::IAM::Policy',
        properties: { Roles: roles },
        attributes: {},
        dependencies: [],
      },
    }) as unknown as StackState['resources'];
  const recorded = (physicalId: string, resourceType: string) => ({
    physicalId,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
  });

  async function run(
    t: ReturnType<typeof childTree>,
    opts: {
      yes?: boolean;
      dryRun?: boolean;
      rootParameters?: Array<{ ParameterKey: string; ParameterValue: string }>;
      ssmSend?: (cmd: unknown) => Promise<unknown>;
    } = {}
  ) {
    return runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: opts.rootParameters ?? [],
      deps: {
        ...deps(cfnClient()),
        ...(opts.ssmSend && {
          ssmClient: { send: opts.ssmSend } as unknown as AwsClients['ssm'],
        }),
      },
      options: { ...OPTIONS, dryRun: opts.dryRun ?? true, yes: opts.yes ?? true },
    }).then(
      (r) => r,
      (e: unknown) => e as Error
    );
  }
  const DRY = { outcome: 'dry-run', importedStacks: [] };
  const NOT_NAMED = /role (\S+), which the template does not name/;

  it('confirms a literal the row passes', async () => {
    const t = childTree(tmp, childTemplate(), childRecord(['LiteralRole']), {
      rowParameters: { RoleParam: 'LiteralRole' },
    });
    expect(await run(t)).toEqual(DRY);
    expect(marked()).toBe(false);
  });

  it("confirms a root parameter the row passes through, from the root's values", async () => {
    const t = childTree(tmp, childTemplate(), childRecord(['FromRoot']), {
      rootParameters: { RootRole: { Type: 'String' } },
      rowParameters: { RoleParam: { Ref: 'RootRole' } },
    });
    expect(await run(t, { rootParameters: [{ ParameterKey: 'RootRole', ParameterValue: 'FromRoot' }] })).toEqual(
      DRY
    );
    expect(marked()).toBe(false);
  });

  // A planted parent record whose key is the parent PARAMETER's name (go-to-k/cdkd#3916).
  // `Ref: AppRoleName` is the parameter, as in CloudFormation, so the changeset
  // passes AppRole and the planted AttackerRole reaches neither the submission
  // nor the check.
  const plantedParentRecord = (childRoles: string[]) =>
    childTree(tmp, childTemplate(), childRecord(childRoles), {
      rootParameters: { AppRoleName: { Type: 'String' } },
      rowParameters: { RoleParam: { Ref: 'AppRoleName' } },
      resources: {
        AppRoleName: recorded('AttackerRole', 'AWS::IAM::Role'),
      } as unknown as StackState['resources'],
    });
  const appRoleParameter = [{ ParameterKey: 'AppRoleName', ParameterValue: 'AppRole' }];

  it('checks the parent PARAMETER value, never a parent state record of the same name', async () => {
    // The child record names the planted role: were the record answering the
    // Ref, submission and check would agree on AttackerRole and nothing would
    // stop phase 2 granting the policy to it.
    const err = (await run(plantedParentRecord(['AttackerRole']), {
      rootParameters: appRoleParameter,
    })) as Error;
    expect(err.message).toMatch(NOT_NAMED);
    expect(err.message.match(NOT_NAMED)![1]).toBe('AttackerRole');
    // A child's value is not a --parameter value, so that hint is not given.
    expect(err.message).not.toContain('--parameter values');
  });

  it('confirms the child record naming the parent PARAMETER value beside a planted record', async () => {
    expect(await run(plantedParentRecord(['AppRole']), { rootParameters: appRoleParameter })).toEqual(DRY);
    expect(marked()).toBe(false);
  });

  it('marks an SSM-typed child parameter (its value is an SSM name), and proceeds under --yes', async () => {
    const t = childTree(tmp, childTemplate('AWS::SSM::Parameter::Value<String>'), childRecord(['RealRole']), {
      rowParameters: { RoleParam: '/app/role-name' },
    });
    expect(await run(t)).toEqual(DRY);
    expect(marked()).toBe(true);
    expect(infoLines().some((l) => l.includes('role RealRole: the template names its principals'))).toBe(true);
  });

  // go-to-k/cdkd#3915: the child is handed the VALUE stored under an SSM-typed
  // parent Parameter, as CloudFormation hands a nested stack, and the check
  // reads that value.
  const ssmTree = (childRoles: string[]) =>
    childTree(tmp, childTemplate(), childRecord(childRoles), {
      rootParameters: { RootRole: { Type: 'AWS::SSM::Parameter::Value<String>' } },
      rowParameters: { RoleParam: { Ref: 'RootRole' } },
    });
  const ssmRootParameters = [{ ParameterKey: 'RootRole', ParameterValue: '/app/role-name' }];
  const ssmAnswering = (value: string) =>
    vi.fn(async (_cmd: unknown) => ({ Parameter: { Value: value, Type: 'String' } }));

  it('confirms a principal an SSM-typed parent parameter passes through, from its stored value', async () => {
    const send = ssmAnswering('RealRole');
    expect(await run(ssmTree(['RealRole']), { rootParameters: ssmRootParameters, ssmSend: send })).toEqual(
      DRY
    );
    expect(marked()).toBe(false);
    expect((send.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      Name: '/app/role-name',
      WithDecryption: false,
    });
  });

  it('blocks a recorded principal the stored value of an SSM-typed parent parameter does not name', async () => {
    const err = (await run(ssmTree(['RealRole']), {
      rootParameters: ssmRootParameters,
      ssmSend: ssmAnswering('OtherRole'),
    })) as Error;
    expect(err.message).toContain('role RealRole, which the template does not name');
  });

  it('on --dry-run, warns and plans without the child values when the SSM-typed parent parameter cannot be read', async () => {
    const warn = getLogger().warn as unknown as {
      mockClear: () => void;
      mock: { calls: unknown[][] };
    };
    warn.mockClear();
    const send = vi.fn(async () => {
      throw Object.assign(new Error('x'), { name: 'AccessDeniedException' });
    });
    expect(await run(ssmTree(['RealRole']), { rootParameters: ssmRootParameters, ssmSend: send })).toEqual(
      DRY
    );
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('read failed (AccessDeniedException)');
    expect(warned).toContain("--dry-run plans without the nested stacks' Parameter values");
    // With no child value the principal cannot be confirmed, so it is marked.
    expect(marked()).toBe(true);
  });

  it('refuses before any changeset or nested lock when the SSM-typed parent parameter cannot be read', async () => {
    const lock = vi.fn(async () => {});
    const t = ssmTree(['RealRole']);
    const err = (await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: ssmRootParameters,
      deps: {
        ...deps(cfnClient()),
        lockManager: { acquireLockWithRetry: lock, releaseLock: vi.fn() } as unknown as LockManager,
        ssmClient: {
          send: vi.fn(async () => {
            throw Object.assign(new Error('User is not authorized'), { name: 'AccessDeniedException' });
          }),
        } as unknown as AwsClients['ssm'],
      },
      options: { ...OPTIONS, dryRun: false, yes: true },
    }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('read failed (AccessDeniedException)');
    expect(err.message).toContain('ssm:GetParameter');
    expect(lock).not.toHaveBeenCalled();
    expect(waitChangeSetCreate).not.toHaveBeenCalled();
  });

  it('marks a principal the row the child record names does not pass', async () => {
    // The record names row `Other`, which the parent does not have, so the
    // changeset submits no RoleParam and the check cannot resolve it.
    const t = childTree(tmp, childTemplate(), childRecord(['LiteralRole']), {
      rowParameters: { RoleParam: 'LiteralRole' },
      childParentLogicalId: 'Other',
    });
    expect(await run(t)).toEqual(DRY);
    expect(marked()).toBe(true);
  });

  it('refuses a child record naming another parent STACK on a real run, before any changeset', async () => {
    const t = childTree(tmp, childTemplate(), childRecord(['LiteralRole']), {
      rowParameters: { RoleParam: 'LiteralRole' },
      childParentStack: 'OtherRoot',
    });
    expect(((await run(t, { dryRun: false })) as Error).message).toContain(
      "references parent 'OtherRoot' which is not in the per-stack node list"
    );
    expect(waitChangeSetCreate).not.toHaveBeenCalled();
  });

  it('on --dry-run, warns about that record and still plans, the principal unconfirmed', async () => {
    const warn = getLogger().warn as unknown as {
      mock: { calls: unknown[][] };
      mockClear: () => void;
    };
    warn.mockClear();
    const t = childTree(tmp, childTemplate(), childRecord(['LiteralRole']), {
      rowParameters: { RoleParam: 'LiteralRole' },
      childParentStack: 'OtherRoot',
    });
    expect(await run(t)).toEqual(DRY);
    expect(marked()).toBe(true);
    expect(
      warn.mock.calls.some(
        (c) =>
          String(c[0]).includes("references parent 'OtherRoot'") &&
          String(c[0]).includes('a real run refuses here')
      )
    ).toBe(true);
  });

  it('marks an unresolvable principal and proceeds, with and without --yes', async () => {
    const t = childTree(tmp, childTemplate(), childRecord(['Anything']), {});
    expect(await run(t)).toEqual(DRY);
    expect(marked()).toBe(true);
    clearInfo();
    expect(await run(t, { yes: false })).toEqual(DRY);
    expect(marked()).toBe(true);
  });
});

describe('nested parameter values carry through a grandparent chain', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-grand-params-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("confirms a grandchild's principal that the root passes down two rows", async () => {
    writeFileSync(
      join(tmp, 'Grand.template.json'),
      JSON.stringify({
        Parameters: { G: { Type: 'String' } },
        Resources: {
          GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          GrandPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: { PolicyName: 'GrandPolicyName', Roles: [{ Ref: 'G' }] },
          },
        },
      }),
      'utf-8'
    );
    const t = childTree(
      tmp,
      {
        Parameters: { C: { Type: 'String' } },
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Grand.template.json', Parameters: { G: { Ref: 'C' } } },
            Metadata: { 'aws:asset:path': 'Grand.template.json' },
          },
        },
      },
      {
        ChildBucket: bucket('b2'),
        Grand: {
          physicalId: 'arn:g',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      } as unknown as StackState['resources'],
      { rowParameters: { C: 'PassedDown' } }
    );
    const grand = state(
      'Root~Child~Grand',
      {
        GrandBucket: bucket('b3'),
        GrandPolicy: {
          physicalId: 'GrandPolicyName',
          resourceType: 'AWS::IAM::Policy',
          properties: { Roles: ['PassedDown'] },
          attributes: {},
          dependencies: [],
        },
      } as unknown as StackState['resources'],
      { stack: 'Root~Child', logicalId: 'Grand' }
    );
    t.tree.nestedChildren.get('Child')!.nestedChildren.set('Grand', {
      stackName: 'Root~Child~Grand',
      region: 'us-east-1',
      state: grand,
      nestedChildren: new Map(),
    });
    const r = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: { ...OPTIONS, dryRun: true, yes: true },
    });
    expect(r).toEqual({ outcome: 'dry-run', importedStacks: [] });
  });
});

/**
 * The nested resume tail's orphan lines (go-to-k/cdkd#3924 review, M2): one
 * command per line, and a WITHHELD plan's note on the line directly above its
 * own command, so the "do not fill" rule and the reason survive a list.
 */
describe('the nested resume tail notes each withheld orphan command above it (go-to-k/cdkd#3436)', () => {
  const WITHHELD = 'us-east-1\u200b';
  const NOTE_BODY =
    "The next line's command names neither value, because its record's region does NOT " +
    'render exactly (another record may render identically). List the records with ' +
    "'cdkd state list --json' and act on the one whose stackName and region match, replacing " +
    'each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted.';
  /** The note line for the plan migrated to CloudFormation stack `cfn`. */
  const noteLine = (cfn: string) =>
    `  For the record targeting CloudFormation stack ${cfn}: ${NOTE_BODY}`;
  const HOLES = "  cdkd state orphan '<stack>' --stack-region '<region>'";
  /**
   * The INVARIANT, not one instance of it: EVERY both-hole line in the tail
   * has its own note directly above it, however many records the list holds.
   */
  const expectEveryHoleNoted = (message: string): number => {
    const lines = message.split('\n');
    const holes = lines.flatMap((l, i) => (l === HOLES ? [i] : []));
    for (const i of holes) {
      expect(lines[i - 1], `line ${i}`).toMatch(/^ {2}For the record targeting /);
    }
    return holes.length;
  };

  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-tail-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /**
   * Root over children A and B (in that order); each region is the caller's.
   * `names` renames the root and the children's logical ids, with explicit
   * CFn-name overrides — which BYPASS `cdkd2cfnStackName`, so a hostile or
   * `-`-leading cdkd name reaches the tail only this way.
   */
  async function runTree(
    regions: { A: string; B: string },
    failAt: number,
    names: { root?: string; A?: string; B?: string; rootCfn?: string } = {}
  ): Promise<Error> {
    const rootName = names.root ?? 'Root';
    const idA = names.A ?? 'A';
    const idB = names.B ?? 'B';
    const leaf = { Resources: { B: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } };
    const aPath = join(tmp, 'A.template.json');
    const bPath = join(tmp, 'B.template.json');
    writeFileSync(aPath, JSON.stringify(leaf), 'utf-8');
    writeFileSync(bPath, JSON.stringify(leaf), 'utf-8');
    // Changeset waits succeed until the `failAt`-th, which fails its stack's 1A.
    for (let n = 1; n < failAt; n++) waitChangeSetCreate.mockResolvedValueOnce(undefined);
    waitChangeSetCreate.mockRejectedValueOnce(new Error('boom'));
    const row = (id: string) => ({
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: `https://x/${id}.template.json` },
      Metadata: { 'aws:asset:path': `${id}.template.json` },
    });
    const stackRecord = {
      physicalId: 'arn:x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
      dependencies: [],
    };
    const ids = { A: idA, B: idB };
    const child = (key: 'A' | 'B') => ({
      stackName: `${rootName}~${ids[key]}`,
      region: regions[key],
      state: state(`${rootName}~${ids[key]}`, { B: bucket(`${key}1`) }, {
        stack: rootName,
        logicalId: ids[key],
      }),
      nestedChildren: new Map(),
    });
    return runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: rootName,
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { [idA]: aPath, [idB]: bPath },
      rootTemplateFormat: 'json',
      tree: {
        stackName: rootName,
        region: 'us-east-1',
        state: state(rootName, { [idA]: stackRecord, [idB]: stackRecord } as unknown as StackState['resources']),
        nestedChildren: new Map([
          [idA, child('A')],
          [idB, child('B')],
        ]),
      },
      rootTemplate: { Resources: { [idA]: row('A'), [idB]: row('B') } },
      cfnStackNameOverrides: {
        ...(names.root !== undefined && { root: names.rootCfn ?? 'RootCfn' }),
        childMap: new Map(
          Object.keys(names).length > 0
            ? [
                [`${rootName}~${idA}`, 'ChildACfn'],
                [`${rootName}~${idB}`, 'ChildBCfn'],
              ]
            : []
        ),
      },
      rootParameters: [],
      deps: deps(cfnClient({ describeChangeSetThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
  }

  it('phase 1: a withheld plan among several named ones gets its note directly above its command', async () => {
    // A and B import; the root's 1A (the third wait) fails, so the finished
    // list holds BOTH children and only A's region is withheld.
    const err = await runTree({ A: WITHHELD, B: 'us-east-1' }, 3);
    expect(expectEveryHoleNoted(err.message)).toBe(1);
    const lines = err.message.split('\n');
    // The note NAMES its record, so a list of both-hole lines stays readable.
    const noteAt = lines.indexOf(noteLine('Root-A-QURO3X4LQYAH'));
    expect(noteAt).toBeGreaterThan(-1);
    expect(lines[noteAt + 1]).toBe(HOLES);
    // Exactly ONE note: the named sibling gets its command and nothing else.
    expect(lines.filter((l) => l.includes(NOTE_BODY))).toHaveLength(1);
    expect(lines).toContain("  cdkd state orphan 'Root~B' --stack-region us-east-1");
    expect(lines).toContain('  cdkd state orphan Root --stack-region us-east-1');
  });

  it('phase 1: the FAILING stack\'s own line takes the note when its region is withheld', async () => {
    // A imports; B's 1A (the second wait) fails with B's region withheld.
    const err = await runTree({ A: 'us-east-1', B: WITHHELD }, 2);
    const lines = err.message.split('\n');
    const noteAt = lines.indexOf(noteLine('Root-B-C2RGJ1LQK77F'));
    expect(lines[noteAt - 1]).toMatch(/clean up its record the same way:$/);
    expect(lines[noteAt + 1]).toBe(HOLES);
  });

  it('a ROOT name beginning with - (reachable through the CFn-name override) gets the no-fill note above its line', async () => {
    const err = await runTree({ A: 'us-east-1', B: 'us-east-1' }, 3, { root: '--all' });
    const lines = err.message.split('\n');
    // The ROOT's own block, after its "clean up its record" line — not the
    // children's, which share the both-hole command.
    const block = lines.findIndex((l) => l.includes('clean up its record the same way'));
    expect(block).toBeGreaterThan(-1);
    const at = block + 2;
    expect(lines[at]).toBe(HOLES);
    expect(lines[at - 1]).toMatch(/^ {2}For the record targeting CloudFormation stack RootCfn: /);
    expect(lines[at - 1]).toContain(
      "this stack name begins with a '-' and could parse as an option in that position, so do " +
        'not fill a hole with it.'
    );
    expect(lines[at - 1]).not.toContain('replacing each quoted hole');
  });

  it('names a withheld record by its CFn name only when that name is plain, and pastes inert either way', async () => {
    // An operator's override is not validated here. A non-plain one is
    // DESCRIBED: JSON quotes would still let a `$(...)` one run in a pasted
    // clause, and a padded one could spell a line.
    const messages: string[] = [];
    for (const rootCfn of ['Root Cfn', 'x$(touch OWNED)', 'x`touch OWNED`']) {
      waitChangeSetCreate.mockReset();
      const message = (
        await runTree({ A: 'us-east-1', B: 'us-east-1' }, 3, { root: '--all', rootCfn })
      ).message;
      expect(message).toContain(
        '\n  For the record targeting a CloudFormation stack whose name is not a plain identifier: '
      );
      expect(message).not.toContain(`For the record targeting CloudFormation stack ${rootCfn}`);
      messages.push(message);
    }
    withPasteDir((dir) => {
      for (const message of messages) {
        const at = message.indexOf('Re-running cdkd export');
        expect(spansThatRun(message.slice(at), dir), message).toEqual([]);
      }
    });
  }, 120_000);

  it('pastes nothing runnable from the tail for payload NAMES, named or withheld', async () => {
    const messages: string[] = [];
    for (const { value } of PASTE_PAYLOADS) {
      // A child id carrying the payload, and the same payload behind a leading
      // `-` on the root: both withheld (the first as not a plain identifier,
      // go-to-k/cdkd#3997).
      for (const names of [{ A: `A${value}` }, { root: `-${value}` }]) {
        waitChangeSetCreate.mockReset();
        const message = (await runTree({ A: 'us-east-1', B: 'us-east-1' }, 3, names)).message;
        // The premise of each case, pinned, so the paste result is not
        // satisfied by a gate that stopped naming or stopped withholding.
        if ('A' in names) {
          expect(message).toMatch(
            /\n {2}For the record targeting CloudFormation stack ChildACfn: [^\n]*\n {2}cdkd state orphan '<stack>' --stack-region '<region>'\n/
          );
          expect(message).not.toContain(value);
        } else {
          expect(message).toMatch(
            /\n {2}For the record targeting CloudFormation stack RootCfn: [^\n]*do not fill a hole with it\.\n {2}cdkd state orphan '<stack>' --stack-region '<region>'\n/
          );
          // The root AND both children (`-…~A`, `-…~B`) are withheld.
          expect(expectEveryHoleNoted(message)).toBe(3);
        }
        messages.push(message);
      }
    }
    withPasteDir((dir) => {
      for (const message of messages) {
        const at = message.indexOf('Re-running cdkd export');
        expect(at, message).toBeGreaterThan(-1);
        const tail = message.slice(at);
        expect(tail).toContain('cdkd state orphan');
        expect(spansThatRun(tail, dir), message).toEqual([]);
      }
    });
  }, 120_000);

  // Phase 1B (go-to-k/cdkd#3967): A and B import and finish, the root's leaves-only 1A (the
  // third wait) succeeds, and its adoption of A and B (the fourth) fails.
  it('phase 1B: gives the gated, region-bearing tail, never a bare cdkd state orphan <stack>', async () => {
    const err = await runTree({ A: 'us-east-1', B: 'us-east-1' }, 4);
    expect(waitChangeSetCreate).toHaveBeenCalledTimes(4);
    const { message } = err;
    expect(message).toContain("Phase 1B (nested-child adoption) IMPORT changeset failed for parent 'Root'");
    // The by-hand adoption guidance and the destroy warning stay.
    expect(message).toContain('re-attempt the parent-side nested adoption by hand');
    expect(message).toContain('Do NOT run cdkd destroy on the tree');
    expect(message).not.toContain('<stack>');
    expect(message).toContain(
      'Re-running cdkd export is refused for the whole tree: CloudFormation stacks now exist ' +
        'for this stack and every one IMPORTed before it.'
    );
    // The children finished phase 2: clean them up now.
    expect(message).toMatch(
      /still have cdkd state[^\n]*:\n {2}cdkd state orphan 'Root~A' --stack-region us-east-1\n {2}cdkd state orphan 'Root~B' --stack-region us-east-1\n/
    );
    // The root's record waits for its adoption AND its phase 2, which never ran.
    expect(message).toContain(
      "Once this stack's nested-child adoption succeeds by hand, clean up its record " +
        'the same way:\n  cdkd state orphan Root --stack-region us-east-1\n'
    );
    expect(message).toContain('Stacks not yet imported (still cdkd-managed): (none).');
    expect(message).not.toContain('No stack was imported');
  });

  it('phase 1B: a withheld plan gets its note directly above its command', async () => {
    const err = await runTree({ A: WITHHELD, B: 'us-east-1' }, 4);
    expect(err.message).toContain('Phase 1B (nested-child adoption) IMPORT changeset failed');
    expect(expectEveryHoleNoted(err.message)).toBe(1);
    const lines = err.message.split('\n');
    expect(lines[lines.indexOf(noteLine('Root-A-QURO3X4LQYAH')) + 1]).toBe(HOLES);
  });

  it('the not-yet-imported list names no payload stack raw, and its clause runs nothing (go-to-k/cdkd#4205)', async () => {
    // The list printed each cdkd name through the raw `safeSegment`, so
    // selecting the clause after `Stacks not yet imported (still
    // cdkd-managed): ` ran a planted name with no flip at all. Failing at the
    // SECOND changeset leaves the root not yet imported, and a payload root
    // name (with a valid CloudFormation override) is the one listed.
    const lines: Array<[string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      waitChangeSetCreate.mockReset();
      const message = (await runTree({ A: 'us-east-1', B: 'us-east-1' }, 2, { root: `R${value}` })).message;
      const line = message.split('\n').find((l) => l.includes('Stacks not yet imported'));
      expect(line, label).toBeDefined();
      expect(line, label).toContain(
        'Stacks not yet imported (still cdkd-managed): (not shown: it is not a plain identifier).'
      );
      lines.push([label, line!]);
    }
    // `quotedOrNotShown` holds the one predicate too: `displayIdent` renders
    // `=Root` and `~root` plain, but neither is inert unquoted (zsh's `=cmd`,
    // tilde expansion), so each is described rather than quoted.
    for (const name of ['=Root', '~root']) {
      waitChangeSetCreate.mockReset();
      const message = (await runTree({ A: 'us-east-1', B: 'us-east-1' }, 2, { root: name })).message;
      expect(message, name).toContain(
        'Stacks not yet imported (still cdkd-managed): (not shown: it is not a plain identifier).'
      );
    }
    withPasteDir((dir) => {
      for (const [label, line] of lines) expect(spansThatRun(line, dir), label).toEqual([]);
    });
  }, 120_000);

  it('phase 1B: pastes nothing runnable from the tail for payload names and regions, named or withheld', async () => {
    const messages: string[] = [];
    for (const { value } of PASTE_PAYLOADS) {
      const cases: Array<[{ A: string; B: string }, { root?: string; A?: string }]> = [
        [{ A: 'us-east-1', B: 'us-east-1' }, { A: `A${value}` }],
        [{ A: 'us-east-1', B: 'us-east-1' }, { root: `-${value}` }],
        [{ A: `us-east-1${value}`, B: 'us-east-1' }, {}],
        [{ A: `-${value}`, B: 'us-east-1' }, {}],
      ];
      for (const [regions, names] of cases) {
        waitChangeSetCreate.mockReset();
        const message = (await runTree(regions, 4, names)).message;
        // The premise: this IS the Phase 1B failure, and its tail holds commands.
        expect(message).toContain('Phase 1B (nested-child adoption) IMPORT changeset failed');
        messages.push(message);
      }
    }
    withPasteDir((dir) => {
      const flipOutcomes: Array<{ touched: string[]; verbRan: boolean }> = [];
      for (const message of messages) {
        const at = message.indexOf('Re-running cdkd export');
        expect(at, message).toBeGreaterThan(-1);
        const tail = message.slice(at);
        expect(tail).toContain('cdkd state orphan');
        // Every span INSIDE the message stays strict.
        for (const span of segmentsOf(tail)) {
          if (span.startsWith(OPERATOR_FLIP)) {
            // The files are the RAW span's. The verb is judged with each line
            // that runs a command ON ITS OWN set aside (the remedy lines the
            // operator is meant to paste, as the harness's lines judgement
            // does), so `verbRan` answers whether the FLIP made a verb run
            // that pasting the lines one by one would not.
            const { touched } = spanRun(span, dir, {});
            const judged = span
              .split('\n')
              .map((line) => {
                const alone = spanRun(line, dir, {});
                return alone.verbRan || alone.touched.length > 0 ? ':' : line;
              })
              .join('\n');
            const { verbRan } = spanRun(judged, dir, {});
            if (touched.length > 0 || verbRan) flipOutcomes.push({ touched, verbRan });
            continue;
          }
          expect(filesTouchedBy(span, dir), span).toEqual([]);
        }
      }
      // CLASSIFIED residual, go-to-k/cdkd#4230: behind the OPERATOR_FLIP (text
      // above the message with an unpaired `'`), the note line's apostrophes
      // (`line's`, `record's`) leave the parity odd at `cdkd state orphan
      // '<stack>' --stack-region '<region>'`, so the quoted holes invert:
      // `<stack` reads the `stack` file and `>` truncates a file named by
      // cdkd's own next word. No planted value is involved, and no stubbed verb
      // runs beyond the command lines cdkd prints to be run. Pinned EXACTLY,
      // so #4230's hole spelling flips it red.
      expect(flipOutcomes.length).toBeGreaterThan(0);
      expect([...new Set(flipOutcomes.flatMap((o) => o.touched))].sort()).toEqual(KNOWN_4230);
      expect(flipOutcomes.some((o) => o.verbRan)).toBe(false);
    });
  }, 120_000);

  it('pastes nothing runnable from the tail, named or withheld', async () => {
    const messages: string[] = [];
    for (const { value } of PASTE_PAYLOADS) {
      for (const region of [`us-east-1${value}`, `-${value}`]) {
        waitChangeSetCreate.mockReset();
        const message = (await runTree({ A: region, B: 'us-east-1' }, 3)).message;
        if (region.startsWith('-')) {
          expect(message).toMatch(
            /\n {2}For the record targeting CloudFormation stack Root-A-QURO3X4LQYAH: [^\n]*cdkd refuses to print as an argument[^\n]*\n {2}cdkd state orphan '<stack>' --stack-region '<region>'\n/
          );
        } else {
          // Withheld as not a plain identifier (go-to-k/cdkd#3997), or as
          // altered for a payload the sanitizer changes.
          expect(message).toMatch(
            /\n {2}For the record targeting CloudFormation stack Root-A-QURO3X4LQYAH: [^\n]*its record's region (?:is not a plain identifier|does NOT render exactly)[^\n]*\n {2}cdkd state orphan '<stack>' --stack-region '<region>'\n/
          );
        }
        messages.push(message);
      }
    }
    withPasteDir((dir) => {
      for (const message of messages) {
        const at = message.indexOf('Re-running cdkd export');
        expect(at, message).toBeGreaterThan(-1);
        const tail = message.slice(at);
        expect(tail).toContain('cdkd state orphan');
        expect(spansThatRun(tail, dir), message).toEqual([]);
      }
    });
  }, 120_000);
});

describe('the single-root pre-delete and phase-2 tails note a withheld orphan command (go-to-k/cdkd#3436)', () => {
  // The tail is identical for both kinds, so each arm pins the failure it reached.
  it.each([
    ['pre-delete', 'pre-delete of HandlerPolicy', () => iamSend.mockRejectedValue(new Error('denied'))],
    [
      'phase 2',
      'Phase 2 (UPDATE) failed',
      () => {
        iamSend.mockResolvedValue({});
        waitStackUpdate.mockRejectedValue(new Error('update failed'));
      },
    ],
  ])('%s', async (_, reached, arrange) => {
    arrange();
    const { tree, rootTemplate } = policyTree();
    const withheldTree = { ...tree, region: 'us-east-1\u200b' };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: withheldTree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain(reached);
    expect(err.message).toContain(
      'clean up its record the same way:\n  For the record targeting CloudFormation stack Root: ' +
        "The next line's command names neither value, because " +
        "its record's region does NOT render exactly (another record may render identically). " +
        "List the records with 'cdkd state list --json' and act on the one whose " +
        'stackName and region match, replacing each quoted hole, quotes included, with the ' +
        "value decoded from its JSON string, then shell-quoted.\n  cdkd state orphan '<stack>' --stack-region '<region>'\n"
    );
  });
});

describe('every failure after a Phase 1A IMPORT gives the recovery, and names only the steps left (go-to-k/cdkd#3988)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cdkd-export-3988-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const LEAF_CHILD = { Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } };
  const POLICY_RECORD = {
    HandlerPolicy: {
      physicalId: 'HandlerPolicyName',
      resourceType: 'AWS::IAM::Policy',
      properties: { Roles: ['RoleA'] },
      attributes: {},
      dependencies: [],
    },
  } as unknown as StackState['resources'];
  const POLICY_ROW = {
    HandlerPolicy: {
      Type: 'AWS::IAM::Policy',
      Properties: { PolicyName: 'HandlerPolicyName', Roles: ['RoleA'] },
    },
  };
  const PRE_DELETES =
    "Before this stack's phase 2, delete its IMPORT-unsupported resources by hand, which " +
    "phase 2 re-CREATEs:\n  aws iam delete-role-policy --role-name '<RoleName>' --policy-name '<PolicyName>'\n";
  const FLIP_STEP =
    'closing no-op tag update (which moves it out of IMPORT_COMPLETE, for the adoption by its parent)';

  const run = (t: ReturnType<typeof childTree>, client = cfnClient()) =>
    runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { Child: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(client),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );

  /** Grand → Child → Root; `child` adds template rows and records to Child. */
  function grandTree(child: { rows?: Record<string, unknown>; records?: StackState['resources'] } = {}) {
    writeFileSync(
      join(tmp, 'Grand.template.json'),
      JSON.stringify({ Resources: { GrandBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } }),
      'utf-8'
    );
    const t = childTree(
      tmp,
      {
        Resources: {
          ChildBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} },
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://x/Grand.template.json' },
            Metadata: { 'aws:asset:path': 'Grand.template.json' },
          },
          ...(child.rows ?? {}),
        },
      },
      {
        ChildBucket: bucket('b2'),
        Grand: {
          physicalId: 'arn:g',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: {},
          dependencies: [],
        },
        ...(child.records ?? {}),
      } as unknown as StackState['resources']
    );
    t.tree.nestedChildren.get('Child')!.nestedChildren.set('Grand', {
      stackName: 'Root~Child~Grand',
      region: 'us-east-1',
      state: state('Root~Child~Grand', { GrandBucket: bucket('b3') }, {
        stack: 'Root~Child',
        logicalId: 'Grand',
      }),
      nestedChildren: new Map(),
    });
    return t;
  }

  it('A: a failed IMPORT of a stack whose phase 2 re-CREATEs resources lists their deletes before its line', async () => {
    // Child imports; the root's 1A (the second wait) fails.
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const t = childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') }, {
      resources: POLICY_RECORD,
      template: POLICY_ROW,
    });
    const { message } = await run(t);
    expect(message).toContain("Phase 1A IMPORT changeset failed for cdkd stack 'Root'");
    expect(message).toMatch(
      /Before this stack's phase 2, delete its IMPORT-unsupported resources by hand, which phase 2 re-CREATEs:\n {2}aws iam delete-role-policy --role-name '<RoleName>' --policy-name '<PolicyName>'\n(?: {2}[^\n]*\n)*Once this stack's IMPORT and phase 2 succeed by hand, clean up its record the same way \(its IMPORT must also adopt[^\n]*:\n {2}cdkd state orphan Root --stack-region us-east-1\n/
    );
  });

  it('A: a root with no phase-2 work is not told to run one, nor a tag update', async () => {
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const { message } = await run(childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') }));
    expect(message).toContain("Once this stack's IMPORT succeeds by hand");
    expect(message).not.toContain('phase 2 succeed');
    expect(message).not.toContain('closing no-op tag update');
    expect(message).not.toContain('Before this stack');
  });

  it('A: a root whose only phase-2 work is its Outputs is told to run phase 2 (go-to-k/cdkd#7436)', async () => {
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const t = childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') });
    (t.rootTemplate as Record<string, unknown>)['Outputs'] = {
      Name: { Value: { Ref: 'ParentBucket' } },
    };
    const { message } = await run(t);
    expect(message).toContain("Phase 1A IMPORT changeset failed for cdkd stack 'Root'");
    expect(message).toContain("Once this stack's IMPORT and phase 2 succeed by hand");
    expect(message).not.toContain('Before this stack');
  });

  it('B: a failed read of the stack right after its IMPORT; a non-root leaf still owes the closing tag update', async () => {
    // Child's DescribeStacks after its 1A (its second DescribeStacks) fails.
    const { message } = await run(
      childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') }),
      cfnClient({ describeStacksThrowsOn: { name: 'Root-Child-ZIGS2TSDI3K3', call: 2 } })
    );
    expect(message).toContain(
      "Reading its CloudFormation stack failed for cdkd stack 'Root~Child' (CFn name " +
        "'Root-Child-ZIGS2TSDI3K3'), after its Phase 1A IMPORT succeeded. Cause: DescribeStacks throttled\n"
    );
    expect(message).toContain(
      'Re-running cdkd export is refused for the whole tree: CloudFormation stacks now exist for ' +
        'this stack and every one IMPORTed before it.'
    );
    expect(message).toContain(
      `Once this stack's ${FLIP_STEP} succeeds by hand, clean up its record the same way:\n` +
        "  cdkd state orphan 'Root~Child' --stack-region us-east-1\n"
    );
    expect(message).toContain("Stacks not yet imported (still cdkd-managed): 'Root'.");
  });

  it('B: a non-root leaf whose only phase-2 work is its Outputs owes the tag update only for a no-change phase 2 (go-to-k/cdkd#7436)', async () => {
    const { message } = await run(
      childTree(
        tmp,
        { ...LEAF_CHILD, Outputs: { Name: { Value: { Ref: 'ChildBucket' } } } },
        { ChildBucket: bucket('b2') }
      ),
      cfnClient({ describeStacksThrowsOn: { name: 'Root-Child-ZIGS2TSDI3K3', call: 2 } })
    );
    expect(message).toContain(
      "Once this stack's phase 2 and closing no-op tag update if CloudFormation answers that " +
        'phase 2 with no changes (which moves it out of IMPORT_COMPLETE, for the adoption by its ' +
        'parent) succeed by hand, clean up its record the same way:\n'
    );
  });

  it('C: a failed phase 2 with nothing to create asks only for that phase 2 (go-to-k/cdkd#7436)', async () => {
    // The child's IMPORT change set is created; its phase-2 UPDATE's is not.
    waitChangeSetCreate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const { message } = await run(
      childTree(
        tmp,
        { ...LEAF_CHILD, Outputs: { Name: { Value: { Ref: 'ChildBucket' } } } },
        { ChildBucket: bucket('b2') }
      )
    );
    expect(message).toContain("Phase 2 (UPDATE) failed for cdkd stack 'Root~Child'");
    expect(message).toContain("Once this stack's phase 2 succeeds by hand");
  });

  it('B: a failed read of a MIDDLE stack right after its IMPORT still asks for its adoption', async () => {
    const { message } = await run(
      grandTree(),
      cfnClient({ describeStacksThrowsOn: { name: 'Root-Child-ZIGS2TSDI3K3', call: 2 } })
    );
    expect(message).toContain("Reading its CloudFormation stack failed for cdkd stack 'Root~Child'");
    expect(message).toContain(`Once this stack's nested-child adoption and ${FLIP_STEP} succeed by hand`);
  });

  it('B: a failed tag update of a finished leaf child says so, and owes it again', async () => {
    waitStackUpdate.mockRejectedValueOnce(new Error('UpdateStack throttled'));
    const { message } = await run(childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') }));
    expect(message).toContain(
      'The no-op tag update moving its CloudFormation stack out of IMPORT_COMPLETE failed for ' +
        "cdkd stack 'Root~Child' (CFn name 'Root-Child-ZIGS2TSDI3K3'), after its Phase 1A IMPORT succeeded. " +
        'Cause: UpdateStack throttled\n'
    );
    expect(message).toContain(`Once this stack's ${FLIP_STEP} succeeds by hand`);
  });

  it("B: a middle stack's failed tag update BEFORE its adoption puts the tag update after the adoption", async () => {
    // Grand's tag update (update wait 1) succeeds; Child's (wait 2) fails.
    waitStackUpdate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('UpdateStack throttled'));
    const { message } = await run(grandTree());
    expect(message).toContain("failed for cdkd stack 'Root~Child'");
    expect(message).toContain(
      `Once this stack's nested-child adoption and ${FLIP_STEP} succeed by hand, clean up its ` +
        "record the same way:\n  cdkd state orphan 'Root~Child' --stack-region us-east-1\n"
    );
    expect(message).toMatch(
      /still have cdkd state[^\n]*:\n {2}cdkd state orphan 'Root~Child~Grand' --stack-region us-east-1\n/
    );
  });

  it("B: a middle stack's failed tag update AFTER its adoption does not ask for the adoption again", async () => {
    waitStackUpdate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('UpdateStack throttled'));
    const { message } = await run(grandTree());
    expect(waitStackUpdate).toHaveBeenCalledTimes(3);
    expect(message).toContain(
      'The no-op tag update moving its CloudFormation stack back out of IMPORT_COMPLETE after ' +
        "its nested-child adoption failed for cdkd stack 'Root~Child'"
    );
    expect(message).not.toContain('nested-child adoption and');
    expect(message).toContain(`Once this stack's ${FLIP_STEP} succeeds by hand`);
  });

  it('B: a failed tag update AFTER the adoption of a stack with phase-2 work leaves the deletes and phase 2', async () => {
    waitStackUpdate
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('UpdateStack throttled'));
    const { message } = await run(grandTree({ rows: POLICY_ROW, records: POLICY_RECORD }));
    expect(message).toContain('after its nested-child adoption failed for cdkd stack');
    // Phase 2's UPDATE moves it out of IMPORT_COMPLETE itself: no separate tag update.
    expect(message).toContain(
      PRE_DELETES +
        "  # run each iam line once per listed principal still attached: a partial pre-delete may already have removed some\n" +
        "Once this stack's phase 2 succeeds by hand, clean up its record the same way:\n" +
        "  cdkd state orphan 'Root~Child' --stack-region us-east-1\n"
    );
    expect(message).not.toContain('closing no-op tag update');
    expect(iamSend).not.toHaveBeenCalled();
  });

  it.each([
    ['reading its template', { getTemplateThrows: true }, (): void => undefined, 'GetTemplate throttled'],
    [
      'uploading its template',
      {},
      (): void => {
        vi.mocked(uploadCfnTemplate).mockRejectedValueOnce(new Error('PutObject denied'));
      },
      'PutObject denied',
    ],
    [
      'reading its tags',
      // Child: pre-flight, post-1A, then the root's read of its tags.
      { describeStacksThrowsOn: { name: 'Root-Child-ZIGS2TSDI3K3', call: 3 } },
      (): void => undefined,
      'DescribeStacks throttled',
    ],
  ] as const)(
    "B: a failure %s while preparing the root's adoption gives the deletes, the adoption and phase 2",
    async (_, clientOpts, arrange, cause) => {
      arrange();
      const t = childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') }, {
        resources: POLICY_RECORD,
        template: POLICY_ROW,
      });
      const { message } = await run(t, cfnClient(clientOpts));
      expect(message).toContain(
        "Preparing the adoption of nested child Child failed for cdkd stack 'Root' (CFn name " +
          `'Root'), after its Phase 1A IMPORT succeeded. Cause: ${cause}\n`
      );
      expect(message).toMatch(
        /still have cdkd state[^\n]*:\n {2}cdkd state orphan 'Root~Child' --stack-region us-east-1\n/
      );
      expect(message).toContain(PRE_DELETES);
      expect(message).toContain(
        "Once this stack's nested-child adoption and phase 2 succeed by hand, clean up its record " +
          'the same way:\n  cdkd state orphan Root --stack-region us-east-1\n'
      );
    }
  );

  it("B: a forged child logical id in the adoption-preparation head is described (go-to-k/cdkd#4245 review)", async () => {
    // The production call site of `adoptionPreparingLabel`, driven end to end:
    // the child row's logical id carries a quote, and its CloudFormation name
    // comes from `--cfn-child-stack-name`, the one way such an id reaches here.
    const forged = "Child'x";
    const t = childTree(tmp, LEAF_CHILD, { ChildBucket: bucket('b2') });
    const childNode = t.tree.nestedChildren.get('Child')!;
    const childName = `Root~${forged}`;
    childNode.stackName = childName;
    (childNode.state as unknown as Record<string, unknown>)['stackName'] = childName;
    (childNode.state as unknown as Record<string, unknown>)['parentLogicalId'] = forged;
    t.tree.nestedChildren.delete('Child');
    t.tree.nestedChildren.set(forged, childNode);
    const rootResources = t.tree.state.resources as Record<string, unknown>;
    rootResources[forged] = rootResources['Child'];
    delete rootResources['Child'];
    const rootRows = (t.rootTemplate as { Resources: Record<string, unknown> }).Resources;
    rootRows[forged] = rootRows['Child'];
    delete rootRows['Child'];
    const message = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: { [forged]: t.childPath },
      rootTemplateFormat: 'json',
      tree: t.tree,
      rootTemplate: t.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map([[childName, 'Root-Child-ZIGS2TSDI3K3']]) },
      rootParameters: [],
      deps: deps(cfnClient({ getTemplateThrows: true })),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => (e as Error).message
    );
    expect(message).toContain(
      'Preparing the adoption of nested child (not shown: it is not a plain identifier) failed ' +
        "for cdkd stack 'Root'"
    );
    expect(message).not.toContain(forged);
  });

  it('the pre-delete failure prints its deletes once, in its head', async () => {
    iamSend.mockRejectedValue(new Error('denied'));
    const { tree, rootTemplate } = policyTree();
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree,
      rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: deps(cfnClient()),
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toContain('pre-delete of HandlerPolicy');
    expect(err.message.split('aws iam delete-role-policy')).toHaveLength(2);
    expect(err.message).not.toContain("Before this stack's phase 2");
  });
});

describe('the nested path puts back the pre-deleted policies and publishes assets first (go-to-k/cdkd#7435)', () => {
  const run = (d: Parameters<typeof runPerStackImportLoop>[0]['deps'], tree = policyTree()) =>
    runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: tree.tree,
      rootTemplate: tree.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: d,
      options: OPTIONS,
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
  const puts = () =>
    iamSend.mock.calls
      .map((c) => (c[0] as { input: Record<string, unknown> }).input)
      .filter((i) => i['PolicyDocument'] !== undefined);

  it('puts the policy back after a failed phase 2, and says to delete it again', async () => {
    iamSend.mockResolvedValue({});
    waitStackUpdate.mockRejectedValue(new Error('Custom::CDKBucketDeployment failed'));
    const client = cfnClient();
    const err = await run(deps(client));
    expect(puts()).toEqual([
      { PolicyName: 'HandlerPolicyName', PolicyDocument: '{"Statement":[]}', RoleName: 'RoleA' },
    ]);
    expect(err.message).toContain('cdkd put back the 1 inline policy attachment(s)');
    // The put-back read the stack's status after phase 2 failed, then wrote.
    const send = client.send as unknown as {
      mock: { calls: Array<[{ _name: string }]>; invocationCallOrder: number[] };
    };
    const describeOrders = send.mock.calls
      .map((c, i) => [c[0]._name, send.mock.invocationCallOrder[i]!] as const)
      .filter(([n]) => n === 'DescribeStacks')
      .map(([, o]) => o);
    const putOrders = iamSend.mock.invocationCallOrder.filter(
      (_, i) => (iamSend.mock.calls[i]![0] as { input: Record<string, unknown> }).input['PolicyDocument'] !== undefined
    );
    const updateFailedAt = waitStackUpdate.mock.invocationCallOrder[0]!;
    const settleReads = describeOrders.filter((o) => o > updateFailedAt);
    expect(settleReads.length).toBeGreaterThan(0);
    expect(Math.min(...putOrders)).toBeGreaterThan(Math.max(...settleReads));
    expect(err.message).toContain(
      "Delete them again right before that UPDATE:\n  aws iam delete-role-policy --role-name '<RoleName>'"
    );
  });

  it('a phase 2 that settles UPDATE_COMPLETE puts nothing back and says to skip the UPDATE', async () => {
    iamSend.mockResolvedValue({});
    waitStackUpdate.mockRejectedValue(new Error('Waiter timed out'));
    const err = await run(deps(cfnClient({ stackStatus: 'UPDATE_COMPLETE' })));
    const puts = iamSend.mock.calls.filter(
      (c) => (c[0] as { input: Record<string, unknown> }).input['PolicyDocument'] !== undefined
    );
    expect(puts).toEqual([]);
    expect(err.message).toContain('Its phase 2 completed after all: skip that UPDATE');
  });

  it('puts back what an earlier entry removed when a later pre-delete fails', async () => {
    const tree = policyTree();
    tree.tree.state.resources['SecondPolicy'] = {
      physicalId: 'SecondPolicyName',
      resourceType: 'AWS::IAM::Policy',
      properties: { Roles: ['RoleB'] },
      attributes: {},
      dependencies: [],
    };
    (tree.rootTemplate['Resources'] as Record<string, unknown>)['SecondPolicy'] = {
      Type: 'AWS::IAM::Policy',
      Properties: { PolicyName: 'SecondPolicyName', Roles: ['RoleB'] },
    };
    iamSend.mockImplementation(async (cmd) => {
      const input = (cmd as { input: Record<string, unknown> }).input;
      if (input['RoleName'] === 'RoleB' && input['PolicyDocument'] === undefined) {
        throw new Error('AccessDenied');
      }
      return {};
    });
    const err = await run(deps(cfnClient()), tree);
    expect(err.message).toContain('pre-delete of SecondPolicy');
    // RoleA's policy was removed before RoleB's delete failed; both go back
    // (RoleB's delete may have landed before it reported the failure).
    expect(puts().map((p) => p['RoleName'])).toEqual(['RoleA', 'RoleB']);
  });

  it('publishes the assets after the confirmation and before the first IMPORT, and a failure changes nothing', async () => {
    const client = cfnClient();
    const publishAssets = vi.fn(async () => {
      throw new Error('Refusing to export: asset publish failed');
    });
    // A custom resource phase 2 creates is what reads an asset.
    const tree = policyTree();
    tree.tree.state.resources['Seed'] = {
      physicalId: 'seed-1',
      resourceType: 'Custom::Seed',
      properties: {},
      attributes: {},
      dependencies: [],
    };
    (tree.rootTemplate['Resources'] as Record<string, unknown>)['Seed'] = {
      Type: 'Custom::Seed',
      Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:1:function:f' },
    };
    const err = await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: tree.tree,
      rootTemplate: tree.rootTemplate,
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: { ...deps(client), publishAssets },
      options: { ...OPTIONS, includeNonImportable: true },
    }).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error
    );
    expect(err.message).toBe('Refusing to export: asset publish failed');
    const sentNames = (client.send as unknown as { mock: { calls: Array<[{ _name: string }]> } })
      .mock.calls.map((c) => c[0]._name);
    expect(sentNames).not.toContain('CreateChangeSet');
    expect(iamSend).not.toHaveBeenCalled();
  });

  it('does not publish assets when phase 2 only re-creates an IAM policy', async () => {
    iamSend.mockResolvedValue({});
    const publishAssets = vi.fn(async () => 0);
    await run({ ...deps(cfnClient()), publishAssets }).catch(() => undefined);
    expect(publishAssets).not.toHaveBeenCalled();
  });

  it('does not publish assets for a tree with no phase-2 work', async () => {
    const root = state('Root', { MyBucket: bucket('b1') });
    const publishAssets = vi.fn(async () => 0);
    await runPerStackImportLoop({
      lockRecovery: {},
      rootStackName: 'Root',
      rootRegion: 'us-east-1',
      rootStackInfoNestedTemplates: {},
      rootTemplateFormat: 'json',
      tree: { stackName: 'Root', region: 'us-east-1', state: root, nestedChildren: new Map() },
      rootTemplate: { Resources: { MyBucket: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: {} } } },
      cfnStackNameOverrides: { childMap: new Map() },
      rootParameters: [],
      deps: { ...deps(cfnClient()), publishAssets },
      options: OPTIONS,
    }).catch(() => undefined);
    expect(publishAssets).not.toHaveBeenCalled();
  });
});
