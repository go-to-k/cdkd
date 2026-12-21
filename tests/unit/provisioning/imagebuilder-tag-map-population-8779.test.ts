import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: async () => ({ Schema: JSON.stringify({ writeOnlyProperties: [] }) }) },
  }),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: async (type: string) => CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [],
}));

// #8779: derive the candidates independently of the measured table. Image
// Builder's resource Tags can be empty. The other writable top-level tag
// maps must be measured before a new one can pass this test.
const shapes = JSON.parse(
  readFileSync(join(__dirname, '../../fixtures/cfn-registry-property-shapes.json'), 'utf8')
).types as Record<string, Record<string, string>>;
const cases = Object.entries(shapes).flatMap(([type, properties]) =>
  type.startsWith('AWS::ImageBuilder::')
    ? Object.entries(properties)
        .filter(
          ([key, shape]) =>
            shape === 'object' &&
            /^[^.]+Tags$/.test(key) &&
            !CREATE_ONLY_PATHS_SNAPSHOT.get(type)?.some(([first]) => first === key)
        )
        .map(([key]) => ({ type, key }))
    : []
);

it('finds the writable Image Builder tag maps independently of the empty-key rules', () => {
  expect(cases.length).toBeGreaterThanOrEqual(2);
});

describe.each(cases)('$type / $key', ({ type, key }) => {
  async function patch(
    live: Record<string, unknown>,
    previous: Record<string, unknown>,
    desired: Record<string, unknown>,
    replay: boolean
  ) {
    let sent: JsonPatchOp[] | undefined;
    send.mockReset().mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      }
      if (command instanceof UpdateResourceCommand) {
        sent = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        throw new Error('stop at UpdateResource');
      }
      throw new Error('unexpected command');
    });
    await expect(
      new CloudControlProvider().update('Example', 'example', type, desired, previous, {
        desiredFromAwsReadback: replay,
      })
    ).rejects.toThrow('stop at UpdateResource');
    expect(sent).toBeDefined();
    return sent!;
  }

  describe.each([false, true])('desiredFromAwsReadback=%s', (replay) => {
    for (const beside of [false, true]) {
      it.each([{}, { Project: 'keep' }, undefined])(
        'removes Description with tag change=' + beside + ', live=%j',
        async (tags) => {
          const base = { Name: 'example', Description: 'before' };
          const live = { ...base, ...(tags === undefined ? {} : { [key]: tags }) };
          const previous = replay ? live : base;
          const desired = {
            Name: base.Name,
            ...(replay && tags !== undefined ? { [key]: tags } : {}),
            ...(beside ? { Tags: { Audit: 'new' } } : {}),
          };
          const sent = await patch(live, previous, desired, replay);
          expect(sent).toContainEqual({ op: 'remove', path: '/Description' });
          expect(sent.filter((op) => op.path === '/Tags')).toEqual(
            beside ? [{ op: 'add', path: '/Tags', value: { Audit: 'new' } }] : []
          );
          expect(sent.filter((op) => op.path === '/' + key)).toEqual(
            tags && !Object.keys(tags).length ? [{ op: 'remove', path: '/' + key }] : []
          );
        }
      );
    }

    it('adds the first tag over an empty read-back map', async () => {
      const live = { Name: 'example', [key]: {} };
      const previous = replay ? live : { Name: 'example' };
      const desired = { Name: 'example', [key]: { Project: 'first' } };
      expect(await patch(live, previous, desired, replay)).toEqual([
        { op: 'add', path: '/' + key, value: desired[key] },
      ]);
    });

    it('sends a populated map when changing or restoring tags', async () => {
      const previous = { Name: 'example', [key]: { Project: 'before' } };
      const desired = { Name: 'example', [key]: { Project: 'restored' } };
      expect(await patch(previous, previous, desired, replay)).toEqual([
        { op: 'add', path: '/' + key, value: desired[key] },
      ]);
    });
  });
});
