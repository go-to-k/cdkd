/**
 * go-to-k/cdkd#7366: `AWS::Glue::Workflow`'s `Name` is optional in
 * CloudFormation, which generates one, while `CreateWorkflow` requires it. The
 * SDK provider used to refuse a template without it; it now generates the name
 * through the type's rule, as the sibling Glue Job / Crawler / Trigger do.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateWorkflowCommand } from '@aws-sdk/client-glue';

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

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({ send: vi.fn(async () => ({ Account: '123456789012' })) })),
  GetCallerIdentityCommand: vi.fn(),
}));

import { GlueWorkflowProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';

const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const v13 = <T>(fn: () => T): T =>
  withStackScope(
    { stackName: 'MyStack', stackInstanceId: ID, nameGenerations: new Map([['Flow', 0]]) },
    fn
  );

const sentNames = (): unknown[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof CreateWorkflowCommand)
    .map((c) => (c[0] as CreateWorkflowCommand).input.Name);

describe('GlueWorkflowProvider.create without Name (#7366)', () => {
  beforeEach(() => {
    mockSend.mockResolvedValue({});
  });

  it('sends a generated name and records it as the physical id', async () => {
    const result = await v13(() =>
      new GlueWorkflowProvider().create('Flow', 'AWS::Glue::Workflow', {})
    );
    const [name] = sentNames();
    expect(typeof name).toBe('string');
    expect(name).toMatch(/^MyStack-Flow-[0-9a-f]{12}$/);
    expect(result.physicalId).toBe(name);
  });

  it('an empty Name, refused before as an absent one was, is generated too', async () => {
    await v13(() => new GlueWorkflowProvider().create('Flow', 'AWS::Glue::Workflow', { Name: '' }));
    expect(sentNames()[0]).toMatch(/^MyStack-Flow-[0-9a-f]{12}$/);
  });

  it('a declared Name is sent as declared', async () => {
    const result = await v13(() =>
      new GlueWorkflowProvider().create('Flow', 'AWS::Glue::Workflow', { Name: 'my-wf' })
    );
    expect(sentNames()).toEqual(['my-wf']);
    expect(result.physicalId).toBe('my-wf');
  });
});
