import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import { CC_READ_MASKED_MEMBERS } from '../../../src/provisioning/cloud-control/read-masked-members.js';
import { writeOnlyKeysKeptWhenOmittedTable } from '../../../src/provisioning/write-only-properties.js';
import { UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

setAwsClients(new AwsClients({ region: 'us-east-1' }));
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

describe('CC_READ_MASKED_MEMBERS rows are Cloud Control-only types (go-to-k/cdkd#8506)', () => {
  it('the registry serves SDK providers (premise)', () => {
    expect(registry.getRegisteredTypes()).toContain('AWS::S3::Bucket');
  });
  for (const [type, rows] of CC_READ_MASKED_MEMBERS) {
    it(`${type} has no SDK provider`, () => {
      expect(registry.getRegisteredTypes()).not.toContain(type);
    });
    it(`${type}: no masked key is kept-when-omitted or holds an unreadable create-only path`, () => {
      const keys = new Set(rows.map((row) => row.path[0]!));
      const kept = writeOnlyKeysKeptWhenOmittedTable().get(type);
      expect([...keys].filter((key) => kept?.row.has(key) === true)).toEqual([]);
      const unreadable = UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
      expect(unreadable.filter((path) => keys.has(path[0]!))).toEqual([]);
    });
  }
});
