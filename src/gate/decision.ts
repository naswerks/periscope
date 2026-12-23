/**
 * What a decision about a tool call is, and how an unrecognised one is read.
 *
 * The shape is the SDK's `PermissionResult`, field for field. Not a shape of this package's own
 * that happens to mean the same thing: the host's own local gate returns the same type, and a
 * `canUseTool` implementation would return it directly, so a second spelling would need a
 * translation in the one place a translation buys nothing. The SDK's word wins, exactly.
 *
 * The SDK documentation page names `PermissionResultDeny`, which the shipped `sdk.d.ts` does not
 * declare (`grep -c PermissionResultDeny` returns 0). The docs page additionally states
 * `{allow: false, reason}`, which does not exist either. Anything written that way fails to
 * compile or, worse, type-widens.
 *
 * A decider returns `unknown`, deliberately. A decision arriving from a controller was never seen
 * by this build's compiler — it is a value off a wire, from a peer that may be newer than this host.
 * Typing the decider as returning a `Decision` would make the compiler assert a fact only the
 * runtime can establish, and the unknown-decision rule below exists precisely because that fact is
 * sometimes false. So the type says `unknown` and `readDecision` is the total function that narrows
 * it — the honesty is in the signature, not in a comment.
 */

/**
 * What a decision about one tool call says.
 *
 * `allow` may rewrite the call's arguments through `updatedInput`. The model is never told that
 * happened — observed on a real session — so a rewrite is invisible from the transcript's side.
 */
export type Decision =
  | { readonly behavior: 'allow'; readonly updatedInput?: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string; readonly interrupt?: boolean };

/**
 * What kind of thing a tool call does, whatever the runtime calls the tool: runs a command, reads,
 * writes or edits a file, calls an MCP server's tool, reaches the web, or anything else. A decider
 * can hold a policy per kind across runtimes; `toolName` still says exactly which tool it is.
 */
export const TOOL_KINDS = ['shell', 'file_read', 'file_write', 'file_edit', 'mcp', 'web', 'other'] as const;

export type ToolKind = (typeof TOOL_KINDS)[number];

/**
 * The grammar a shell call's command runs in: a POSIX shell, PowerShell, or `cmd.exe` (protocol 17).
 * A command read in the wrong grammar is read as different text from the one that runs. Qwen Code's
 * shell tool runs `cmd.exe` on Windows unless its environment names another shell, which is where
 * `cmd` comes from.
 */
export const SHELL_DIALECTS = ['posix', 'powershell', 'cmd'] as const;

export type ShellDialect = (typeof SHELL_DIALECTS)[number];

/**
 * One boundary rule the host's own gate found in a shell call, and the reading of the command it fired
 * under. `rule` is the rule's name as a refusal's detail opens with it (`git-push`, `gh-pr-merge`, …).
 */
export interface LocalFinding {
  readonly rule: string;
  readonly reading: ShellDialect;
}

/**
 * The most findings one decision request carries. Today's rules under every reading are eighteen; the
 * rest is room for a rule a newer host adds, because the request is not negotiated and an older controller
 * still reads it.
 */
export const MAX_LOCAL_FINDINGS = 32;

/** The longest rule name a finding carries. */
export const MAX_LOCAL_FINDING_RULE_LENGTH = 64;

/**
 * The skill whose own text runs the shell command a request asks about (protocol 22): a command the agent
 * runs while it loads the skill, before the model reads a word of it.
 */
export interface SkillCommand {
  /** The skill or command, as the agent names it. */
  readonly skill: string;
  /** Who started the load, in the agent's own word: `user`, `claude`, or `other`. */
  readonly invokedBy: string;
}

