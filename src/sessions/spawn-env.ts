/**
 * The environment a spawned agent process receives — an allow-list, not a strip-list.
 *
 * The Agent SDK's `env` option replaces the subprocess environment rather than merging it, and when
 * omitted the subprocess inherits `process.env` whole. So the default posture is full inheritance,
 * and the only way to hold a boundary is to state what crosses it. A strip-list can only ever remove
 * what someone thought of; this one is "absent unless declared".
 *
 * The failures this prevents are all silent, which is why the set is pinned key-by-key rather than
 * eyeballed. Three are recorded, and two have been observed in a live host:
 *   - `CLAUDE_CODE_CHILD_SESSION` inherited: the CLI treats the spawn as a nested session and never
 *     persists its transcript, while the Stop path still reports the path it never wrote.
 *   - `CLAUDE_EFFORT` inherited: the host's own effort silently becomes every spawn's effort.
 *   - a host secret inherited: every subprocess the agent runs authenticates as the host.
 *
 * How the declared set was derived — read this before adding or removing a key.
 * Not copied from any single product's list. A list derived from a capture of one product's
 * machines declares that product's own service-discovery variables; carrying those here is how a
 * general-purpose package quietly becomes a single-product one. The test that gates this file runs
 * a closed diff over two corpora — a live host capture and a production capture from a different
 * machine — and every key in either is declared or carries a written reason for being dropped. Two
 * corpora rather than one because a single capture under-includes whatever that box happens to
 * lack: proxy variables, `XDG_`, `LC_`. Do not tidy them into one.
 *
 * Product-specific names are not declared here. They come back through `extraAllowedKeys`, which the
 * embedder states for its own deployment — `USERPROFILE` is a primitive, a dashboard endpoint URL
 * is somebody's product.
 *
 * The standing posture, because it decides every close call: over-inclusion is recoverable and
 * visible; under-inclusion breaks agents in ways that read as model failures many sessions later.
 * So a key is declared unless there is a positive reason to drop it — it carries a credential, it is
 * another process's handle, it is one product's configuration, or it actively lies to the child
 * about what it is.
 */

/** Any environment-shaped map. Deliberately not `NodeJS.ProcessEnv` — nothing here needs a runtime. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * The keys a controller may not set or re-admit by either of its two lanes (`extraEnv`,
 * `extraAllowedKeys`), whatever this host's operator declared: each of them changes what the agent
 * process IS rather than what it sees. Where its binaries come from, what Node loads before any code
 * runs, whether TLS is verified and which certificates it trusts, which server the model call goes to
 * and as whom, and which proxy carries its traffic.
 *
 * Two screens stand between a controller and the spawn environment. The first is the operator's
 * declaration (`PeriscopeHostOptions.controllerEnvKeys`; the binary reads
 * `PERISCOPE_CONTROLLER_ENV_KEYS`): a key reaches the spawn by a controller's lane only when it is
 * declared, and nothing is declared by default. This is the second, and no declaration opens it.
 *
 * An entry is an exact name, or a pattern in which `*` stands for any run of characters. The agent
 * CLI's routing and identity variables are families that grow, and a list of names misses the next
 * one, so each family is one pattern: every name the bundled CLI's own strings carry under
 * `ANTHROPIC_`, `CLAUDE_CODE_USE_`, `CLAUDE_CODE_SKIP_..._AUTH`, `CLAUDE_CODE_CLIENT_`, `SSL_CERT_` and
 * `_PROXY` is covered, and so is the next one it adds. Matched by upper-cased name, as Windows matches.
 * Codex's are exact names: its home and state databases, its local-model route, its model route and
 * identity, and the certificate authority it trusts. Qwen Code's own are one family (`QWEN_*`), and so
 * are pi's (`PI_*`); the routes each reads beside them are families where a provider's names grow and
 * exact names where they do not.
 *
 * It screens the controller's lanes only. What a spawn inherits from this host's own environment is
 * the allow-list's business below, so a proxy or a certificate directory the operator set still
 * reaches every spawn. An embedder that wants a different floor passes one
 * (`PeriscopeHostOptions.extraEnvFloor`); the binary never widens it.
 */
