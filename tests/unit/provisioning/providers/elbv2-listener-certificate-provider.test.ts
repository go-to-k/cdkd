/**
 * `AWS::ElasticLoadBalancingV2::ListenerCertificate` (go-to-k/cdkd#7236).
 * CloudFormation's semantics, measured against a real stack: `Certificates`
 * changes in place (adds, then removals, on the same listener), and the
 * delete removes only the resource's own certificates. AWS takes one
 * certificate per `AddListenerCertificates` call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AddListenerCertificatesCommand,
  RemoveListenerCertificatesCommand,
  DescribeListenerCertificatesCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';

const elbv2Send = vi.hoisted(() => vi.fn());
const clientRegion = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ElasticLoadBalancingV2Client: class {
      send = (cmd: unknown): unknown => elbv2Send(cmd);
      config = { region: (): Promise<string> => Promise.resolve(clientRegion.value) };
    },
  };
});

const childLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
}));
vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({ child: () => childLogger }),
}));

import {
  ELBv2ListenerCertificateProvider,
  LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON,
  readCertificateArns,
} from '../../../../src/provisioning/providers/elbv2-listener-certificate-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import { hasCreatedBeforeFailure } from '../../../../src/provisioning/auxiliary-failure.js';
import { isDeleteStarted } from '../../../../src/provisioning/delete-started.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';
const LISTENER =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/alb/0123456789abcdef/0123456789abcdef';
const OTHER_LISTENER = `${LISTENER.slice(0, -1)}0`;
const A = 'arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa';
const B = 'arn:aws:acm:us-east-1:123456789012:certificate/bbbbbbbb';
const C = 'arn:aws:acm:us-east-1:123456789012:certificate/cccccccc';
const D = 'arn:aws:acm:us-east-1:123456789012:certificate/dddddddd';

const certs = (...arns: string[]) => arns.map((CertificateArn) => ({ CertificateArn }));
const props = (...arns: string[]) => ({ ListenerArn: LISTENER, Certificates: certs(...arns) });

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };
const sent = (): Cmd[] => elbv2Send.mock.calls.map((c) => c[0] as Cmd);
/** Each call as `<Command> <certificate>`. */
const calls = (): string[] =>
  sent().map(
    (c) =>
      `${c.constructor.name.replace('Command', '')} ${String(
        (c.input['Certificates'] as Array<{ CertificateArn: string }> | undefined)?.map(
          (x) => x.CertificateArn
        )
      )}`
  );
const notFound = (): Error =>
  Object.assign(new Error('Listener not found'), { name: 'ListenerNotFoundException' });