/** What a decider is asked about. Everything the hook knows, in this package's own terms. */
export interface DecisionRequest {
  readonly toolName: string;
  /**
   * The kind of call this is (protocol 15), read from `toolName` by the runtime's own map. A name the
   * map does not know is `other`, never left out. Absent from a host one release behind.
   */
  readonly toolKind?: ToolKind | null;
  /**
   * The grammar the command runs in (protocol 16), stated by the runtime that knows which shell runs
   * it. Present only when `toolKind` is `shell`. Absent from a host one release behind, and on any other
   * call. `cmd` is protocol 17's: a decider on a link at an earlier version is sent none for it.
   */
  readonly shellDialect?: ShellDialect | null;
  /** The runtime the session runs on (protocol 15). Absent from a host one release behind. */
  readonly runtime?: string | null;
  readonly toolUseId: string;
  readonly toolInput: unknown;
  /**
   * The agent's own session id, read off the hook input. Not the controller's handle.
   *
   * Read `sessionKey` below before using this to correlate anything. This value is minted by the
   * agent at `system/init`; every frame on the link is keyed by the controller's handle instead. So
   * a decision request identified only by this arrives naming an id the controller may never have
   * seen — a session that dies during start-up never mints one at all, and the first transitions of
   * every session carry `null` here. Correlating on it is a correlation that silently fails exactly
   * when the session is in trouble, which is when a decision matters most.
   */
  readonly sessionId: string;
  /**
   * The controller's handle — the same string every wire frame for this session is keyed by.
   *
   * This is the field to correlate on, and it exists because nothing else here could. The gate is
   * the second transport: it is an ordinary HTTP POST to a URL nothing on the wire announces, so the
   * body is the only place the two transports can be tied together. Without it a controller has to
   * build an agent-id index and answer non-2xx for any id it has not seen yet.
   *
   * The host supplies it; it is never read from the agent's input, because the agent has no idea
   * what its controller calls it.
   */
  readonly sessionKey: string;
  readonly cwd: string;
  /**
   * The subagent this call came from, or null on the main thread.
   *
   * `agent_id` is the field that distinguishes a subagent call — `agent_type` is also present on the
   * main thread of a session started with `--agent`, so branching on the type alone would read a
   * main-thread call as a subagent one.
   */
  readonly agentId: string | null;
  readonly agentType: string | null;
  /**
   * Every boundary rule the host's own gate found in this shell call, each with the reading of the
   * command it fired under, the rule the gate answered by first (protocol 21). Present only on a call the
   * gate found a boundary in and so asks about; absent otherwise, and from a host one release behind.
   *
   * What the host saw, never what it did: the call is asked about exactly as it would be without this, and
   * the decider's answer is the answer. The host sets it from its own gate alone, so a request handed to
   * the gate carrying one has it removed before anything is asked. An embedder's own gate finds none.
   */
  readonly localFindings?: readonly LocalFinding[];
  /**
   * Set when the command is a skill's own, run as the skill loads (protocol 22). `toolName`, `toolKind` and
   * `toolInput` are the shell tool's as for any call; `toolUseId` names this command and no call in the
   * transcript, because the model made none. Absent for a call the model made, and from a host one release
   * behind. A decider cannot rewrite such a command: an allow with an `updatedInput` keeps it from running.
   */
  readonly skillCommand?: SkillCommand;
  /**
   * True when the runtime's sandbox stopped the call, a command or a patch, and the runtime asks to run it
   * again without one (protocol 22). It is asked about afresh, whatever was answered for the first attempt, because that
   * answer was about a call the sandbox bounded. Absent otherwise, and from a host one release behind.
   */
  readonly outsideSandbox?: true;
}

/**
 * Answers one tool call. Returns `unknown` — see this file's header.
 *
 * The `signal` aborts when the surrounding turn is cancelled. A decider that reaches a controller
 * passes it through so a cancelled turn does not leave a request in flight.
 */
export type Decider = (request: DecisionRequest, signal: AbortSignal) => Promise<unknown>;