export const EXTRA_ENV_FLOOR: readonly string[] = [
  'PATH',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  // The agent CLI's session-service credentials and the remote route it dials a session over: who it
  // signs in as, and where its turns go.
  'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
  'CLAUDE_BG_SESSION_CREDENTIAL',
  'CLAUDE_CODE_REMOTE_SDK_URL',
  // The agent CLI's switch that lets its dangerous `rm` commands run without a prompt in bypass mode.
  'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS',
  // Its switches that each turn off one check it guards a deletion or a command with: the prompt for an
  // `rm` whose target is a command's output, for one inside an inline script, for one on a mounted drive;
  // the refusal of a `cmd` deletion run through PowerShell; and the prompt for a command an allow rule
  // covers that reads an exported variable.
  'CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT',
  'CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT',
  'CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT',
  'CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY',
  'CLAUDE_CODE_DISABLE_EXPORTED_VARIABLE_PROMPT',
  // Its switches that answer a workspace trust check with yes, or turn one off.
  'CLAUDE_CODE_SANDBOXED',
  'CLAUDE_BG_WORKSPACE_TRUSTED',
  'CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK',
  // The permission rules, allows among them, it takes for a background session from its environment.
  'CLAUDE_BG_SESSION_PERMISSION_RULES',
  // The file it reads an administrator's managed settings from, permission rules among them.
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  // The switch that reads the plugins of the folder it was launched in as trusted.
  'CLAUDE_CODE_LAUNCH_FOLDER_PLUGINS_TRUSTED',
  // Its other credentials, each a token, a key or a file or descriptor one is read from: who the agent, its
  // tools and its companion services sign in as.
  'CLAUDE_API_KEY',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_SESSION_IDENTITY_TOKEN',
  'CLAUDE_CODE_GATEWAY_TOKEN',
  'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_ARTIFACTS_API_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SLACK_TAG_TOKEN',
  'CLAUDE_CODE_HFI_BEARER_TOKEN',
  'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN',
  'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR',
  'CLAUDE_BRIDGE_OAUTH_TOKEN',
  'CLAUDE_TRUSTED_DEVICE_TOKEN',
  'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
  'MCP_CLIENT_SECRET',
  // Where its own service calls go, beside the model route's family below; and where a Google credential may
  // be sent, with the switch that skips asking.
  'CLAUDE_CODE_API_BASE_URL',
  'CLAUDE_CODE_PROXY_URL',
  'CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS',
  'CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK',
  // Its home, where its sign-in, its settings and its session records live: another one is another
  // operator's settings, and none of the protected set.
  'CLAUDE_CONFIG_DIR',
  // What runs every shell command it runs, and before or around it: the shell itself, a prefix on the command
  // line, a file sourced ahead of each one, and the file a non-interactive bash reads at its start. The gate
  // reads the command, never what these put in its place or beside it.
  'CLAUDE_CODE_SHELL',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CODE_SHELL_PREFIX',
  'CLAUDE_ENV_FILE',
  'BASH_ENV',
  // The model route and the identity it uses: the endpoint, its token and headers, its socket, every
  // provider's base URL, region and project.
  'ANTHROPIC_*',
  // The provider switches: Bedrock, Vertex, Foundry, the gateway and the rest.
  'CLAUDE_CODE_USE_*',
  // The switches that skip a provider's own authentication.
  'CLAUDE_CODE_SKIP_*_AUTH',
  // The client certificate, its key and its passphrase.
  'CLAUDE_CODE_CLIENT_*',
  // The certificate authority file and directory.
  'SSL_CERT_*',
  // Every proxy, in either spelling.
  '*_PROXY',
  // Codex's home and its state databases: where its sign-in, its trust records and its config live.
  'CODEX_HOME',
  'CODEX_SQLITE_HOME',
  // Codex's local-model route.
  'CODEX_OSS_BASE_URL',
  'CODEX_OSS_PORT',
  // Codex's model route and the identity it uses.
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_ACCESS_TOKEN',
  // The certificate authority Codex trusts.
  'CODEX_CA_CERTIFICATE',
  // The key a Codex session's model endpoint is reached with: this host sets it, from its operator's
  // endpoint, and nothing else may.
  'PERISCOPE_CODEX_ENDPOINT_KEY',
  // Where a runtime's hook asks this host for each decision, the session's token for asking, and how
  // long it waits: this host sets them per session, and a controller that could place them could point
  // the hook somewhere else.
  'PERISCOPE_HOOK_CHANNEL',
  'PERISCOPE_HOOK_TOKEN',
  'PERISCOPE_HOOK_DEADLINE_MS',
  // Where a session's own worktree of each further repository is: this host sets it per session, and a
  // controller that could place it could point a session's writes at another tree.
  'PERISCOPE_WORKTREE_*',
  // Qwen Code's own variables: its home and runtime directory, the settings files it reads, whether it
  // restarts itself, whether it drops every permission rule, its sign-in, its model and its prompt files.
  'QWEN_*',
  // The model routes and identities Qwen Code reads beside OpenAI's and Anthropic's above: the model an
  // OpenAI-compatible route names, Gemini's, Vertex's and Google's, DashScope's, Bailian's and
  // OpenRouter's.
  'OPENAI_MODEL',
  'GEMINI_*',
  'GOOGLE_API_KEY',
  'GOOGLE_MODEL',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'DASHSCOPE_*',
  'BAILIAN_*',
  'OPENROUTER_API_KEY',
  // pi's own variables: its agent home and sessions store, its package directory, whether it reaches
  // the network at start, its telemetry and the rest of its process settings.
  'PI_*',
  // The file the extension this host loads into pi reads its channel and its token from: this host sets
  // it per session, and a controller that could place it could point the extension somewhere else.
  'PERISCOPE_PI_EXTENSION_CONFIG',
  // The model routes and identities pi reads beside those above, as its provider list names them:
  // exact names where a provider has one or two, a family where a provider's names grow.
  'ANT_LING_API_KEY',
  'DEEPSEEK_API_KEY',
  'NVIDIA_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'CEREBRAS_API_KEY',
  'XAI_API_KEY',
  'AI_GATEWAY_API_KEY',
  'OPENCODE_API_KEY',
  'RADIUS_API_KEY',
  'TYPESAFE_API_KEY',
  'HF_TOKEN',
  'FIREWORKS_API_KEY',
  'TOGETHER_API_KEY',
  'BASETEN_API_KEY',
  'KIMI_API_KEY',
  'META_API_KEY',
  'MOONSHOT_API_KEY',
  'GOOGLE_CLOUD_API_KEY',
  'GCLOUD_PROJECT',
  'ZAI_*',
  'MINIMAX_*',
  'XIAOMI_*',
  'AZURE_OPENAI_*',
  'AWS_*',
  'CLOUDFLARE_*',
  // Copilot's own variables: its home, the runtime it would start in place of the pinned one, its
  // sign-in, its model route and the rest of its process settings.
  'COPILOT_*',
  // opencode's own variables: its configuration and where it is read from, its database, its feature flags
  // (which turn on tools that never ask), the program its terminals run through, its keys and the rest of
  // its process settings. This host sets the ones it means for each session.
  'OPENCODE_*',
];

