/**
 * An `AWS::AppSync::ApiKey`'s `ApiKeyId` IS the `x-api-key` credential
 * (go-to-k/cdkd#5868). `cdkd export` sends it to CloudFormation as an import
 * identifier, and since a stack holding a GraphQL API and its key exports end
 * to end (go-to-k/cdkd#8816) it reaches every channel that renders one: the
 * import plan printed above the confirmation, and CloudFormation failure text
 * that quotes a submitted identifier back. Each channel masks it to its last
 * four characters; the API's public `ApiId` and every other identifier render
 * unchanged. CloudFormation itself still receives the real value.
 */
import { inspect } from 'node:util';
import { afterEach, describe, it, expect, vi } from 'vite-plus/test';

import { submitImportChangeSet } from '../../../src/cli/commands/export.js';
import { printPlan } from '../../../src/cli/commands/export/template-overlay.js';
import type { ImportPlanEntry } from '../../../src/cli/commands/export/plan-types.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import { getLogger } from '../../../src/utils/logger.js';

const API_ID = 'abcdefghijklmnopqrstuvwxyz';
const KEY = 'da2-0123456789abcdefghijklmn';
const MASKED = '****klmn';

const KEY_IMPORT = {
  ResourceType: 'AWS::AppSync::ApiKey',
  LogicalResourceId: 'Key',
  ResourceIdentifier: { ApiId: API_ID, ApiKeyId: KEY },
};

function cfn(
  answers: Record<string, (input: Record<string, unknown>) => unknown>,
  sent: Record<string, unknown>[] = []
): AwsClients['cloudFormation'] {
  return {
    async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
      sent.push(cmd.input);
      const answer = answers[cmd.constructor.name];
      if (!answer) throw new Error(`unexpected ${cmd.constructor.name}`);
      return answer(cmd.input);
    },
  } as unknown as AwsClients['cloudFormation'];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('printPlan masks a credential identifier (go-to-k/cdkd#8816)', () => {
  function printed(plan: ImportPlanEntry[]): string {
    const lines: string[] = [];
    vi.spyOn(getLogger(), 'info').mockImplementation((msg: unknown) => {
      lines.push(String(msg));
    });
    printPlan(plan, 'MyStack');
    return lines.join('\n');
  }

  it('shows the ApiKey row with the key masked and the ApiId plain', () => {
    const out = printed([
      {
        logicalId: 'Key',
        resourceType: 'AWS::AppSync::ApiKey',
        physicalId: `${API_ID}|${KEY}`,
        resourceIdentifier: { ApiId: API_ID, ApiKeyId: KEY },
        propertiesOverlay: { ApiId: API_ID },
      } as ImportPlanEntry,
    ]);
    expect(out).not.toContain(KEY);
    expect(out).toContain(`Key (AWS::AppSync::ApiKey) ← ApiId=${API_ID}, ApiKeyId="${MASKED}"`);
  });

  it('leaves every other identifier unchanged, the GraphQL API ARN included', () => {
    const arn = `arn:aws:appsync:us-east-1:111111111111:apis/${API_ID}`;
    const out = printed([
      {
        logicalId: 'Api',
        resourceType: 'AWS::AppSync::GraphQLApi',
        physicalId: API_ID,
        resourceIdentifier: { Arn: arn },
        propertiesOverlay: {},
      } as ImportPlanEntry,
      {
        logicalId: 'Bucket',
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'my-bucket',
        resourceIdentifier: { BucketName: 'my-bucket' },
        propertiesOverlay: {},
      } as ImportPlanEntry,
    ]);
    expect(out).toContain(`Api (AWS::AppSync::GraphQLApi) ← Arn=${arn}`);
    expect(out).toContain('Bucket (AWS::S3::Bucket) ← BucketName=my-bucket');
  });
});

