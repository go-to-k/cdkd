/** Only the default (`--state-prefix` overrides it), so whole-bucket listings must not scope to it. */
export const DEFAULT_STATE_PREFIX = 'cdkd';

export const CUSTOM_RESOURCE_RESPONSE_PREFIX = 'custom-resource-responses';

/** No lifecycle rule may expire these: the signal URL must stay writable while the handle exists. */
export const WAIT_CONDITION_SIGNAL_PREFIX = 'wait-condition-signals';