/**
 * Whether one floor entry covers a key: an exact name, or a pattern in which each `*` stands for any
 * run of characters (`ANTHROPIC_*`, `*_PROXY`, `CLAUDE_CODE_SKIP_*_AUTH`). Compared upper-cased.
 */
export function envFloorEntryCovers(entry: string, key: string): boolean {
  const parts = entry.toUpperCase().split('*');
  const upper = key.toUpperCase();
  if (parts.length === 1) return upper === parts[0];
  const pattern = parts.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`).test(upper);
}

/** The keys a floor covers, in the order given. */
export function envKeysBeneathFloor(
  keys: readonly string[],
  floor: readonly string[] = EXTRA_ENV_FLOOR,
): string[] {
  return keys.filter((key) => floor.some((entry) => envFloorEntryCovers(entry, key)));
}

/**
 * The keys a declaration does not name, in the order given. A declaration is a list of exact names,
 * compared upper-cased, so `HTTPS_PROXY` declared also admits `https_proxy`.
 */
export function envKeysUndeclared(keys: readonly string[], declared: readonly string[]): string[] {
  const named = new Set(declared.map((key) => key.toUpperCase()));
  return keys.filter((key) => !named.has(key.toUpperCase()));
}

export interface SpawnEnvPolicy {
  /**
   * Keys the embedder declares for its own deployment, on top of the general set.
   *
   * This is where a product's own variables belong. Matched case-insensitively like the rest, and
   * it cannot override a denied key — see `DENIED_PATTERNS`.
   */
  readonly extraAllowedKeys?: readonly string[];
  /**
   * Keys the embedder refuses even though they are declared. For a host that knows a name in the
   * general set is a secret on its machines.
   */
  readonly extraDeniedKeys?: readonly string[];
  /**
   * Literal values set on the spawn, applied after filtering.
   *
   * Setting a value is not the same act as inheriting one: a value stated here is a decision with an
   * author, and it overrides whatever the host env happened to hold. That asymmetry is deliberate —
   * a variable this package refuses to inherit can still be set, but only by naming it and its value.
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// The declared set.
// ---------------------------------------------------------------------------

const ALLOWED_EXACT = [
  // -- Home resolution. Load-bearing, and the group travels together or not at all.
  //    On Windows the key is USERPROFILE, not HOME: `os.homedir()` reads the USERPROFILE family,
  //    and `HOME` in a Windows child is a Git-Bash invention. Declaring HOME while omitting
  //    USERPROFILE leaves the CLI unable to find its ambient credentials file — every agent
  //    silently unauthenticated, presenting as a confused model rather than an error.
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'ALLUSERSPROFILE',
  'OneDrive',
  //    Belongs to the group above, not to the CLI knobs below: it is another spelling of "where are
  //    my credentials", so dropping it breaks ambient auth in exactly the same silent way.
  'CLAUDE_CONFIG_DIR',

  // -- Identity
  'USERNAME',
  'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE',
  'COMPUTERNAME',
  'USER',
  'LOGNAME',

  // -- Windows OS substrate
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'ProgramData',
  'PROGRAMFILES',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'COMMONPROGRAMFILES',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'PUBLIC',
  'DriverData',
  'OS',
  'NoDefaultCurrentDirectoryInExePath',
  'PROMPT',
  'PSModulePath',
  'SESSIONNAME',
  'LOGONSERVER',
  'NUMBER_OF_PROCESSORS',
  'ZES_ENABLE_SYSMAN',

  // -- POSIX substrate. Neither corpus is a POSIX capture, so these are declared from the
  //    Windows keys' POSIX twins rather than observed. Stated openly because it is the one place
  //    this set is designed rather than derived — and under-inclusion on a platform no corpus
  //    covers is the invisible direction.
  'TMPDIR',

  // -- Terminal + locale
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'COLORTERM',
  'COLOR',
  'LANG',
  'TZ',

  // -- Node / npm toolchain. `npm_config_*` rides the prefix list; `npm_package_*`,
  //    `npm_lifecycle_*` and `INIT_CWD` deliberately do not — they describe the host's own npm
  //    invocation and would tell a child it is the host package.
  'NODE',
  'npm_command',
  'npm_execpath',
  'npm_node_execpath',
  'NVM_HOME',
  'NVM_SYMLINK',
  'COREPACK_ENABLE_AUTO_PIN',

  // -- Shell, git and dev toolchain. EDITOR/GIT_EDITOR are declared because an agent running a git
  //    command that opens an editor with none configured hangs instead of failing.
  'SHELL',
  'MSYSTEM',
  'EXEPATH',
  'PLINK_PROTOCOL',
  'SSL_CERT_DIR',
  'PWD',
  'SHLVL',
  'EDITOR',
  'GIT_EDITOR',
  'DOTNET_NOLOGO',
  'MSBUILDTERMINALLOGGER',
  'ChocolateyInstall',
  'ChocolateyLastPathUpdate',

  // -- Agent CLI knobs, exact names only. A `CLAUDE_` prefix would re-admit the stripped set below,
  //    above all the effort variable, and undo the whole point of this file.
  'CLAUDE_CODE_ENABLE_TELEMETRY',
] as const;

const ALLOWED_PREFIXES = [
  'NODE_', // NODE_ENV / NODE_NO_WARNINGS / NODE_OPTIONS / NODE_EXTRA_CA_CERTS
  'npm_config_', // a child running npm needs the host's cache and prefix resolution
  'PROCESSOR_', // PROCESSOR_ARCHITECTURE / _IDENTIFIER / _LEVEL / _REVISION
  'XDG_', // POSIX base directories
  'LC_', // locale category overrides
] as const;

// Matched as a suffix so one entry covers HTTP_PROXY / http_proxy / HTTPS_PROXY / ALL_PROXY /
// NO_PROXY, case-insensitively. A proxied host is exactly where under-inclusion is invisible on the
// machine that wrote the list and fatal on the machine that runs it.
const ALLOWED_SUFFIXES = ['_PROXY'] as const;

/**
 * Denied whatever else matches. Runs before every allow, including `extraAllowedKeys`, because a
 * key that is a credential does not stop being one because someone widened a prefix.
 */
const DENIED_PATTERNS: readonly RegExp[] = [
  // npm materialises every .npmrc key as an environment variable, so `npm_config_` genuinely
  // matches shapes like `npm_config_//registry.example.com/:_authToken`. A targeted deny rather
  // than a narrower prefix: a child running npm still needs the rest of its config resolution.
  /^npm_config_.*(:_authtoken|:_auth|:_password|:username|:email|_auth)$/i,
  // Disables certificate validation for every outbound request the child makes. A host may have a
  // local reason for it; a spawned agent inherits the reason's absence along with the value, and
  // the failure is a confidentiality one it cannot see. An embedder that means it states it as a
  // literal through `extraEnv`, where it has an author.
  /^NODE_TLS_REJECT_UNAUTHORIZED$/i,
];