describe('IMPORT failure text masks a credential identifier CloudFormation quotes back (go-to-k/cdkd#8816)', () => {
  const QUOTING = `Resource with identifier ${KEY} could not be found`;

  it('sends the real key to CloudFormation', async () => {
    const sent: Record<string, unknown>[] = [];
    const client = cfn(
      {
        CreateChangeSetCommand: () => ({}),
        DescribeChangeSetCommand: () => ({ Status: 'FAILED', StatusReason: QUOTING }),
        DeleteChangeSetCommand: () => ({}),
        DescribeStacksCommand: () => ({ Stacks: [] }),
      },
      sent
    );
    await submitImportChangeSet(client, 'S', { Resources: {} }, [KEY_IMPORT], []).catch(() => {});
    // Against the independent constants: masking the submitted object in place
    // would change KEY_IMPORT too, and a comparison with it would still pass.
    expect(sent[0]?.['ResourcesToImport']).toEqual([
      {
        ResourceType: 'AWS::AppSync::ApiKey',
        LogicalResourceId: 'Key',
        ResourceIdentifier: { ApiId: API_ID, ApiKeyId: 'da2-0123456789abcdefghijklmn' },
      },
    ]);
    expect(KEY_IMPORT.ResourceIdentifier.ApiKeyId).toBe(KEY);
  });

  it('the changeset-creation StatusReason', async () => {
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'FAILED', StatusReason: QUOTING }),
      DeleteChangeSetCommand: () => ({}),
      DescribeStacksCommand: () => ({ Stacks: [] }),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error?.message).toBe(
      `IMPORT changeset FAILED: Resource with identifier ${MASKED} could not be found`
    );
  });

  it('the CreateChangeSet rejection', async () => {
    const client = cfn({
      CreateChangeSetCommand: () => {
        throw new Error(QUOTING);
      },
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error?.message).toContain(MASKED);
    expect(error?.message).not.toContain(KEY);
  });

  it("the waiter's own error, when the reason cannot be fetched", async () => {
    let describes = 0;
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => {
        describes += 1;
        // The waiter's poll sees the quoting reason; the follow-up read fails.
        if (describes === 1) return { Status: 'FAILED', StatusReason: QUOTING };
        throw new Error('throttled');
      },
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    // The waiter's own diagnostic survives, with the key masked inside it.
    expect(error?.message).toContain(`Resource with identifier ${MASKED} could not be found`);
    expect(error?.message).not.toContain(KEY);
    expect(error?.stack ?? '').not.toContain(KEY);
    // Printing an Error prints its own properties too (the waiter's `reason`).
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });

  it("a raw SDK error's own properties, rethrown when no failure summary exists", async () => {
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }),
      ExecuteChangeSetCommand: () => {
        // An SDK service error carries fields beside its message, and printing
        // an Error prints them.
        throw Object.assign(new Error('ValidationError'), {
          name: 'ValidationError',
          detail: { reason: QUOTING },
        });
      },
      DescribeStackEventsCommand: () => ({ StackEvents: [] }),
      DeleteChangeSetCommand: () => ({}),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error & { detail?: { reason?: string } });
    expect(error?.message).toBe('ValidationError');
    expect(error?.detail?.reason).toBe(`Resource with identifier ${MASKED} could not be found`);
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });

  it('keeps the real failure when a field cannot be masked (a cyclic response)', async () => {
    const cyclic: Record<string, unknown> = { reason: QUOTING };
    cyclic['self'] = cyclic;
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }),
      ExecuteChangeSetCommand: () => {
        throw Object.assign(new Error('ValidationError'), { $response: cyclic, code: 'X' });
      },
      DescribeStackEventsCommand: () => ({ StackEvents: [] }),
      DeleteChangeSetCommand: () => ({}),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error & { code?: string; $response?: unknown });
    expect(error?.message).toBe('ValidationError');
    expect(error?.code).toBe('X');
    expect(error?.$response).toBeUndefined();
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });

  it('rethrows a fresh, masked error when a field can be neither masked nor dropped', async () => {
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }),
      ExecuteChangeSetCommand: () => {
        const sdkError = new Error(QUOTING);
        Object.defineProperty(sdkError, 'detail', {
          value: QUOTING,
          enumerable: true,
          writable: false,
          configurable: false,
        });
        throw sdkError;
      },
      DescribeStackEventsCommand: () => ({ StackEvents: [] }),
      DeleteChangeSetCommand: () => ({}),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toBe(`Resource with identifier ${MASKED} could not be found`);
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });

  it('rethrows a fresh, masked error when its message comes from a prototype getter', async () => {
    class GetterError extends Error {
      override get message(): string {
        return QUOTING;
      }
    }
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }),
      ExecuteChangeSetCommand: () => {
        throw new GetterError();
      },
      DescribeStackEventsCommand: () => ({ StackEvents: [] }),
      DeleteChangeSetCommand: () => ({}),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error?.message).toBe(`Resource with identifier ${MASKED} could not be found`);
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });

  it('each per-resource ResourceStatusReason in the execute-failure summary', async () => {
    const client = cfn({
      CreateChangeSetCommand: () => ({}),
      DescribeChangeSetCommand: () => ({ Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE' }),
      ExecuteChangeSetCommand: () => ({}),
      DescribeStacksCommand: () => ({
        // The waiter's error carries this response, so its reason reaches `cause`.
        Stacks: [
          { StackName: 'S', StackStatus: 'IMPORT_ROLLBACK_COMPLETE', StackStatusReason: QUOTING },
        ],
      }),
      DescribeStackEventsCommand: () => ({
        StackEvents: [
          {
            LogicalResourceId: 'Key',
            ResourceType: 'AWS::AppSync::ApiKey',
            ResourceStatus: 'IMPORT_FAILED',
            ResourceStatusReason: QUOTING,
          },
        ],
      }),
      DeleteChangeSetCommand: () => ({}),
    });
    const error = await submitImportChangeSet(
      client,
      'S',
      { Resources: {} },
      [KEY_IMPORT],
      []
    ).catch((e: unknown) => e as Error);
    expect(error?.message).toBe(
      `IMPORT changeset failed:\n  - Key (AWS::AppSync::ApiKey): Resource with identifier ${MASKED} could not be found`
    );
    const cause = (error as Error & { cause?: unknown }).cause as Error | undefined;
    expect(cause).toBeInstanceOf(Error);
    expect(cause?.message).toContain(MASKED);
    expect(cause?.message).not.toContain(KEY);
    expect(inspect(error, { depth: 10 })).not.toContain(KEY);
  });
});
