/**
 * go-to-k/cdkd#9694: a delete answered NotFound for a child whose parent is gone
 * is complete, even where AWS keeps answering reads of the child.
 *
 * Measured (us-east-1, 2026-12-29): `GetMaintenanceWindowTask` returns the task
 * of a deleted window, while every other call on the window or task answers
 * `DoesNotExistException`. CloudFormation reports the task DELETE_COMPLETE.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  confirmDeleteNotFound,
  FALSE_NOT_FOUND_RESENDS,
} from '../../../src/provisioning/cloud-control/delete-false-not-found.js';
import { identifierParentsOf } from '../../../src/provisioning/cloud-control/identifier-parent.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';

const TASK = 'AWS::SSM::MaintenanceWindowTask';
const WINDOW = 'AWS::SSM::MaintenanceWindow';
const WINDOW_ID = 'mw-0123456789abcdef0';
const TASK_ID = `${WINDOW_ID}|11111111-2222-3333-4444-555555555555`;

type ParentRead = 'gone' | 'present' | 'denied';

const named = (name: string): Error => Object.assign(new Error(name), { name });

/** Reads of anything but the parent succeed; the delete is always answered NotFound. */
function wire(parentType: string, parent: ParentRead, deleteMessage: string): void {
  send.mockImplementation((cmd: { constructor: { name: string }; input: { TypeName?: string } }) => {
    switch (cmd.constructor.name) {
      case 'DeleteResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'FAILED', ErrorCode: 'NotFound', StatusMessage: deleteMessage },
        });
      case 'GetResourceCommand':
        if (cmd.input.TypeName === parentType && parent !== 'present') {
          return Promise.reject(named(parent === 'gone' ? 'ResourceNotFoundException' : 'AccessDeniedException'));
        }
        return Promise.resolve({ ResourceDescription: { Properties: '{"A":"b"}' } });
      default:
        return Promise.resolve({});
    }
  });
}
const sent = (command: string) => send.mock.calls.filter((c) => c[0].constructor.name === command);