/**
 * Stripped last and unconditionally — after the allow-list, after `extraEnv`, after everything.
 *
 * Deliberately redundant with "absent unless declared": this survives a widened declared set, a
 * `CLAUDE_`-shaped prefix added in haste, and an embedder that sets one of these by hand. The class
 * is the running host's own session fingerprint, and a spawned agent is a top-level session, not a
 * continuation of whoever launched the host.
 */
const HOST_SESSION_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING',
  'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
  'CLAUDE_CODE_ENABLE_TASKS',
  'MCP_CONNECTION_NONBLOCKING',
  'AI_AGENT',
  // The host's own thinking budget, same class as the effort variable: an inherited value silently
  // becomes every spawn's budget. A deliberate one arrives through the SDK options, which have an
  // author and a type.
  'MAX_THINKING_TOKENS',
] as const;

// ---------------------------------------------------------------------------
// Matching.
// ---------------------------------------------------------------------------

// Matching is case-insensitive. Windows environment names are case-insensitive and Node preserves
// the OS's own casing verbatim — `ProgramData`, `CommonProgramFiles(x86)`, `ChocolateyInstall` — so
// a case-sensitive set silently drops real keys. On POSIX this only over-includes (a lowercase twin
// of a declared name), which is the recoverable direction, and it is how `http_proxy` is covered by
// the same entry as `HTTPS_PROXY`.
const ALLOWED_EXACT_UPPER = new Set<string>(ALLOWED_EXACT.map((key) => key.toUpperCase()));
const ALLOWED_PREFIXES_UPPER = ALLOWED_PREFIXES.map((prefix) => prefix.toUpperCase());
const ALLOWED_SUFFIXES_UPPER = ALLOWED_SUFFIXES.map((suffix) => suffix.toUpperCase());
const HOST_SESSION_MARKERS_UPPER = new Set<string>(HOST_SESSION_MARKERS.map((key) => key.toUpperCase()));

