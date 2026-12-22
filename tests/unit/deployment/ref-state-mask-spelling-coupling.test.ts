import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  resetAccountInfoCache,
  type RedactedAttributeRead,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const TABLE_TYPE = 'AWS::S3Tables::Table';
const TABLE_COMPOSITE = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|ns|cccc';

const remedyFor = (
  reads: readonly RedactedAttributeRead[],
  resources: Record<string, { resourceType?: string }> = {}
): string =>
  (
    DeployEngine as unknown as {
      maskedRecordRemedyFor(
        reads: readonly RedactedAttributeRead[],
        resources: Record<string, { resourceType?: string }>
      ): string;
    }
  ).maskedRecordRemedyFor(reads, resources);

describe('the masked Ref state-key read couples its producer to its consumer (#2847)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver('us-east-1');
    resetAccountInfoCache();
  });

  async function producedReads(logicalId: string): Promise<RedactedAttributeRead[]> {
    const redactedAttributeReads: RedactedAttributeRead[] = [];
    const template: CloudFormationTemplate = {
      Resources: { [logicalId]: { Type: TABLE_TYPE, Properties: {} } },
    };
    const context: ResolverContext = {
      template,
      resources: {
        [logicalId]: {
          physicalId: TABLE_COMPOSITE,
          resourceType: TABLE_TYPE,
          properties: {},
          attributes: { TableARN: SECRET_MASK },
          dependencies: [],
        },
      },
      redactedAttributeReads,
    };
    await resolver.resolve({ Ref: logicalId }, context);
    return redactedAttributeReads;
  }

  it("the consumer routes the producer's OWN entry to the LOCAL arm", async () => {
    const reads = await producedReads('MyTable');
    expect(reads).toHaveLength(1);
    expect(reads[0]?.kind).toBe('ref-state-key');
    expect(reads[0]?.logicalId).toBe('MyTable');

    const remedy = remedyFor(reads, { MyTable: { resourceType: TABLE_TYPE } });

    expect(remedy).toMatch(/^Re-import with: cdkd import '<stack>' --resource 'MyTable=<physicalId>' --force$/m);
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it("the consumer emits the Ref-specific clause for the producer's OWN entry", async () => {
    const remedy = remedyFor(await producedReads('MyTable'), {
      MyTable: { resourceType: TABLE_TYPE },
    });

    expect(remedy).toContain("CDKD's own read");
  });

  it('the logical id the consumer extracts is the one the producer was given', async () => {
    const logicalId = 'ZzTable2847';
    const remedy = remedyFor(await producedReads(logicalId), {
      [logicalId]: { resourceType: TABLE_TYPE },
    });

    expect(remedy).toContain(`--resource '${logicalId}=<physicalId>'`);
  });

  it('a HYPHENATED logical id still routes LOCAL and names itself in the command', async () => {
    const logicalId = 'My-Table';
    const reads = await producedReads(logicalId);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.logicalId).toBe(logicalId);

    const remedy = remedyFor(reads, { [logicalId]: { resourceType: TABLE_TYPE } });

    expect(remedy).toContain(`--resource '${logicalId}=<physicalId>'`);
    expect(remedy).toContain("CDKD's own read");
    expect(remedy).not.toContain('ANOTHER stack');
  });

  it('a NESTED-STACK target still routes FOREIGN through the same entry', async () => {
    const reads = await producedReads('Child');
    const remedy = remedyFor(reads, {
      Child: { resourceType: 'AWS::CloudFormation::Stack' },
    });

    expect(remedy).toContain('ANOTHER stack');
    // Check `--resource`, not `cdkd import`: the Ref clause says "re-import it" and would slip
    // past.
    expect(remedy).not.toContain('--resource');
    expect(remedy).not.toContain("CDKD's own read");
  });
});
