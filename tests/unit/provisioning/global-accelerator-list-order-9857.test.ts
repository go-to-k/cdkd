import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import {
  markUnappliedSentKeys,
  unappliedMarkKeys,
} from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

// go-to-k/cdkd#9857: Global Accelerator answers both lists of an endpoint group in its own order.

const TYPE = 'AWS::GlobalAccelerator::EndpointGroup';
type Bag = Record<string, unknown>;

const port = (ListenerPort: number, EndpointPort: number) => ({ ListenerPort, EndpointPort });
// The template declares the member AWS otherwise fills in, which is go-to-k/cdkd#9815.
const endpoint = (EndpointId: string, Weight: number) => ({
  EndpointId,
  Weight,
  ClientIPPreservationEnabled: false,
});

/** The values and the orders measured on AWS. */
const LISTS = [
  {
    name: 'PortOverrides',
    sent: [port(443, 9443), port(80, 9080), port(8000, 9000)],
    shown: [port(8000, 9000), port(443, 9443), port(80, 9080)],
    changed: port(443, 9999),
    added: port(8001, 9001),
  },
  {
    name: 'EndpointConfigurations',
    sent: [endpoint('eipalloc-0acfae8e0e514bca8', 100), endpoint('eipalloc-08d77920645c080ea', 20)],
    shown: [endpoint('eipalloc-08d77920645c080ea', 20), endpoint('eipalloc-0acfae8e0e514bca8', 100)],
    changed: endpoint('eipalloc-0acfae8e0e514bca8', 90),
    added: endpoint('eipalloc-01df5b7510380905f', 1),
  },
];

const bag = (name: string, value: unknown): Bag => ({
  EndpointGroupRegion: 'us-east-1',
  [name]: value,
});
const drift = (recorded: Bag, live: Bag) =>
  calculateResourceDrift(recorded, live, { resourceType: TYPE }).map((change) => change.path);
const record = (properties: Bag, observedProperties: Bag): ResourceState => ({
  physicalId: 'arn:aws:globalaccelerator::123456789012:accelerator/a/listener/l/endpoint-group/g',
  resourceType: TYPE,
  provisionedBy: 'cc-api',
  properties,
  observedProperties,
});

describe('the lists of a Global Accelerator endpoint group are sets (go-to-k/cdkd#9857)', () => {
  describe.each(LISTS)('$name', ({ name, sent, shown, changed, added }) => {
    it('reads the measured reorder as no drift, in the revert check too', () => {
      expect(drift(bag(name, sent), bag(name, shown))).toEqual([]);
      expect(
        sentDiffPaths(
          bag(name, sent),
          bag(name, shown),
          [name],
          new CloudControlProvider(),
          TYPE,
          bag(name, sent)
        )
      ).toEqual([]);
    });

    it('still reports a changed, a removed and an added element', () => {
      const other = shown.filter(
        (item) => Object.values(item)[0] !== Object.values(changed)[0]
      );
      expect(other).toHaveLength(shown.length - 1);
      for (const live of [[...other, changed], other, [...shown, added]]) {
        expect(drift(bag(name, sent), bag(name, live))).toEqual([name]);
      }
    });

    it('takes the reordered read after the deploy that added the list as the sent value', async () => {
      const after = record(bag(name, sent), bag(name, shown));
      const before = { EndpointGroupRegion: 'us-east-1' };
      await markUnappliedSentKeys(
        { warn: () => {} },
        { provider: new CloudControlProvider() },
        'G',
        after,
        record(before, before),
        bag(name, shown)
      );
      expect(after.sentUnshownKeys).toBeUndefined();
    });

    it('settles a record an earlier cdkd marked, and keeps one whose value AWS lacks', async () => {
      const marked = (observed: unknown): ResourceState => ({
        ...record(bag(name, sent), bag(name, observed)),
        unsettledProperties: [name],
      });
      const provider = new CloudControlProvider();
      expect(await unappliedMarkKeys(marked(shown), provider)).toEqual([]);
      expect(await unappliedMarkKeys(marked([...shown.slice(1), changed]), provider)).toEqual([
        name,
      ]);
    });
  });
});
