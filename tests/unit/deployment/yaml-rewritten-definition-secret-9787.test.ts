import { describe, expect, it } from 'vite-plus/test';

import {
  maskRenderedDefinition,
  provenDefinitionHashOf,
} from '../../../src/deployment/secret-redaction/rendered-definition.js';
import { movedReadbackHarness, ROUTES, type Route } from './_moved-readback-harness.js';

const NAME = 'R';

/** Cloud Control reads the definition back as the JSON text AWS made of the YAML file. */
const yamlFile = (rendered: unknown): Route => ({
  ...ROUTES.sfnCc,
  render: ({ DefinitionS3Location: _location, DefinitionSubstitutions: _filled, ...rest }) => ({
    ...rest,
    DefinitionString: JSON.stringify(
      { StartAt: 'A', States: { A: { Type: 'Pass', Result: { t: rendered }, End: true } } },
      null,
      2
    ),
  }),
});

// Secret, and what AWS was measured to make of it where `${T}` stands unquoted.
const REWRITTEN: [string, unknown][] = [
  ['*Dummy1abc', 'Dummy1abc'],
  ['dummy-two #rest', 'dummy-two'],
  ['012345', 5349],
];

describe('a secret YAML rewrites in a definition Cloud Control reads back (#9787)', () => {
  it.each(REWRITTEN)('%s is not stored as %s', async (secret, rendered) => {
    const h = await movedReadbackHarness(yamlFile(rendered));
    await h.deploy(
      {
        DefinitionS3Location: { Bucket: 'b', Key: 'k.yaml' },
        DefinitionSubstitutions: { T: { Ref: 'Pw' } },
      },
      { extra: { Parameters: { Pw: { Type: 'String', NoEcho: true, Default: secret } } } }
    );
    const [state] = h.states.values();
    const observed = state!.resources[NAME]!.observedProperties!;
    expect(observed['DefinitionString']).toBe('***');
    expect(JSON.stringify([state, h.journal])).not.toContain(String(rendered));
  });

  it('keeps the definition readable when no substitution is a secret', async () => {
    const h = await movedReadbackHarness(yamlFile('plain'));
    await h.deploy({
      DefinitionS3Location: { Bucket: 'b', Key: 'k.yaml' },
      DefinitionSubstitutions: { T: '*plain' },
    });
    const [state] = h.states.values();
    expect(state!.resources[NAME]!.observedProperties!['DefinitionString']).toContain('"plain"');
  });

  it('keeps the rest readable when no text of a secret YAML cannot change is left', () => {
    const recorded = { DefinitionSubstitutions: { T: '{{resolve:secretsmanager:s}}' } };
    const held = '{"t":"{{resolve:secretsmanager:s}}"}';
    const of = (secret: string): unknown =>
      maskRenderedDefinition({ DefinitionString: held }, recorded, {
        isSecretReference: (token) => token.startsWith('{{resolve:secretsmanager:'),
        sent: { DefinitionSubstitutions: { T: secret } },
      }).bag['DefinitionString'];
    expect(of('sk_live-4242')).toBe(held);
    for (const changed of ['12345678', '0xdeadbeef', '0o17777777', 'true', 'ab #cd9988', '*ghijklmn', '1_000_000']) {
      expect(of(changed), changed).toBe('***');
    }
  });

  it('finds a secret whose characters the service escaped', () => {
    const { bag } = maskRenderedDefinition(
      { DefinitionString: String.raw`{"t":"key\/part\u003dghijkl"}` },
      { DefinitionSubstitutions: { T: '***' } },
      {
        isSecretReference: () => false,
        sent: { DefinitionSubstitutions: { T: 'key/part=ghijkl' } },
      }
    );
    expect(bag['DefinitionString']).toBe('***');
  });

  it.each([true, false])('masks what an earlier version stored as proven, as sent: %s', (isAsSent) => {
    const bag = { DefinitionString: '{"t":"Dummy1abc"}' };
    const properties = {
      DefinitionS3Location: { Bucket: 'b', Key: 'k.yaml' },
      DefinitionSubstitutions: { T: '{{resolve:secretsmanager:s}}' },
    };
    const maskedWith = (proof: string): unknown =>
      maskRenderedDefinition(bag, properties, {
        isSecretReference: (token) => token.startsWith('{{resolve:secretsmanager:'),
        proof,
        isStored: true,
      }).bag['DefinitionString'];
    expect(maskedWith(provenDefinitionHashOf(bag, isAsSent))).toBe('***');
    expect(maskedWith(provenDefinitionHashOf(bag, isAsSent, properties))).toBe(bag.DefinitionString);
  });
});
