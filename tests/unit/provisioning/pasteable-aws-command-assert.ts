import { expect } from 'vite-plus/test';

import { WITHHELD_AWS_COMMAND } from '../../../src/provisioning/replacement-protection-advice.js';

export const FORGED_QUOTE = "x'; touch /tmp/cdkd-3136; echo '";
export const FORGED_CTRL = 'x\u001b[2Jy';

export function expectWithheld(message: string, command: string): void {
  expect(message).toContain(WITHHELD_AWS_COMMAND);
  expect(message).not.toContain(command);
}
