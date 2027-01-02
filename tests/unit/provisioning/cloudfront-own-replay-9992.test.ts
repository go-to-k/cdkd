import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: { send, config: { region: async () => 'us-east-1' } } }),
}));

import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';

interface Command {
  constructor: { name: string };
  input: Record<string, unknown>;
}

const TYPE = 'AWS::CloudFront::Distribution';
const PROPS = {
  DistributionConfig: {
    Enabled: true,
    Comment: 'site',
    Origins: [{ Id: 'o', DomainName: 'o.example.com', CustomOriginConfig: {} }],
    DefaultCacheBehavior: { TargetOriginId: 'o', ViewerProtocolPolicy: 'https-only' },
  },
};
const refused = (): Error =>
  Object.assign(new Error('The caller reference is associated with another distribution.'), {
    name: 'DistributionAlreadyExists',
    $metadata: { httpStatusCode: 409 },
  });

/** Distributions by page; the create is refused, its own earlier send having landed. */
describe('a CloudFront create whose own earlier send landed (go-to-k/cdkd#9992)', () => {
  let reference: string;
  let configReads: string[];
  const serve = (
    pages: { Id: string; Comment?: string; own?: boolean; gone?: boolean }[][],
    listError?: Error
  ): void => {
    send.mockImplementation(async ({ constructor: { name }, input }: Command) => {
      const rows = pages.flat();
      switch (name) {
        case 'CreateDistributionCommand':
          reference = (input['DistributionConfig'] as { CallerReference: string }).CallerReference;
          throw refused();
        case 'CreateDistributionWithTagsCommand': {
          const { DistributionConfig, Tags } = input['DistributionConfigWithTags'] as {
            DistributionConfig: { CallerReference: string };
            Tags: unknown;
          };
          expect(Tags).toEqual({ Items: [{ Key: 'k', Value: 'v' }] });
          reference = DistributionConfig.CallerReference;
          throw refused();
        }
        case 'ListDistributionsCommand': {
          if (listError) throw listError;
          const page = Number(input['Marker'] ?? 0);
          return {
            DistributionList: {
              Items: pages[page]!.map(({ Id, Comment = '' }) => ({
                Id,
                Comment,
                DomainName: `${Id}.cloudfront.net`,
              })),
              IsTruncated: page + 1 < pages.length,
              NextMarker: String(page + 1),
            },
          };
        }
        case 'GetDistributionConfigCommand': {
          configReads.push(input['Id'] as string);
          const row = rows.find((r) => r.Id === input['Id'])!;
          if (row.gone) throw Object.assign(new Error('gone'), { name: 'NoSuchDistribution' });
          return { DistributionConfig: { CallerReference: row.own ? reference : 'other' } };
        }
        default:
          throw new Error(`unexpected ${name}`);
      }
    });
  };
  const create = (tags: object = {}): Promise<{ physicalId: string }> =>
    new CloudFrontDistributionProvider().create('Cdn', TYPE, { ...PROPS, ...tags });

  beforeEach(() => {
    send.mockReset();
    configReads = [];
  });

  it('uses the distribution its CallerReference made, on any page', async () => {
    serve([
      [{ Id: 'E1', Comment: 'site' }, { Id: 'E2', Comment: 'site', gone: true }, { Id: 'E3' }],
      [{ Id: 'E4', Comment: 'site', own: true }],
    ]);

    await expect(create()).resolves.toEqual({
      physicalId: 'E4',
      attributes: { Id: 'E4', DistributionId: 'E4', DomainName: 'E4.cloudfront.net' },
    });
    // Only those with the sent comment are read.
    expect(configReads).toEqual(['E1', 'E2', 'E4']);
  });

  it('uses the tagged distribution its CallerReference made', async () => {
    serve([[{ Id: 'E1', Comment: 'site', own: true }]]);
    await expect(create({ Tags: [{ Key: 'k', Value: 'v' }] })).resolves.toMatchObject({
      physicalId: 'E1',
    });
    expect(send.mock.calls.map(([c]) => (c as Command).constructor.name)).toContain(
      'CreateDistributionWithTagsCommand'
    );
  });

  it('takes none that another CallerReference made', async () => {
    serve([[{ Id: 'E1', Comment: 'site' }]]);
    await expect(create()).rejects.toThrow(/cdkd could not find what it made/);
  });

  it('keeps the refusal when the distributions cannot be listed', async () => {
    serve([], Object.assign(new Error('no'), { name: 'AccessDenied' }));
    await expect(create()).rejects.toThrow(/cdkd could not find what it made/);
  });
});
