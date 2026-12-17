/**
 * go-to-k/cdkd#8506: every `CC_READ_MASKED_MEMBERS` row is a type cdkd routes
 * through Cloud Control alone. The readers' rules hang off the Cloud Control
 * provider (`getDriftUnknownPaths`, the update, the revert graft); a row on a
 * type an SDK provider serves would be read by that provider's hooks instead,
 * so such a row fails here until that provider declares the member too.
 */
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
    // `drift --revert` takes a masked key through the write-only names' filter
    // (`revertWriteOnlyResendNames`), which also drops a key kept when omitted
    // or holding an unreadable create-only path; such a drop would be refused
    // with the mask wording, so a row on such a key fails here first.
    it(`${type}: no masked key is kept-when-omitted or holds an unreadable create-only path`, () => {
      const keys = new Set(rows.map((row) => row.path[0]!));
      const kept = writeOnlyKeysKeptWhenOmittedTable().get(type);
      expect([...keys].filter((key) => kept?.row.has(key) === true)).toEqual([]);
      const unreadable = UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
      expect(unreadable.filter((path) => keys.has(path[0]!))).toEqual([]);
    });
  }
});