/** Every key this package declares for a spawned agent, in declaration order. For the pin. */
export const DECLARED_EXACT_KEYS: readonly string[] = ALLOWED_EXACT;
export const DECLARED_PREFIXES: readonly string[] = ALLOWED_PREFIXES;
export const DECLARED_SUFFIXES: readonly string[] = ALLOWED_SUFFIXES;
export const STRIPPED_HOST_SESSION_KEYS: readonly string[] = HOST_SESSION_MARKERS;

function isDenied(key: string, policy: SpawnEnvPolicy): boolean {
  if (DENIED_PATTERNS.some((pattern) => pattern.test(key))) return true;
  const upper = key.toUpperCase();
  return (policy.extraDeniedKeys ?? []).some((denied) => denied.toUpperCase() === upper);
}

/** Is this key declared for spawned agents? Exported so the gate test can drive it directly. */
export function isDeclaredSpawnEnvKey(key: string, policy: SpawnEnvPolicy = {}): boolean {
  if (isDenied(key, policy)) return false;

  const upper = key.toUpperCase();
  if ((policy.extraAllowedKeys ?? []).some((extra) => extra.toUpperCase() === upper)) return true;
  if (ALLOWED_EXACT_UPPER.has(upper)) return true;
  if (ALLOWED_PREFIXES_UPPER.some((prefix) => upper.startsWith(prefix))) return true;
  return ALLOWED_SUFFIXES_UPPER.some((suffix) => upper.endsWith(suffix));
}

