/**
 * go-to-k/cdkd#8789: `cdkd diff` over a producer and its consumer, where the
 * producer's export reads an attribute that an in-place update moves (an SSM
 * parameter's `Value`). The consumer must be previewed against a value only
 * the deploy knows, as a same-stack reader of the attribute is, not against
 * the old export in state.
 */

import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
      destroy: vi.fn(),
    })),
  };
});

import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { isCertainReplacement } from '../../../src/analyzer/replacement-certainty.js';

const producerState: StackState = {
  stackName: 'Producer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: { Val: 'v1', 'p-val': 'v1' },
  exportNames: ['p-val'],
  resources: {
    Param: {
      resourceType: 'AWS::SSM::Parameter',
      physicalId: 'p-1',
      properties: { Name: 'p-1', Type: 'String', Value: 'v1', Description: 'd1' },
      attributes: { Type: 'String', Value: 'v1' },
    },
  },
};

const producerTemplate = (value: string, description: string): CloudFormationTemplate => ({
  Resources: {
    Param: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Name: 'p-1', Type: 'String', Value: value, Description: description },
    },
  },
  Outputs: {
    Val: { Value: { 'Fn::GetAtt': ['Param', 'Value'] }, Export: { Name: 'p-val' } },
  },
});

const consumerState: StackState = {
  stackName: 'Consumer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: {},
  resources: {
    Named: {
      resourceType: 'AWS::SSM::Parameter',
      physicalId: '/c/v1',
      properties: { Name: '/c/v1', Type: 'String', Value: 'x' },
    },
  },
};

const consumerTemplate: CloudFormationTemplate = {
  Resources: {
    Named: {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Name: { 'Fn::Join': ['', ['/c/', { 'Fn::ImportValue': 'p-val' }]] },
        Type: 'String',
        Value: 'x',
      },
    },
  },
};

const backend = {
  listStacks: async () => [
    { stackName: 'Producer', region: 'us-east-1' },
    { stackName: 'Consumer', region: 'us-east-1' },
  ],
  getState: async (name: string) =>
    name === 'Producer'
      ? { state: producerState, etag: 'e' }
      : name === 'Consumer'
        ? { state: consumerState, etag: 'e' }
        : null,
} as unknown as S3StateBackend;

async function run(producer: CloudFormationTemplate) {
  const preview = new CrossStackPreview();
  await computeStackDiff(producerState, producer, 'us-east-1', 'Producer', backend, new DiffCalculator(), {
    crossStackPreview: preview,
    recordCrossStackPreview: true,
  });
  return computeStackDiff(consumerState, consumerTemplate, 'us-east-1', 'Consumer', backend, new DiffCalculator(), {
    crossStackPreview: preview,
  });
}

describe('a consumer reading an export its producer moves by an in-place update (go-to-k/cdkd#8789)', () => {
  it("previews the consumer's create-only read as a replacement when the producer updates the attribute in place", async () => {
    const result = await run(producerTemplate('v2', 'd1'));
    const named = result.changes.get('Named');
    expect(named?.changeType).toBe('UPDATE');
    const name = named?.propertyChanges?.find((pc) => pc.path === 'Name');
    expect(name?.requiresReplacement).toBe(true);
    // A ceiling, as the same-stack reader's: `may be replaced`, not `will`.
    expect(name?.inPlacePropagated).toBe(true);
    expect(isCertainReplacement(name!)).toBe(false);
  });

  it('CONTROL: an in-place update that does not move the exported attribute leaves the consumer unchanged', async () => {
    const result = await run(producerTemplate('v1', 'd2'));
    expect(result.changes.get('Named')?.changeType).toBe('NO_CHANGE');
  });

  it('CONTROL: an unchanged producer leaves the consumer unchanged', async () => {
    const result = await run(producerTemplate('v1', 'd1'));
    expect(result.changes.get('Named')?.changeType).toBe('NO_CHANGE');
  });
});

// The same class through a SIBLING mover (go-to-k/cdkd#8032's table): an
// Elastic IP association created beside an unchanged instance moves the
// instance's `PublicIp`, which the producer exports.
const ipProducerState: StackState = {
  stackName: 'IpProducer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: { Ip: '192.0.2.1', 'p-ip': '192.0.2.1' },
  exportNames: ['p-ip'],
  resources: {
    Instance: {
      resourceType: 'AWS::EC2::Instance',
      physicalId: 'i-1',
      properties: { ImageId: 'ami-1' },
      attributes: { PublicIp: '192.0.2.1' },
    },
  },
};

const ipProducerTemplate = (associate: boolean): CloudFormationTemplate => ({
  Resources: {
    Instance: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1' } },
    ...(associate && {
      Assoc: {
        Type: 'AWS::EC2::EIPAssociation',
        Properties: { AllocationId: 'eipalloc-1', InstanceId: { Ref: 'Instance' } },
      },
    }),
  },
  Outputs: {
    Ip: { Value: { 'Fn::GetAtt': ['Instance', 'PublicIp'] }, Export: { Name: 'p-ip' } },
  },
});

const ipConsumerState: StackState = {
  stackName: 'IpConsumer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  outputs: {},
  resources: {
    Named: {
      resourceType: 'AWS::SSM::Parameter',
      physicalId: '/c/192.0.2.1',
      properties: { Name: '/c/192.0.2.1', Type: 'String', Value: 'x' },
    },
  },
};

const ipConsumerTemplate: CloudFormationTemplate = {
  Resources: {
    Named: {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Name: { 'Fn::Join': ['', ['/c/', { 'Fn::ImportValue': 'p-ip' }]] },
        Type: 'String',
        Value: 'x',
      },
    },
  },
};

const ipBackend = {
  listStacks: async () => [
    { stackName: 'IpProducer', region: 'us-east-1' },
    { stackName: 'IpConsumer', region: 'us-east-1' },
  ],
  getState: async (name: string) =>
    name === 'IpProducer'
      ? { state: ipProducerState, etag: 'e' }
      : name === 'IpConsumer'
        ? { state: ipConsumerState, etag: 'e' }
        : null,
} as unknown as S3StateBackend;

async function runIp(producer: CloudFormationTemplate) {
  const preview = new CrossStackPreview();
  const produced = await computeStackDiff(
    ipProducerState,
    producer,
    'us-east-1',
    'IpProducer',
    ipBackend,
    new DiffCalculator(),
    { crossStackPreview: preview, recordCrossStackPreview: true }
  );
  const consumed = await computeStackDiff(
    ipConsumerState,
    ipConsumerTemplate,
    'us-east-1',
    'IpConsumer',
    ipBackend,
    new DiffCalculator(),
    { crossStackPreview: preview }
  );
  return { produced, consumed };
}

describe('a consumer reading an export a sibling resource moves (go-to-k/cdkd#8789)', () => {
  it("previews the consumer's create-only read as a replacement when an EIP association is created for the exported instance", async () => {
    const { produced, consumed } = await runIp(ipProducerTemplate(true));
    // Premise: the producer's instance itself is unchanged.
    expect(produced.changes.get('Instance')?.changeType).toBe('NO_CHANGE');
    expect(produced.changes.get('Assoc')?.changeType).toBe('CREATE');
    const named = consumed.changes.get('Named');
    expect(named?.changeType).toBe('UPDATE');
    expect(named?.propertyChanges?.find((pc) => pc.path === 'Name')?.requiresReplacement).toBe(true);
  });

  it('CONTROL: without a mover the consumer stays unchanged', async () => {
    const { consumed } = await runIp(ipProducerTemplate(false));
    expect(consumed.changes.get('Named')?.changeType).toBe('NO_CHANGE');
  });
});
