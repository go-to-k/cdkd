import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, untag } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), untag: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-resource-groups-tagging-api', async (original) => ({
  ...(await original<object>()),
  ResourceGroupsTaggingAPIClient: class {
    middlewareStack = { addRelativeTo: () => undefined };
    send = untag;
    destroy = () => undefined;
  },
}));

const BOT = { Name: 'n', IdleSessionTTLInSeconds: 300 };

beforeEach(() => {
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { Name: {}, IdleSessionTTLInSeconds: {}, TestBotAliasTags: {}, Id: {}, Arn: {} },
      readOnlyProperties: ['/properties/Id', '/properties/Arn'],
      writeOnlyProperties: ['/properties/TestBotAliasTags'],
      primaryIdentifier: ['/properties/Id'],
    }),
  });
  cc.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name !== 'GetResourceCommand') throw new Error('sent an update');
    const Arn = 'arn:aws-us-gov:lex:eu-west-1:111111111111:bot/ID';
    return Promise.resolve({
      ResourceDescription: { Identifier: 'ID', Properties: JSON.stringify({ ...BOT, Id: 'ID', Arn }) },
    });
  });
  untag.mockResolvedValue({});
});

it('takes the tags off when nothing but the tag list was removed, which sends no patch (#9774)', async () => {
  const tags = { TestBotAliasTags: [{ Key: 'a', Value: '1' }] };
  await new CloudControlProvider().update('R', 'ID', 'AWS::Lex::Bot', BOT, { ...BOT, ...tags });
  expect(untag.mock.calls.map(([c]) => (c as { input: unknown }).input)).toEqual([
    {
      ResourceARNList: ['arn:aws-us-gov:lex:eu-west-1:111111111111:bot-alias/ID/TSTALIASID'],
      TagKeys: ['a'],
    },
  ]);
});
