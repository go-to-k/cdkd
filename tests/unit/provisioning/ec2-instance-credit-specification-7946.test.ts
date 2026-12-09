import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ModifyInstanceCreditSpecificationCommand, RunInstancesCommand } from '@aws-sdk/client-ec2';

// go-to-k/cdkd#7946: a CreditSpecification with no readable credit option
// (not an object, or a CPUCredits that is not a string) used to be dropped
// from RunInstances / skipped on update with no word. CloudFormation refuses
// such a value at template validation, so cdkd refuses it before any call.
// `CreditSpecification: {}` is CloudFormation parity (measured): the launch
// takes the family's default (`unlimited` for a t3.nano) and an update keeps
// the live option, which is what the request with no credit option does.

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::EC2::Instance';
const BASE = { ImageId: 'ami-1', InstanceType: 't3.nano' };

const UNREADABLE: Array<[string, unknown]> = [
  ['a string', 'unlimited'],
  ['a list', [{ CPUCredits: 'unlimited' }]],
  ['a numeric CPUCredits', { CPUCredits: 5 }],
  ['a boolean SDK-style CpuCredits', { CpuCredits: true }],
];

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => undefined,
    (e: unknown) => e
  );
}

function sent(cls: abstract new (...args: never[]) => object): Array<{ input: Record<string, unknown> }> {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof cls);
}

describe('EC2 Instance CreditSpecification with no readable credit option (go-to-k/cdkd#7946)', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({});
    provider = new EC2Provider();
  });

  describe.each(UNREADABLE)('%s', (_label, value) => {
    it('refuses the launch before any call', async () => {
      const err = await caught(() =>
        provider.create('Web', TYPE, { ...BASE, CreditSpecification: value })
      );
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isMarkedNonRetryable(err)).toBe(true);
      expect(String((err as Error).message)).toMatch(/CreditSpecification/);
      expect(sent(RunInstancesCommand)).toHaveLength(0);
    });

    it('refuses the update before any call, refused-before-applying', async () => {
      const err = await caught(() =>
        provider.update(
          'Web',
          'i-1',
          TYPE,
          { ...BASE, CreditSpecification: value },
          { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
        )
      );
      expect(err).toBeInstanceOf(ProvisioningError);
      expect(isRefusedBeforeApplying(err, 'Web')).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('warns and leaves the live option on a rollback replay', async () => {
      await provider.update(
        'Web',
        'i-1',
        TYPE,
        { ...BASE, CreditSpecification: value },
        { ...BASE, CreditSpecification: { CPUCredits: 'standard' } },
        { replayingState: true }
      );
      expect(sent(ModifyInstanceCreditSpecificationCommand)).toHaveLength(0);
      expect(warn.mock.calls.some((c) => /leaves the live credit option/.test(String(c[0])))).toBe(
        true
      );
    });
  });

  it('accepts CreditSpecification {} on update and sends nothing (CloudFormation keeps the option)', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ...BASE, CreditSpecification: {} },
      { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
    );
    expect(sent(ModifyInstanceCreditSpecificationCommand)).toHaveLength(0);
  });

  it('still applies a readable credit option', async () => {
    await provider.update(
      'Web',
      'i-1',
      TYPE,
      { ...BASE, CreditSpecification: { CPUCredits: 'unlimited' } },
      { ...BASE, CreditSpecification: { CPUCredits: 'standard' } }
    );
    expect(sent(ModifyInstanceCreditSpecificationCommand)[0]!.input).toEqual({
      InstanceCreditSpecifications: [{ InstanceId: 'i-1', CpuCredits: 'unlimited' }],
    });
  });
});
