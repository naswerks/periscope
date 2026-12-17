/**
 * The keys a host's configuration takes, and which of them a controller may set over the wire. Here,
 * importing nothing, so the wire subpath carries them: a controller that offers a runner's settings reads
 * the list from the package instead of typing it again. `host/config-file.ts` reads and writes them.
 */

/**
 * Every key the config file may carry: the environment variables the composition root reads, minus
 * `PERISCOPE_CONFIG_DIR`, which says where the file is and so cannot be read from it.
 */
export const CONFIG_KEYS = [
  'PERISCOPE_CONTROLLER_URL',
  'PERISCOPE_DECISION_URL',
  'PERISCOPE_HOST_ID',
  'PERISCOPE_WORKSPACE_ROOT',
  'PERISCOPE_REPOSITORY_ROOT',
  'PERISCOPE_REPOSITORY_ROOTS',
  'PERISCOPE_BRANCH_SCHEME',
  'PERISCOPE_WORKSPACE_KEY',
  'PERISCOPE_AGENT_HOME',
  'PERISCOPE_PLUGIN_DIRS',
  'PERISCOPE_CONTROLLER_ENV_KEYS',
  'PERISCOPE_MODEL_ENDPOINTS',
  'PERISCOPE_CODEX_BIN',
  'PERISCOPE_CODEX_HOME',
  'PERISCOPE_QWEN_BIN',
  'PERISCOPE_QWEN_HOME',
  'PERISCOPE_PI_BIN',
  'PERISCOPE_PI_HOME',
  'PERISCOPE_COPILOT_SDK',
  'PERISCOPE_COPILOT_HOME',
  'PERISCOPE_COPILOT_TOKEN_FILE',
  'PERISCOPE_OPENCODE_SDK',
  'PERISCOPE_OPENCODE_HOME',
  'PERISCOPE_AGENT_PROGRESS_SUMMARIES',
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

/**
 * The keys a controller may set over the wire (`host_configure`): where this machine's things are,
 * and where its control plane is. The two URLs and the agent home are written to the file and never
 * applied live: the host dials what it dialled and protects the agent home it started with until its
 * next start, and names the keys as pending in its answer and in every hello until then. Never the host id (a paired credential outranks it
 * anyway), the default workspace key (a start-up posture, screened at boot), the names a
 * controller may place in a spawn's environment (a controller able to write that list would declare
 * its own keys), or the file of model endpoints (a controller able to point it elsewhere would choose
 * the address and the credential a session's model calls use), or the Codex binary and its home, or
 * the Qwen Code CLI and its home, pi's, Copilot's SDK, its home and its token file, or opencode's SDK and its
 * home (a controller able to set any of them would choose the program a session runs and the sign-in or the
 * settings it runs with), or whether subagents write progress summaries (each is a model call the
 * operator pays for).
 */
export const WIRE_CONFIGURABLE_KEYS = [
  'PERISCOPE_WORKSPACE_ROOT',
  'PERISCOPE_REPOSITORY_ROOT',
  'PERISCOPE_REPOSITORY_ROOTS',
  'PERISCOPE_BRANCH_SCHEME',
  'PERISCOPE_AGENT_HOME',
  'PERISCOPE_PLUGIN_DIRS',
  'PERISCOPE_CONTROLLER_URL',
  'PERISCOPE_DECISION_URL',
] as const satisfies readonly ConfigKey[];

export type WireConfigurableKey = (typeof WIRE_CONFIGURABLE_KEYS)[number];
