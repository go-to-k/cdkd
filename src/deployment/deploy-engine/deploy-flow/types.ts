import type { DeployEngine } from '../../deploy-engine.js';

export type LoadedStateData = Awaited<ReturnType<DeployEngine['stateBackend']['getState']>>;