const isProxyKey = (key: string): boolean =>
  ALLOWED_SUFFIXES_UPPER.some((suffix) => key.toUpperCase().endsWith(suffix));

/**
 * Strip `user:pass@` from a proxy URL, keeping the proxy reachable.
 *
 * The key stays declared and the credential leaves the value: proxy URLs routinely embed
 * credentials, so declaring the key was declaring a secret — but dropping the key breaks every
 * spawn behind a corporate proxy, which trades an availability failure for a confidentiality one.
 * A value that does not parse as a URL (`NO_PROXY` is a comma-separated host list) is returned
 * verbatim: a redaction must never corrupt a value it does not understand, because a mangled
 * no-proxy list silently changes which hosts bypass the proxy.
 */
export function redactProxyCredential(value: string): string {
  if (!value.includes('@')) return value;
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '') return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

/**
 * The environment for a spawned agent: the declared subset of `baseEnv`, then the policy's literals,
 * then the host's own literals, then the host-session strip.
 *
 * `hostEnv` is what this host sets itself for the session, from its operator's configuration (a
 * model endpoint's address, credential and model variables). It is applied after `policy.extraEnv`,
 * so a controller's literal never overrides it, and it never passes through the floor or the
 * declaration that screen a controller's lanes: those screens are about what a controller may set,
 * and these values have no controller as their author.
 *
 * The strip runs last on purpose. It is the one rule that cannot be widened away, so the property
 * "a spawned agent is never told it is a continuation of this process" holds no matter what a later
 * change does to the declared set or what an embedder or the host passes.
 *
 * Returns a fresh object every call and never mutates `baseEnv`.
 */
export function composeSpawnEnv(
  baseEnv: EnvSource,
  policy: SpawnEnvPolicy = {},
  hostEnv: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of Object.keys(baseEnv)) {
    if (!isDeclaredSpawnEnvKey(key, policy)) continue;
    const value = baseEnv[key];
    // An undeclared value and an empty one are different things, but neither is worth passing: the
    // SDK's env map allows `undefined` and the CLI would see the name with nothing behind it.
    if (value === undefined) continue;
    env[key] = isProxyKey(key) ? redactProxyCredential(value) : value;
  }

  for (const [key, value] of Object.entries(policy.extraEnv ?? {})) {
    env[key] = value;
  }

  for (const [key, value] of Object.entries(hostEnv)) {
    env[key] = value;
  }

  for (const key of Object.keys(env)) {
    if (HOST_SESSION_MARKERS_UPPER.has(key.toUpperCase())) delete env[key];
  }

  return env;
}
