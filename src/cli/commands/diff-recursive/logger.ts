import { getLogger, type ConsoleLogger } from '../../../utils/logger.js';

export const logger: ConsoleLogger = getLogger().child('DiffRecursive');
