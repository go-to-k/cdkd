/**
 * go-to-k/cdkd#8953: Customer Profiles answers the delete of an object type it
 * owns (`_order`) with "not found" while every read returns it, and only the
 * domain's delete removes it. CloudFormation takes that as deleted. Any other
 * NotFound over a resource still read keeps the #8713 check.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { BUILT_IN_OBJECT_TYPE_NAMES } from '../../../src/provisioning/cloud-control/customer-profiles-built-in-object-type.js';
import { FALSE_NOT_FOUND_RESENDS } from '../../../src/provisioning/cloud-control/delete-false-not-found.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

const TYPE = 'AWS::CustomerProfiles::ObjectType';
/** The handler's answer, as measured. */
const refusal = (name: string): string =>
  `Object type ${name} not found (Service: CustomerProfiles, Status Code: 404, Request ID: 8f02487c) (SDK Attempt Count: 1)`;

/** Measured 2026-12-22: the delete is refused as not found and the object type still reads. */
const MEASURED = ['_airBooking', '_airPreference', '_airSegment', '_asset', '_case', '_communicationRecord', '_contact', '_device', '_hotelPreference', '_hotelReservation', '_hotelStayRevenue', '_loyalty', '_loyaltyPromotion', '_loyaltyTransaction', '_order', '_webAnalytics'];

/** Every delete is answered NotFound with `message`; the resource always reads. */
function wire(message: string): void {
  send.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DeleteResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: { OperationStatus: 'FAILED', ErrorCode: 'NotFound', StatusMessage: message },
      });
    }
    return Promise.resolve({ ResourceDescription: { Properties: '{"Description":"d"}' } });
  });
}
const deletes = () => send.mock.calls.filter((c) => c[0].constructor.name === 'DeleteResourceCommand').length;

describe('a built-in Customer Profiles object type (#8953)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    send.mockReset();
    info.mockReset();
    provider = new CloudControlProvider();
    vi.spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(undefined);
  });
  const del = (id: string, type = TYPE) =>
    provider.delete('R', id, type, {}, { expectedRegion: 'us-east-1' }).then(
      () => 'gone' as const,
      (e: unknown) => e
    );

  it('names exactly the 16 measured built-in types', () => {
    expect([...BUILT_IN_OBJECT_TYPE_NAMES].sort()).toEqual([...MEASURED].sort());
  });

  it.each(MEASURED)('%s: one delete, then gone, and says where it stays', async (name) => {
    wire(refusal(name));
    expect(await del(`dom|${name}`)).toBe('gone');
    expect(deletes()).toBe(1);
    expect(info.mock.calls.flat().join('\n')).toMatch(
      new RegExp(`R: ${name} is built in .* until the domain is deleted`)
    );
  });

  it.each([
    ['a custom name', 'dom|Orders', refusal('Orders'), TYPE],
    ['a name with an underscore that was not measured', 'dom|_profile', refusal('_profile'), TYPE],
    ['the refusal of another object type', 'dom|_order', refusal('_case'), TYPE],
    ['a missing domain', 'dom|_order', 'Domain dom not found (Service: CustomerProfiles, Status Code: 404)', TYPE],
    ['a generic NotFound', 'dom|_order', `Resource of type '${TYPE}' was not found.`, TYPE],
    ['an id of another shape', '_order', refusal('_order'), TYPE],
    ['an id with a third part', 'dom|_order|x', refusal('_order'), TYPE],
    ['another type', 'dom|_order', refusal('_order'), 'AWS::CustomerProfiles::Integration'],
  ])('%s that still reads keeps its record', async (_label, id, message, type) => {
    wire(message);
    const error = await del(id, type);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(String((error as Error).message)).toMatch(/was not deleted and stays in the state/);
    expect(deletes()).toBe(FALSE_NOT_FOUND_RESENDS + 1);
  });
});
