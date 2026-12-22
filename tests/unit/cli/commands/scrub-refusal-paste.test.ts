import { describe, expect, it } from 'vite-plus/test';
import { plaintextProducerCrossStackReadError } from '../../../../src/cli/commands/scrub.js';
import {
  PASTE_PAYLOADS,
  expectNothingRunsButTheDisplay,
  withPasteDir,
} from '../../utils/paste-harness.js';

function refusal(stackName: string, producerStack: string): string {
  return plaintextProducerCrossStackReadError(
    'Resources.Db.Properties',
    stackName,
    'Fn::ImportValue',
    'MasterUserPassword',
    producerStack,
    'Shared-DbSecret',
    { kind: 'declared', via: [] },
    new Map()
  ).message;
}

describe('the scrub producer-plaintext refusal names no shell-active stack (go-to-k/cdkd#4205)', () => {
  it('holes a payload consumer or producer name in its commands, and no pasted span runs', () => {
    expect(refusal('Consumer', 'Producer').split('\n').slice(-2)).toEqual([
      'Scrub with: cdkd scrub Producer',
      'Then re-run: cdkd scrub Consumer',
    ]);
    const messages: Array<[string, string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      const asConsumer = refusal(value, 'Producer');
      expect(asConsumer.split('\n').slice(-2), label).toEqual([
        'Scrub with: cdkd scrub Producer',
        "Then re-run: cdkd scrub '<stack>'",
      ]);
      const asProducer = refusal('Consumer', value);
      expect(asProducer.split('\n').slice(-2), label).toEqual([
        "Scrub with: cdkd scrub '<stack>'",
        'Then re-run: cdkd scrub Consumer',
      ]);
      messages.push([`${label} consumer`, value, asConsumer], [`${label} producer`, value, asProducer]);
    }
    withPasteDir((dir) => {
      // Under OPERATOR_FLIP a displayed value holding `'` still runs (known display residual),
      // hence `ButTheDisplay`.
      for (const [label, value, message] of messages) expectNothingRunsButTheDisplay(message, dir, value, label);
    });
  }, 120_000);
});