/**
 * A decision read from an untrusted value: either one this build understands, or the raw payload.
 *
 * The raw payload is preserved rather than discarded. A host that silently drops what it did not
 * understand makes a controller-side bug invisible on the only side that could have seen it — the
 * controller believes it answered, the tool is blocked, and nothing anywhere says why.
 */
export type DecisionReading =
  | { readonly recognised: true; readonly decision: Decision }
  | { readonly recognised: false; readonly raw: string };

/**
 * How much of an unrecognised payload is carried into the trace.
 *
 * Bounded because the value goes into a transition that is retained and may cross the wire, and an
 * unbounded field there is a way for a peer to fill this host's memory. Truncation is marked, so a
 * reader can tell a short payload from a clipped one.
 */
const RAW_PAYLOAD_LIMIT = 512;

/** The raw value as one line, bounded and marked. Never throws — a cyclic value is still evidence. */
export function describeRaw(raw: unknown): string {
  let text: string;
  try {
    text = raw === undefined ? 'undefined' : JSON.stringify(raw);
    if (text === undefined) text = String(raw);
  } catch {
    // A cyclic or otherwise unserialisable payload still tells the reader its type, which is more
    // than nothing and is the whole point of preserving it.
    text = `[unserialisable ${typeof raw}]`;
  }
  return text.length > RAW_PAYLOAD_LIMIT ? `${text.slice(0, RAW_PAYLOAD_LIMIT)}…[truncated]` : text;
}

/**
 * Read an untrusted value as a decision. Total: every input produces a reading.
 *
 * A value this build has never seen is never an allow. A controller running ahead of a host, a
 * decision tier added later, a rolled-back deploy — each produces a `behavior` this code does not
 * know, and the only safe reading of "I do not understand your answer" is that no answer was given.
 * Borrowed from the Agent Client Protocol's `RequestPermissionOutcome::Other`, whose rule is that an
 * agent which does not understand an outcome MUST NOT treat it as approval.
 *
 * It is refused here, by the gate, rather than at the transport. A strict codec could reject the
 * frame instead — but then the gate never runs, and the tool's fate depends on a parse error rather
 * than on a policy act with a receipt.
 */
export function readDecision(raw: unknown): DecisionReading {
  if (typeof raw !== 'object' || raw === null) return { recognised: false, raw: describeRaw(raw) };

  const candidate = raw as {
    behavior?: unknown;
    message?: unknown;
    updatedInput?: unknown;
    interrupt?: unknown;
  };

  if (candidate.behavior === 'allow') {
    const updatedInput = candidate.updatedInput;
    // An `allow` whose updatedInput is present but not an object is not an allow with the field
    // dropped: it is a decision this build cannot carry out, and carrying out the half it
    // understood would run the tool with arguments nobody approved.
    if (updatedInput === undefined) return { recognised: true, decision: { behavior: 'allow' } };
    if (typeof updatedInput !== 'object' || updatedInput === null || Array.isArray(updatedInput)) {
      return { recognised: false, raw: describeRaw(raw) };
    }
    return {
      recognised: true,
      decision: { behavior: 'allow', updatedInput: updatedInput as Record<string, unknown> },
    };
  }

  if (candidate.behavior === 'deny') {
    // `message` is required on a deny by the SDK's own type. A deny without one would reach the
    // model as a blocked call with no stated reason, which is the silent refusal this package
    // forbids everywhere else — so it is unrecognised rather than quietly given a default.
    if (typeof candidate.message !== 'string' || candidate.message.length === 0) {
      return { recognised: false, raw: describeRaw(raw) };
    }
    const interrupt = candidate.interrupt;
    if (interrupt !== undefined && typeof interrupt !== 'boolean')
      return { recognised: false, raw: describeRaw(raw) };
    return {
      recognised: true,
      decision: {
        behavior: 'deny',
        message: candidate.message,
        ...(interrupt === undefined ? {} : { interrupt }),
      },
    };
  }

  return { recognised: false, raw: describeRaw(raw) };
}