let provider: CloudControlProvider;
beforeEach(() => {
  send.mockReset();
  provider = new CloudControlProvider();
  vi.spyOn(provider as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue(undefined);
});

describe('a maintenance window task whose window was deleted by hand', () => {
  const del = (logicalId = 'Task') =>
    provider.delete(logicalId, TASK_ID, TASK, {}, { expectedRegion: 'us-east-1' });
  const windowGone = `Maintenance window ${WINDOW_ID} does not exist (Service: Ssm, Status Code: 400)`;

  it('is deleted after one delete, though its own read still answers', async () => {
    wire(WINDOW, 'gone', windowGone);
    await expect(del()).resolves.toBeUndefined();
    expect(sent('DeleteResourceCommand')).toHaveLength(1);
    expect(sent('GetResourceCommand').map((c) => [c[0].input.TypeName, c[0].input.Identifier])).toEqual([
      [TASK, TASK_ID],
      [WINDOW, WINDOW_ID],
    ]);
  });

  it.each(['present', 'denied'] as const)('keeps its record while the window read is %s', async (parent) => {
    wire(WINDOW, parent, windowGone);
    await expect(del()).rejects.toThrow(/answered NotFound, but it still reads/);
    expect(sent('DeleteResourceCommand')).toHaveLength(FALSE_NOT_FOUND_RESENDS + 1);
  });

  it.each([
    ['names nothing', 'Not found (Service: Ssm)', 'Task'],
    ['names a longer id', `Maintenance window ${WINDOW_ID}ff does not exist`, 'Task'],
    ['names a dotted id', `Maintenance window ${WINDOW_ID}.v2 does not exist`, 'Task'],
    ['names a path below the id', `Maintenance window "${WINDOW_ID}/a" does not exist`, 'Task'],
    ['names a path ending in the id', `Maintenance window "/a/${WINDOW_ID}" does not exist`, 'Task'],
    ['names the id inside an ARN', `arn:aws:ssm:us-east-1::window:${WINDOW_ID} does not exist`, 'Task'],
    ['names the id before two dots', `Maintenance window ${WINDOW_ID}..v2 does not exist`, 'Task'],
    ['quotes the whole identifier', `Resource with identifier '${TASK_ID}' was not found.`, 'Task'],
    ['is about the task in the window', `Task ${TASK_ID.split('|')[1]} not in ${WINDOW_ID}`, 'Task'],
    ['has the task id in a path', `Task "x/${TASK_ID.split('|')[1]}" not in ${WINDOW_ID}`, 'Task'],
    ['names it only through the logical id', 'Not found (Service: Ssm)', WINDOW_ID],
  ])('keeps its record when the refusal %s', async (_label, message, logicalId) => {
    wire(WINDOW, 'gone', message);
    await expect(del(logicalId)).rejects.toThrow(/answered NotFound, but it still reads/);
    expect(sent('GetResourceCommand').every((c) => c[0].input.TypeName === TASK)).toBe(true);
  });
});

describe('the parent of an identifier', () => {
  it.each([
    ['AWS::SSM::MaintenanceWindowTask', [{ index: 0, parentType: 'AWS::SSM::MaintenanceWindow' }]],
    ['AWS::SSM::MaintenanceWindowTarget', [{ index: 0, parentType: 'AWS::SSM::MaintenanceWindow' }]],
    ['AWS::SES::ReceiptRule', [{ index: 1, parentType: 'AWS::SES::ReceiptRuleSet' }]],
    ['AWS::Cognito::UserPoolGroup', [{ index: 0, parentType: 'AWS::Cognito::UserPool' }]],
    ['AWS::Logs::LogStream', [{ index: 0, parentType: 'AWS::Logs::LogGroup' }]],
    ['AWS::CodeDeploy::DeploymentGroup', [{ index: 0, parentType: 'AWS::CodeDeploy::Application' }]],
    // The database read cannot say which catalog it looked in.
    ['AWS::Glue::Table', []],
    ['AWS::Glue::Partition', []],
    ['AWS::Glue::TableOptimizer', []],
    ['AWS::DataZone::DomainUnit', []],
    ['AWS::EC2::Host', []],
  ])('%s', (type, expected) => {
    expect(identifierParentsOf(type)).toEqual(expected);
  });

  it('is read by the segment it stands in, whatever its position', async () => {
    wire('AWS::SES::ReceiptRuleSet', 'gone', 'Rule set does not exist: my-set (Service: Ses)');
    await expect(
      provider.delete('Rule', 'my-rule|my-set', 'AWS::SES::ReceiptRule', {}, { expectedRegion: 'us-east-1' })
    ).resolves.toBeUndefined();
    expect(sent('GetResourceCommand').at(-1)![0].input).toEqual({
      TypeName: 'AWS::SES::ReceiptRuleSet',
      Identifier: 'my-set',
    });
  });
});

describe('every composite identifier that names a parent', () => {
  const children = [...PRIMARY_IDENTIFIER_SNAPSHOT.keys()].flatMap((type) =>
    identifierParentsOf(type).map((parent) => ({ type, ...parent }))
  );

  it('covers the population the registry gives', () => {
    expect(children.length).toBeGreaterThanOrEqual(152);
    expect(children).toContainEqual({ type: TASK, index: 0, parentType: WINDOW });
  });

  it('is never derived from a bare Id, Arn or Name', () => {
    for (const { type, index } of children) {
      const pointer = PRIMARY_IDENTIFIER_SNAPSHOT.get(type)![index]!;
      expect(pointer, type).not.toMatch(/^\/properties\/(Id|Arn|Name)$/);
    }
  });

  it.each(['gone', 'present', 'denied'] as const)('settles on the parent read: %s', async (parent) => {
    for (const { type, index, parentType } of children) {
      const segments = PRIMARY_IDENTIFIER_SNAPSHOT.get(type)!.map((_, i) => `seg-${i}`);
      wire(parentType, parent, '');
      const verdict = await confirmDeleteNotFound.call(
        provider,
        type,
        'Child',
        segments.join('|'),
        0,
        undefined,
        new CloudControlOperationFailedError(
          `DELETE failed for Child: 'seg-${index}' was not found`,
          type,
          'Child',
          undefined,
          'NotFound',
          'DELETE'
        )
      );
      expect(verdict, `${type} -> ${parentType}`).toBe(parent === 'gone' ? 'gone' : 'resend');
      expect(sent('GetResourceCommand').at(-1)![0].input, type).toEqual({
        TypeName: parentType,
        Identifier: `seg-${index}`,
      });
    }
  });
});
