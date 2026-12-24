import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';

const mockConfirm = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/confirm-prompt.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/confirm-prompt.js')>()),
  confirmOrRefuse: mockConfirm,
}));
vi.mock('../../../src/cli/config-loader.js', () => ({ loadCdkJson: vi.fn(() => null) }));

import {
  createApprovalPrompter,
  renderApprovalRequest,
  resolveRequireApproval,
} from '../../../src/cli/commands/require-approval.js';

const request = (stackName: string): DeploymentApprovalRequest => ({
  stackName,
  level: 'destructive',
  counts: { create: 1, update: 2, delete: 1 },
  destructiveChanges: [
    { stackName, logicalId: 'Table', resourceType: 'AWS::DynamoDB::Table', impact: 'WILL_ORPHAN' },
  ],
});

describe('resolveRequireApproval', () => {
  it('takes the flag over cdk.json', () => {
    expect(resolveRequireApproval('any-change', { requireApproval: 'destructive' })).toBe(
      'any-change'
    );
  });

  it('reads cdk.json, and defaults to never', () => {
    expect(resolveRequireApproval(undefined, { requireApproval: 'destructive' })).toBe(
      'destructive'
    );
    expect(resolveRequireApproval(undefined, {})).toBe('never');
    expect(resolveRequireApproval(undefined, null)).toBe('never');
  });

  it("honours cdk.json's broadening, the AWS CDK CLI's default (go-to-k/cdkd#4601)", () => {
    expect(resolveRequireApproval(undefined, { requireApproval: 'broadening' })).toBe(
      'broadening'
    );
    expect(resolveRequireApproval('broadening', { requireApproval: 'never' })).toBe('broadening');
  });

  it('refuses any other cdk.json value', () => {
    expect(() => resolveRequireApproval(undefined, { requireApproval: 'always' })).toThrow(
      'cdk.json "requireApproval" must be one of never, any-change, broadening, destructive, got: always'
    );
  });
});

describe('createApprovalPrompter', () => {
  let stdout: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockConfirm.mockReset();
    stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => stdout.mockRestore());

  it('approves under --yes without asking or printing', async () => {
    await expect(createApprovalPrompter({ yes: true })(request('S'))).resolves.toBe(true);
    // go-to-k/cdkd#4705 review H-3: and says it asks no one.
    expect(createApprovalPrompter({ yes: true }).autoApproves).toBe(true);
    expect(createApprovalPrompter({ yes: false }).autoApproves).toBeUndefined();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it('lists the changes, then asks, refusing a non-interactive stdin with the remedy', async () => {
    mockConfirm.mockResolvedValue(false);
    await expect(createApprovalPrompter({ yes: false })(request('S'))).resolves.toBe(false);
    expect(String(stdout.mock.calls[0]![0])).toContain('  S: AWS::DynamoDB::Table Table will be orphaned');
    const [, opts] = mockConfirm.mock.calls[0]!;
    expect(opts.refusal).toContain('requires approval (--require-approval=destructive)');
    expect(opts.refusal).toContain('Re-run with --yes');
    expect(opts.refusal).toContain(
      'add them to "allowChange" in cdk.json, such as "destructive=<construct path>", or pass --allow-change.'
    );
  });

  const nested = {
    stackName: 'S',
    logicalId: 'Child',
    resourceType: 'AWS::CloudFormation::Stack',
    impact: 'WILL_DESTROY',
  } as const;
  const oldCopy = { ...nested, resourceType: 'AWS::SQS::Queue', oldCopy: true } as const;
  const table = request('S').destructiveChanges[0]!;
  const none = { create: 0, update: 0, delete: 0 };
  it.each([
    ['only an old copy', { destructiveChanges: [oldCopy] }, false],
    ['only a nested stack', { destructiveChanges: [nested] }, false],
    ['a resource beside both', { destructiveChanges: [oldCopy, nested, table] }, true],
    [
      'Outputs only',
      { level: 'any-change', counts: none, destructiveChanges: [], outputsOnly: true },
      false,
    ],
    [
      'only an old copy under any-change',
      { level: 'any-change', counts: none, destructiveChanges: [oldCopy] },
      false,
    ],
    ['Outputs that may change', { level: 'any-change', outputsMayChange: true }, false],
    ['any change', { level: 'any-change', destructiveChanges: [] }, true],
    ['broader permissions', { level: 'broadening', destructiveChanges: [] }, true],
  ] as [string, Partial<DeploymentApprovalRequest>, boolean][])(
    'names allowChange only where a rule can help: %s',
    async (_name, part, helps) => {
      mockConfirm.mockResolvedValue(false);
      const asked = { ...request('S'), ...part };
      await createApprovalPrompter({ yes: false })(asked);
      const { refusal } = mockConfirm.mock.calls[0]![1];
      expect(refusal.includes('allowChange')).toBe(helps);
      if (helps) expect(refusal).toContain(`"${asked.level}=<construct path>"`);
      expect(refusal).toContain('Re-run with --yes');
    }
  );

  it('serializes prompts from concurrent stacks, even after one throws', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    mockConfirm
      .mockImplementationOnce(async () => {
        order.push('A asked');
        await new Promise<void>((r) => (releaseFirst = r));
        order.push('A answered');
        throw new Error('non-interactive');
      })
      .mockImplementationOnce(async () => {
        order.push('B asked');
        return true;
      });
    const prompt = createApprovalPrompter({ yes: false });
    const a = prompt(request('A'));
    const b = prompt(request('B'));
    await vi.waitFor(() => expect(order).toEqual(['A asked']));
    releaseFirst();
    await expect(a).rejects.toThrow('non-interactive');
    await expect(b).resolves.toBe(true);
    expect(order).toEqual(['A asked', 'A answered', 'B asked']);
  });
});