describe('ELBv2ListenerCertificateProvider (#7236)', () => {
  let provider: ELBv2ListenerCertificateProvider;
  beforeEach(() => {
    clientRegion.value = 'us-east-1';
    elbv2Send.mockResolvedValue({});
    provider = new ELBv2ListenerCertificateProvider();
  });

  describe('readCertificateArns', () => {
    it('reads the ARNs in order, de-duplicated, and undefined/null as empty', () => {
      expect(readCertificateArns(certs(A, B, A))).toEqual([A, B]);
      expect(readCertificateArns(undefined)).toEqual([]);
      expect(readCertificateArns(null)).toEqual([]);
    });
    it.each([['x'], [{}], [[A]], [[{ CertificateArn: '' }]], [[{ CertificateArn: 1 }]], [[null]]])(
      'refuses a malformed list %j',
      (value) => {
        expect(readCertificateArns(value)).toBeUndefined();
      }
    );
  });

  describe('create', () => {
    it('adds each certificate in its own call and returns an opaque per-create id', async () => {
      const r1 = await provider.create('Certs', TYPE, props(A, B));
      expect(calls()).toEqual([`AddListenerCertificates ${A}`, `AddListenerCertificates ${B}`]);
      expect(sent().every((c) => c.input['ListenerArn'] === LISTENER)).toBe(true);
      expect(r1.physicalId).toMatch(/^Certs-[0-9a-f]{12}$/);
      expect(r1.attributes).toEqual({});
      const r2 = await provider.create('Certs', TYPE, props(A));
      expect(r2.physicalId).not.toBe(r1.physicalId);
    });

    it('creates, adopts, updates and deletes a declared empty list without a write', async () => {
      const { physicalId } = await provider.create('Certs', TYPE, props());
      expect(physicalId).toMatch(/^Certs-[0-9a-f]{12}$/);
      await provider.update('Certs', physicalId, TYPE, props(), props());
      await provider.delete('Certs', physicalId, TYPE, props());
      expect(elbv2Send).not.toHaveBeenCalled();
      elbv2Send.mockResolvedValue({ Certificates: [] });
      expect(await provider.readCurrentState(physicalId, 'Certs', TYPE, props())).toEqual(props());
      await provider.update('Certs', physicalId, TYPE, props(A), props());
      expect(calls().at(-1)).toBe(`AddListenerCertificates ${A}`);
    });

    it('refuses a malformed or absent Certificates, or no ListenerArn, before any call', async () => {
      await expect(
        provider.create('Certs', TYPE, { ListenerArn: LISTENER, Certificates: 'x' })
      ).rejects.toThrow(/not a list of \{ CertificateArn \}/);
      await expect(provider.create('Certs', TYPE, { ListenerArn: LISTENER })).rejects.toThrow(
        /Certificates is required/
      );
      await expect(provider.create('Certs', TYPE, { Certificates: certs(A) })).rejects.toThrow(
        /ListenerArn is required/
      );
      expect(elbv2Send).not.toHaveBeenCalled();
    });

    it('marks a failure after a certificate was added as created-before-failure', async () => {
      elbv2Send
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(
          Object.assign(new Error('nope'), { name: 'CertificateNotFoundException' })
        );
      const err = await provider.create('Certs', TYPE, props(A, B)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(hasCreatedBeforeFailure(err)).toBe(true);
    });

    it('does not mark a failure on the first certificate', async () => {
      elbv2Send.mockRejectedValueOnce(
        Object.assign(new Error('nope'), { name: 'CertificateNotFoundException' })
      );
      const err = await provider.create('Certs', TYPE, props(A)).catch((e: unknown) => e);
      expect(hasCreatedBeforeFailure(err)).toBe(false);
    });
  });

  describe('update', () => {
    it('adds the new certificates before removing the dropped ones, on the same listener', async () => {
      const r = await provider.update('Certs', 'Certs-1', TYPE, props(A, C, D), props(A, B));
      expect(calls()).toEqual([
        `AddListenerCertificates ${C}`,
        `AddListenerCertificates ${D}`,
        `RemoveListenerCertificates ${B}`,
      ]);
      expect(r).toEqual({ physicalId: 'Certs-1', wasReplaced: false, attributes: {} });
    });

    it('sends nothing for an unchanged or reordered list', async () => {
      await provider.update('Certs', 'Certs-1', TYPE, props(B, A), props(A, B));
      expect(elbv2Send).not.toHaveBeenCalled();
    });

    it('removes every recorded certificate when the desired list is empty', async () => {
      await provider.update('Certs', 'Certs-1', TYPE, props(), props(A, B));
      expect(calls()).toEqual([
        `RemoveListenerCertificates ${A}`,
        `RemoveListenerCertificates ${B}`,
      ]);
    });

    it('refuses a malformed desired list before any call, so nothing recorded is removed', async () => {
      await expect(
        provider.update(
          'Certs',
          'Certs-1',
          TYPE,
          { ListenerArn: LISTENER, Certificates: [A] },
          props(A, B)
        )
      ).rejects.toThrow(/not a list of \{ CertificateArn \}/);
      expect(elbv2Send).not.toHaveBeenCalled();
    });

    it('meets a malformed record with adds alone, and warns', async () => {
      await provider.update(
        'Certs',
        'Certs-1',
        TYPE,
        props(A, B),
        { ListenerArn: LISTENER, Certificates: 'junk' }
      );
      expect(calls()).toEqual([`AddListenerCertificates ${A}`, `AddListenerCertificates ${B}`]);
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('only the template'));
    });

    it('never removes from another listener the record names', async () => {
      await provider.update('Certs', 'Certs-1', TYPE, props(A), {
        ListenerArn: OTHER_LISTENER,
        Certificates: certs(B),
      });
      expect(calls()).toEqual([`AddListenerCertificates ${A}`]);
      expect(sent()[0]!.input['ListenerArn']).toBe(LISTENER);
    });

    it('refuses a client in another region than the record before any call', async () => {
      clientRegion.value = 'eu-west-1';
      await expect(
        provider.update('Certs', 'Certs-1', TYPE, props(A, C), props(A), {
          expectedRegion: 'us-east-1',
        })
      ).rejects.toThrow();
      expect(elbv2Send).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it("removes each recorded certificate (AWS never removes the listener's default)", async () => {
      const r = await provider.delete('Certs', 'Certs-1', TYPE, props(A, B));
      expect(r).toBeUndefined();
      expect(calls()).toEqual([
        `RemoveListenerCertificates ${A}`,
        `RemoveListenerCertificates ${B}`,
      ]);
    });

    it('reads a listener that is gone as deleted', async () => {
      elbv2Send.mockRejectedValueOnce(notFound());
      await expect(
        provider.delete('Certs', 'Certs-1', TYPE, props(A), { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
    });

    it('throws on not-found when the client region differs from the record', async () => {
      clientRegion.value = 'eu-west-1';
      elbv2Send.mockRejectedValueOnce(notFound());
      await expect(
        provider.delete('Certs', 'Certs-1', TYPE, props(A), { expectedRegion: 'us-east-1' })
      ).rejects.toThrow();
    });

    it('skips, keeping the record, when the record addresses nothing', async () => {
      for (const bag of [undefined, { Certificates: certs(A) }, { ListenerArn: LISTENER, Certificates: 'x' }]) {
        const r = await provider.delete('Certs', 'Certs-1', TYPE, bag);
        expect(r).toEqual({ outcome: 'skipped', reason: LISTENER_CERTIFICATE_UNADDRESSABLE_SKIP_REASON });
      }
      expect(elbv2Send).not.toHaveBeenCalled();
    });

    it('marks a failure after a removal as delete-started', async () => {
      elbv2Send
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ThrottlingException' }));
      const err = await provider.delete('Certs', 'Certs-1', TYPE, props(A, B)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(isDeleteStarted(err)).toBe(true);
    });
  });

  describe('readCurrentState', () => {
    it('reports the recorded certificates the listener still holds as non-default, across pages', async () => {
      elbv2Send
        .mockResolvedValueOnce({
          Certificates: [
            { CertificateArn: A, IsDefault: false },
            { CertificateArn: D, IsDefault: true },
          ],
          NextMarker: 'm1',
        })
        .mockResolvedValueOnce({ Certificates: [{ CertificateArn: C, IsDefault: false }] });
      const r = await provider.readCurrentState('Certs-1', 'Certs', TYPE, props(A, B, D));
      expect(r).toEqual({ ListenerArn: LISTENER, Certificates: certs(A) });
      expect(sent()[0]).toBeInstanceOf(DescribeListenerCertificatesCommand);
      expect(sent()[1]!.input['Marker']).toBe('m1');
    });

    it('returns RESOURCE_NOT_FOUND when the listener is gone', async () => {
      elbv2Send.mockRejectedValueOnce(notFound());
      expect(await provider.readCurrentState('Certs-1', 'Certs', TYPE, props(A))).toBe(
        RESOURCE_NOT_FOUND
      );
    });

    it('cannot tell without a recorded listener', async () => {
      expect(await provider.readCurrentState('Certs-1', 'Certs', TYPE, undefined)).toBeUndefined();
      expect(elbv2Send).not.toHaveBeenCalled();
    });

    it('round-trips through update: a certificate removed out of band is added back', async () => {
      elbv2Send.mockResolvedValueOnce({ Certificates: [{ CertificateArn: A, IsDefault: false }] });
      const recorded = props(A, B);
      const live = (await provider.readCurrentState('Certs-1', 'Certs', TYPE, recorded)) as Record<
        string,
        unknown
      >;
      elbv2Send.mockClear();
      await provider.update('Certs', 'Certs-1', TYPE, recorded, live);
      expect(calls()).toEqual([`AddListenerCertificates ${B}`]);
      expect(sent()[0]).toBeInstanceOf(AddListenerCertificatesCommand);
    });
  });

  describe('import', () => {
    const input = (knownPhysicalId?: string) => ({
      logicalId: 'Certs',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: props(A, B),
      ...(knownPhysicalId ? { knownPhysicalId } : {}),
    });

    it('adopts an explicit id when the listener holds every template certificate', async () => {
      elbv2Send.mockResolvedValueOnce({ Certificates: certs(A, B) });
      expect(await provider.import(input('cfn-id'))).toEqual({
        physicalId: 'cfn-id',
        attributes: {},
      });
    });

    it('returns null when a certificate is missing, the listener is gone, or no id is given', async () => {
      elbv2Send.mockResolvedValueOnce({ Certificates: certs(A) });
      expect(await provider.import(input('cfn-id'))).toBeNull();
      elbv2Send.mockRejectedValueOnce(notFound());
      expect(await provider.import(input('cfn-id'))).toBeNull();
      expect(await provider.import(input())).toBeNull();
      expect(
        await provider.import({ ...input('cfn-id'), properties: { ListenerArn: LISTENER } })
      ).toBeNull();
    });

    it('adopts a declared empty list only while the listener exists', async () => {
      const empty = { ...input('cfn-id'), properties: props() };
      elbv2Send.mockResolvedValueOnce({ Certificates: [] });
      expect(await provider.import(empty)).toEqual({ physicalId: 'cfn-id', attributes: {} });
      elbv2Send.mockRejectedValueOnce(notFound());
      expect(await provider.import(empty)).toBeNull();
    });
  });

  it('sends RemoveListenerCertificatesCommand instances on delete', async () => {
    await provider.delete('Certs', 'Certs-1', TYPE, props(A));
    expect(sent()[0]).toBeInstanceOf(RemoveListenerCertificatesCommand);
  });
});
