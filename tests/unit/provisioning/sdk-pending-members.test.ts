import { describe, it, expect } from 'vite-plus/test';
import { CreateNetworkConnectorCommand, LambdaCoreClient } from '@aws-sdk/client-lambda-core';

/**
 * When a row goes red after an SDK bump: remove the provider's refusal, forward and read back the
 * member, then delete the row.
 */
interface PendingMember {
  readonly cfnPath: string;
  readonly refusedBy: string;
  readonly member: string;
  /** Sent beside the member to prove the capture saw its block. */
  readonly sentinel: string;
  readonly serialize: () => Promise<string>;
}

const CLIENT_CONFIG = {
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
};

function captureBody(onBody: (body: string) => void) {
  return () => async (args: { request: unknown }) => {
    const raw = (args.request as { body?: unknown }).body;
    onBody(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
    throw new Error('captured');
  };
}

const CAPTURE_STEP = { step: 'build', priority: 'low' } as const;

async function lambdaCoreRequestBody(command: CreateNetworkConnectorCommand): Promise<string> {
  const client = new LambdaCoreClient(CLIENT_CONFIG);
  let body: string | undefined;
  client.middlewareStack.add(captureBody((b) => (body = b)) as never, CAPTURE_STEP);
  await client.send(command).catch(() => undefined);
  client.destroy();
  if (body === undefined) throw new Error('the request body was never captured');
  return body;
}

const PENDING_MEMBERS: readonly PendingMember[] = [];

describe('CFn members the installed SDK does not send yet', () => {
  it('the capture sees a member the installed SDK sends (NetworkConnector ElasticIpConfiguration)', async () => {
    const body = await lambdaCoreRequestBody(
      new CreateNetworkConnectorCommand({
        Name: 'nc',
        Configuration: {
          VpcEgressConfiguration: {
            SubnetIds: ['subnet-sentinel'],
            ElasticIpConfiguration: { Type: 'ServiceManaged' },
          },
        },
      })
    );
    expect(body).toContain('subnet-sentinel');
    expect(body).toContain('"ElasticIpConfiguration":{"Type":"ServiceManaged"}');
  });

  it.each(PENDING_MEMBERS.map((row) => [row.cfnPath, row] as const))(
    '%s is still dropped by the serializer',
    async (_path, row) => {
      const body = await row.serialize();
      expect(body).toContain(row.sentinel);
      expect(
        body.includes(`"${row.member}"`),
        `The installed SDK now sends ${row.cfnPath}. Remove the refusal in ${row.refusedBy}, ` +
          'forward and read back the member, and delete this row.'
      ).toBe(false);
    }
  );
});
