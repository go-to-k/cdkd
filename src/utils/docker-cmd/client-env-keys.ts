/** Import from ../docker-cmd.js, not from here. */

/**
 * Add only vars a container client or its helpers use to load code, decide trust or connect; each
 * entry drops any same-named secret.
 */
export const DOCKER_CLIENT_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'SYSTEMDRIVE',
  'PSMODULEPATH',
  'PSEXECUTIONPOLICYPREFERENCE',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_DEFAULT_PLATFORM',
  'DOCKER_CUSTOM_HEADERS',
  'DOCKER_CONTENT_TRUST',
  'DOCKER_CONTENT_TRUST_SERVER',
  'DOCKER_HIDE_LEGACY_COMMANDS',
  'BUILDKIT_PROGRESS',
  'GLIBC_TUNABLES',
  'GCONV_PATH',
  'BASH_ENV',
  'SHELLOPTS',
  'PS4',
  // Exact names, not NODE_ / RUBY / PERL / PYTHON prefixes: those families include real secrets
  // (NODE_AUTH_TOKEN).
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONPYCACHEPREFIX',
  'PYTHONPLATLIBDIR',
  'PYTHONWARNINGS',
  'BROWSER',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTPLIB2_CA_CERTS',
  'SSLKEYLOGFILE',
  'GCE_METADATA_HOST',
  'GCE_METADATA_ROOT',
  'GCE_METADATA_IP',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_COMPILE_CACHE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'RUBYOPT',
  'RUBYLIB',
  'GEM_PATH',
  'GEM_HOME',
  'RUBYGEMS_GEMDEPS',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'OPENSSL_ENGINES',
  // SSH vars are listed exactly, not by SSH_ prefix, which would drop real secrets such as
  // SSH_PRIVATE_KEY.
  'SSH_AUTH_SOCK',
  'SSH_ASKPASS',
  'SSH_ASKPASS_REQUIRE',
  'SSH_SK_HELPER',
  'SSH_SK_PROVIDER',
  'SSH_PKCS11_HELPER',
  'SSH_AGENT_PID',
  'AWS_ENDPOINT_URL',
  'AWS_CA_BUNDLE',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_ROLE_ARN',
  'AWS_EC2_METADATA_SERVICE_ENDPOINT',
  'AWS_ECR_CACHE_DIR',
  'CONTAINER_HOST',
  'CONTAINER_CONNECTION',
  'CONTAINER_SSHKEY',
  'PODMAN_CONNECTIONS_CONF',
  'CONTAINER_PROXY',
  'CONTAINERS_SSH_CONF',
  'CONTAINERS_CONF',
  'CONTAINERS_CONF_OVERRIDE',
  'CONTAINERS_REGISTRIES_CONF',
  'CONTAINERS_REGISTRIES_CONF_OVERRIDE',
  'REGISTRIES_CONFIG_PATH',
  'CONTAINERS_STORAGE_CONF',
  'CONTAINERS_STORAGE_CONF_OVERRIDE',
  'CONTAINERS_POLICY_JSON',
  'STORAGE_OPTS',
  'CONTAINERS_HELPER_BINARY_DIR',
  'REGISTRY_AUTH_FILE',
  'DBUS_SESSION_BUS_ADDRESS',
  'NOTIFY_SOCKET',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'APPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'LOCALAPPDATA',
  'SSH',
  'CONTAINERD_ADDRESS',
  'CONTAINERD_NAMESPACE',
  'NERDCTL_TOML',
  'CNI_PATH',
  'NETCONFPATH',
  'ROOTLESSKIT_STATE_DIR',
  'NERDCTL_LOG_FILE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'GODEBUG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'ALL_PROXY',
]);

const DOCKER_CLIENT_ENV_KEYS_UPPER: ReadonlySet<string> = new Set(
  [...DOCKER_CLIENT_ENV_KEYS].map((k) => k.toUpperCase())
);

export const DOCKER_CLIENT_ENV_PREFIXES: readonly string[] = [
  'LD_',
  'DYLD_',
  'AWS_ENDPOINT_URL_',
  'CLOUDSDK_',
  'BASH_FUNC_',
];

/**
 * Stored upper-case. Exempt only realistic secret names harmless to the helper; an exact
 * DOCKER_CLIENT_ENV_KEYS member still wins.
 */
export const DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS: ReadonlySet<string> = new Set([
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
]);

/** Case-insensitive because Windows env lookups are. */
export function isDockerClientEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (DOCKER_CLIENT_ENV_KEYS_UPPER.has(upper)) return true;
  if (DOCKER_CLIENT_ENV_PREFIX_EXEMPTIONS.has(upper)) return false;
  return DOCKER_CLIENT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

const WELL_FORMED_ENV_KEY = /^[^=\0]+$/;

export function isMalformedEnvKey(key: string): boolean {
  return !WELL_FORMED_ENV_KEY.test(key);
}