describe('renderApprovalRequest', () => {
  it('lists the changes already allowed before explaining an Outputs question', () => {
    const text = renderApprovalRequest({
      ...request('S'),
      level: 'any-change',
      counts: { create: 0, update: 0, delete: 0 },
      destructiveChanges: [],
      allowedChanges: 'Allowed changes\n  S/Q#Tags',
      outputsMayChange: true,
    });
    expect(text).toContain('Allowed changes\n  S/Q#Tags\n\nStack S: its Outputs may change.');
    expect(text).not.toContain('0 to update');
  });

  it('names the stack, the counts and the level', () => {
    const text = renderApprovalRequest(request('S'));
    expect(text).toContain('Destructive changes:\n  S: AWS::DynamoDB::Table Table will be orphaned');
    expect(text).toContain('Stack S: 1 to create, 2 to update, 1 to delete.');
    expect(text).toContain(`"--require-approval" is set to 'destructive'.`);
  });

  it('has no destructive section under any-change when there is none', () => {
    const text = renderApprovalRequest({ ...request('S'), level: 'any-change', destructiveChanges: [] });
    expect(text).not.toContain('Destructive changes:');
    expect(text).toContain(`"--require-approval" is set to 'any-change'.`);
  });

  it('under broadening, prints the security table and says the stack has security-sensitive updates', () => {
    const text = renderApprovalRequest({
      ...request('S'),
      level: 'broadening',
      securityChanges: 'IAM Statement Changes\n[+] Allow s3:PutObject\n\n',
    });
    expect(text).toContain('IAM Statement Changes\n[+] Allow s3:PutObject\n\nStack S: 1 to create');
    // The destructive list belongs to the destructive level.
    expect(text).not.toContain('Destructive changes:');
    expect(text).toContain(
      `Stack includes security-sensitive updates and "--require-approval" is set to 'broadening'.`
    );
  });

  it('says an Outputs-only change has no resource changes', () => {
    const text = renderApprovalRequest({
      ...request('S'),
      level: 'any-change',
      destructiveChanges: [],
      counts: { create: 0, update: 0, delete: 0 },
      outputsOnly: true,
    });
    expect(text).toContain('Stack S: no resource changes; its Outputs change.');
    expect(text).not.toContain('to create');
  });

  // go-to-k/cdkd#7235: one question for the old copies and the Outputs change.
  it('lists old copies above an Outputs change in one question', () => {
    const text = renderApprovalRequest({
      ...request('S'),
      level: 'any-change',
      destructiveChanges: [
        {
          stackName: 'S',
          logicalId: 'Role',
          resourceType: 'AWS::IAM::Role',
          impact: 'WILL_DESTROY',
          oldCopy: true,
        },
      ],
      counts: { create: 0, update: 0, delete: 0 },
      outputsOnly: true,
    });
    expect(text).toContain('Destructive changes:');
    expect(text).toContain('Role');
    expect(text).toContain(
      'Stack S: no resource changes besides the old resources above; its Outputs change.'
    );
  });
});
