import { describe, vi } from 'vite-plus/test';
import { describeWireCases } from './sdk-wire-harness.js';

// The client class the GameLift game server group provider builds
// (`sdk-wire-cases-gamelift.ts`), wrapped as in `sdk-wire-coverage.test.ts`.
const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-gamelift', (orig) => wrap(orig, 'GameLiftClient'));

import { CASES_GAMELIFT } from './sdk-wire-cases-gamelift.js';

describe('SDK wire coverage (GameLift game server group)', () => {
  describeWireCases(CASES_GAMELIFT);
});
