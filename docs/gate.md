# The gate

The permission mechanism: `options.hooks.PreToolUse`, fail-closed on every path, an offline local
refusal ahead of it, and a hold that makes "who is waiting on a decision" answerable. How the gate
is composed onto a session is in [architecture.md](architecture.md); how a decision travels is in
[protocol.md](protocol.md).

The invariant is absolute: no answer, any error, any timeout, any outage, any unrecognised decision
means the tool does not run. Everything downstream is designed around trusting that sentence, and
the SDK's default falsifies it: a hook handler that throws is treated by the CLI as absent, not as
a denial, so under `bypassPermissions` a bug in the gate's own code would be an open door.

## Why `PreToolUse`, never `canUseTool`

The hook fires on every tool call, MCP tools and subagent-internal calls included, carrying
`agent_id` and `agent_type`. `canUseTool` is skipped whenever a settings-file allow rule,
`options.allowedTools` or `bypassPermissions` covers the call, and those are embedder-chosen
configurations, so a hold built on `canUseTool` silently does not fire on somebody else's setup.
`Decision` is shaped as the SDK's `PermissionResult` field for field and the decider is an injected
async function, so wiring the `canUseTool` durable-hold lane later is a wiring job, not a redesign.
The SDK ships no `PermissionResultDeny` type; the deny shape is
`{ behavior: 'deny'; message: string; interrupt?: boolean }`.

## Fail-closed, in layers

- Every handler path returns an explicit `permissionDecision: 'deny'` on error. That is the
  difference between fail-closed and fail-open, not defensive style.
- Every hook the gate decides through is registered `onFailure: 'block'`, so a failure no handler sees
  (an answer the CLI rejects, a callback it could not reach) blocks the call as well. The SDK ends the
  session at its start on a CLI that does not support it. No observing hook sets it: an observer that
  failed would stop the work it only watches.
- A recovery path must not use the thing that broke. `readRequest` is total and returns `null`
  rather than a filled-in default: an unnameable call is not an authorizable one, so it blocks. A
  catch that re-read the hook input would throw inside the catch when reading the input is what
  threw, and the handler would escape as absent.
- A negative control against this invariant must remove every defence, or write a case only the
  outer one can satisfy. Removing one redundant defence leaves the suite green and measures the
  redundancy, not the invariant. Validate such a control by which tests go red, never by how many.
- An allow returns no opinion unless `grantOnAllow` is set (below). Without it the gate only ever
  adds a refusal, and allow output exists solely to carry `updatedInput`.

## A skill's own shell commands

A skill's text can carry shell commands the agent runs as it loads the skill, before the model reads a
word of it. They are no tool call, so `PreToolUse` does not fire for them. `PreSkillShellCommand` does,
and the gate answers it with the same per-call decision: the local gate, the decider under the host's
deadline, the hold and one recorded outcome. The request is the shell call's, with `skillCommand` naming
the skill and who started its load, so a `git push` inside a skill is held exactly as one the model asks
for. The outcome is on the session's record under this hook, an allow included, because nothing else on the
record says such a command ran. Measured on Claude Code 2.1.357: with a `PreToolUse` hook that denied every call and no other, a
skill's command ran; asked through its own hook, a denied one did not, and neither did one whose hook
threw. `gate.live.test.ts` holds it.

The event can only keep a command from running. An allow adds nothing, so it is effective whatever
`grantOnAllow` says; an allow that rewrites the command is refused, because the event applies no rewrite.

## What an explicit allow skips

The Claude Code documentation states that deny and ask rules are evaluated regardless of a hook's
allow, and that an explicit allow skips only the permission mode, the allow rules and `canUseTool`
(<https://code.claude.com/docs/en/permissions#extend-permissions-with-hooks>). The operator's deny
and ask rules survive it.

The package's standing rule is that the runtime beats the documentation, so the claim is measured
by a probe in `gate.live.test.ts` (an operator deny rule is applied before any hook is asked). On
Claude Code 2.1.325 a deny rule is applied before the hook is asked at all. A rule that names the
whole tool (`Write`) takes the tool from the model: it is not in the tools the CLI offers, and no call
is made. A rule that names a path (`Edit(canary.txt)`) refuses the call, and `PreToolUse` never fires
for it. With a hook that allows every call, neither wrote the file, and with no rule the same hook's
allow did. So a call an operator's deny rule refuses never reaches the gate: the controller is asked
nothing about it, and sees the call and its error result on the stream. The probe's control is that
`Write` is the one tool the model calls; a run in which it called another, or none where a call was
due, measured nothing and is reported as skipped. Run it on a machine that is not itself an agent
session, where the enclosing session's tools cannot stand in for the denied one.

## `grantOnAllow`

`GateTimings.grantOnAllow` defaults to false, and leaving it there gives a gate that cannot say
yes. Saying nothing leaves the agent's own permission mode as the decider, and an embedder loading
no settings files (the package default, and the only posture under which this host can state what
an agent's permissions are) has left nobody who can grant. On a real session the gate allowed a
`Write`, the tool did not run, and the model was told it had requested a permission nobody had
granted, in a host with no user to grant anything. The flag does not weaken the gate; it makes the
decision the gate already took take effect, one call at a time.

- `PeriscopeHost` sets it to true. By its own default it loads no settings files, so nothing sits
  behind the gate a grant could override.
- Setting it with `settingSources` non-empty is refused by name, `permission-grant-shadows-settings`,
  before any process exists. Not because a grant is a bypass (deny and ask survive it), but because
  two mechanisms then answer the same question from different places with no stated precedence.
  The exception is `permissionMode: 'bypassPermissions'` (`isBypassMode`): under bypass the mode
  already allows everything the grant skips, so the grant changes nothing and there is no second
  authority to shadow. A hook deny survives every mode. Every other mode keeps the refusal, and the
  refusal reaches the controller as a `spawning` to `ended` transition ([protocol.md](protocol.md),
  the refused open).
- That refusal is incomplete on its own logic, and says so: managed policy settings and
  `~/.claude.json` load regardless of `settingSources`. An empty list is not proof that no operator
  rule is live.
- The residual an embedder hits: composing by hand and leaving the flag off yields a gate whose
  every approval silently fails to happen. The first such allow raises a `gate-cannot-grant` degrade
  if `onDegrade` is passed (`composeSession` wires it from `onRefusal`, so a `PeriscopeHost` embedder
  gets it); a hand-composer who passes neither gets silence. The doc comment on the field is the
  primary defence.

## The host's own gate

`localGate` (`src/gate/local.ts`) is consulted before the decider, and that ordering is the offline
property: with the controller unreachable a locally refused call is refused immediately instead of
after `DEFAULT_DECISION_TIMEOUT_MS` reported as an outage. It is synchronous and total by contract;
an asynchronous local policy would be a second place a decision can hang.

What refuses locally, and only locally: a write that lands outside every root the session may write in
(`path-escapes-root`, naming the roots; below), a read, a write or a search that reaches the protected set
(`credential-path-denied`), and a git invocation whose verb is not on the allow-list. A write or read
tool's input is checked at every path field it carries (`file_path`, `notebook_path`, `path`; `pathsFromToolInput`), each on its
own and the first refusal the answer, because a tool opens the field its own schema reads and the
pinned Copilot runtime was measured running a call that carried another beside it
(`copilot-local.test.ts`); an input with none is refused `path-input-missing`. Reads are not
jailed: a read goes anywhere the host's OS user can read except the protected set. A search (`Grep`,
`Glob`) is refused when its root (`path`, else the workspace) is at or beneath a protected path and
also when a protected path sits beneath its root. A path a read, a write, a patch or a search names is
placed before any of this reads it, where the operating system puts it for a tool running in the call's
directory (`src/gate/placement.ts`): under a call directory spelled the Windows way, a path with one
leading separator (`\Users\x`, `/Users/x`) starts at that directory's drive or share, and `C:name` on
the directory's own drive is beneath the directory; under any call directory `~`, `~/x` and `~\x` are
the home directory when one is known. Under any other call directory a backslash or a drive-shaped name
is the file name it is written as. A plain relative path is placed under the call's directory where the
gate is told to (`resolvesAgainstCallCwd`, `resolvesWritesAgainstCallCwd`): `PeriscopeHost` sets the
first for every runtime, Claude included, so a relative read or search is checked where the call runs
and never where the host process happens to be, and the second for the runtimes whose tools write
relative to where they run. Under Windows rules a form that maps to a drive path by its text is
mapped before it is checked: a device prefix (`\\?\C:\...`, `\\.\C:\...`) is the drive path after it,
and so is the NT namespace prefix (`\??\C:\...`, with backslashes), which Windows opens as that drive
path when a program hands it over unchanged and which Copilot's `view` and `create` were measured
opening on the pinned runtime (Node's own file calls do not);
`\\?\UNC\server\share\...` and `\??\UNC\server\share\...` are that share, and a share that names this machine's own drive
(`\\localhost\C$\...`, a loopback address, or a name in `LocalGateOptions.localNames`, which the host
fills with its host name and `COMPUTERNAME`) is that drive's path. Three forms cannot be placed and are
refused `path-unplaceable`: a drive-relative path on another drive, whose directory no call states;
another user's home (`~name/...`); and a device or volume form that maps to no drive path
(`\\?\Volume{...}\`, `\\.\PhysicalDrive0`, `\??\GLOBALROOT\...`). The protected set is compared with a Windows path whose
segments have lost what Windows ignores (trailing dots and spaces, a stream after a colon), and, for a
path with a segment shaped like a generated short name (`PROGRA~1`), also with the path as the file
system names it (`LocalGateOptions.realPath`; the host passes `canonicalPath`). A short name is never
refused for its shape, and the write limits stay textual: a short name cannot leave its own folder, so
a temp folder handed over in short form is written as before. A rooted path whose first segment is one
letter (`/c/Users/x`, `/cygdrive/c/Users/x`, `/proc/cygdrive/c/Users/x`) is compared with the protected
set in both its readings under Windows rules: the folder Windows reads, and the drive that letter names,
which is how a POSIX layer on Windows and the agent CLI's own tools read it; the write limits keep
Windows' reading. The shell scan reads the line three ways, and a protected path in any of them refuses:
as written, with no `.` or `..` resolved, so a path written literally is found wherever it stands and a
`..` elsewhere on the line (`cat ~/.ssh/id_rsa; ls /../..`) cannot hide it; word by word, each word's `.`
and `..` resolved within it alone (a word ends at a blank or a separator, operator or expansion mark
outside a quote), so a path that climbs to a protected one (`~/work/../.ssh/id_rsa`) is found and a `..`
in another word cannot reach it; and as one path resolved whole, so no line refused that way before is
let through. One command admitted before the three readings is refused now: a word that names a
protected path and then climbs out of it (`cat ~/.ssh/../work/x`), which names the path literally. The
shell scan matches a protected path written
literally, or, for one on a drive, from the root as a POSIX shell on Windows writes it (`/c/...`,
`/cygdrive/c/...`, `/mnt/c/...`), through `~`, `$HOME`, `${HOME}`, `$env:HOME`, `$env:USERPROFILE`, their braced `${env:...}`
spellings or `%USERPROFILE%`, or through a variable of the session's spawn environment whose value is
one absolute path (`$NAME`, `${NAME}`, `$env:NAME`, `${env:NAME}`, `%NAME%`; PowerShell's and `cmd`'s
names read without regard to case, a POSIX shell's exactly), and every protected-path comparison folds
case. The environment is the session's as far as the host knows it, read at each decision: what it
knows before anything spawns, the environment the registry composes, and the variables a runtime's
process adds as it starts (`LocalGateOptions.spawnEnv`, internal). Outside the scan: a path a command
builds at run time, a variable the command or the runtime sets itself (pi's `PI_SESSION_FILE`), a
variable read through a command (`$(printenv NAME)`) or an expansion operator (`${NAME:-...}`), a
list variable such as `PATH`, a recursive search of an ancestor, a path a shell completes only as it
runs the command (a wildcard, a brace list, a backslash a POSIX shell removes, a `$'...'` quote), and a
relative path after a change of directory on the same line (`cd ~ && cat .ssh/id_rsa`). A boundary-crossing shell shape
(`shell-boundary-command`: a push, a force, a remote change, a branch deletion, a hard reset, a merge
with `gh pr merge`, the completion of an Azure DevOps pull request with `az repos pr update --status
completed` or `--auto-complete`) is read from the parsed invocation — its program, its subcommand and its
option tokens, never a word inside a path — wherever the program runs: at a command position, behind a
launcher (`env`, `sudo`, `nohup`, `timeout`, `xargs` and the others `src/gate/shell.ts` names), as git's
dashed binary (`git-send-pack.exe`), through a Windows shim (`az.cmd`, `git.bat`), named inside another
program's words (`ssh host "git push"`, `ssh host "git -c user.name=x push"`), or as a command word an
expansion supplies when the line names its program: a substitution that prints the name
(`$(echo git) push`, `` `which git` push ``, `"$(command -v gh)" pr merge`) or a variable the line
assigned it to earlier (`G=git; $G push`, `export G=git && $G push`). That word is read as the named
program, by both layers, as the program written out is, and only once every other reading of the
command has flowed, so it adds a refusal where nothing else refuses and never changes the reason of one.
An expansion whose program the line does not name (`$DOCKER push`, `$1 push`, `"$@" push`,
`g$(echo it) push`) is not guessed and flows, and only a POSIX reading reads one: PowerShell takes a line
that starts with `$(…)` or `$G` for an expression, and cmd.exe expands neither. An option is read as the
program reads it: a quoted option name is the option (`az repos pr update --id 5 "--status" completed`),
every occurrence of a repeated option counts (`--status active --status completed`, where `az` keeps
the last), an option's value is its value (`git branch --sort -committerdate` sorts, and a deletion
cluster is made of `git branch`'s own short options), and `az`'s `--description` runs to the next word
that starts with `-` and holds no space once its quotes are removed (`--description "- fixed it"` is
prose). The git verb allow-list reads git where git is a command position's first word (the line's
start, after a separator, or after `do`, `then`, `else` or `elif`), behind a launcher, as a dashed
binary, through a shim, as a command word the line names, and behind leading assignments, and nowhere
else. A command that opens with `NAME=value` words is read twice, as written and from the program after
the assignments, which is what a POSIX shell runs, so `X=1 git worktree prune` refuses as
`git worktree prune` does and `GIT_INDEX_FILE=x git read-tree HEAD` flows; the first reading is kept, so
nothing that refused before can flow. Behind `!`, `if`, `while` or `until`, git is another word of that
command, and there and inside another program's words only the boundary rules read it, because the
allow-list there would refuse `rg git src` for naming git (what flows for that is listed under What is
deliberately not covered, below). A raw REST call that
merges (`gh api`, `az rest`) is not parsed. Such a shape is classified locally and
then escalated like any other call, because a controller may hold it for a person to answer; refusing
it in-process would make that answer impossible to give. With the controller unreachable it refuses at
the decision deadline.

The request such a call is escalated with carries what the gate found (`localFindings`):
every boundary rule that fired, not only the one the gate answers by, each with the reading it fired
under. `git reset --hard HEAD~1 && git push origin main` names `git-reset-hard` and `git-push`, and a
`PowerShell` command read both ways names each rule once per reading it fired in. The first is the rule
the gate's own answer names. A finding is observation, never an instruction:

- nothing the host does depends on it, the call is asked about exactly as it would be without it, and
  the decider's answer is the answer;
- the host sets it from its own gate alone, and removes one the request arrived with before anything is
  asked, so an agent cannot hand the decider a finding;
- a call the gate has no boundary in carries none, and a call the gate refuses locally is never asked
  about, so it carries none either.

An embedder's own gate yields no findings. They come from a gate `localGate()` built, which knows the
readings it made (`localFindingsOf` in `src/gate/local.ts`). A `LocalGate` written by an embedder is a
function this package cannot see inside, so the package cannot say which readings it made or which
rules it applied, and a request it escalates carries no `localFindings`. A gate an embedder writes
around the package's yields none either. The runtime gates this package ships that ask its gate through
a function of their own carry what it found: Qwen Code's, which refuses a tool its settings deny first;
opencode's, which reads each path a request names; and Copilot's, which reads a call both ways when its
request carries other arguments than its hook announced, and names what either reading found, the
hook's first, each rule and reading once (`wrappedLocalGate` in `src/gate/local.ts`).

- It adds refusals and never removes one. No opinion returns `null` and the surrounding gate asks
  whoever it was going to ask. A locally-decided refusal is `refusal/<reason>`, and the fix for one
  lives with the embedder's policy.
- A throwing local gate refuses; it must not fall through (`askLocalGate` in `src/gate/call-decision.ts`).
- The vocabulary is owned locally, never received. The wire carries no policy in either direction;
  the embedder chooses tool families and protected paths at construction.
- **Where a session may write.** A file-writing call is admitted inside any of the session's roots, and
  the protected set is checked first, so a credential under a root still refuses. The roots are its own
  directory (`LocalGateOptions.workspaceRoot`) and the further roots the host hands the gate
  (`writeRoots`): the temp folder this host's environment names (`TEMP`, then `TMP`, on Windows; `TMPDIR`,
  else `/tmp`, elsewhere), read once at the open, with its real path beside when it is spelled otherwise
  (a short name, a link); and its own worktree of each further repository it named
  (`session_new.additionalRepositories`). A temp folder a controller places in the session's environment
  is never a root: the session runs with it, and a write there refuses unless another root covers it.
  Claude is handed no further root as a directory of its own (see `SECURITY.md`); Codex's sandbox is
  handed each further worktree, and on Windows the temp folder, because its `workspace-write` admits a
  temp folder only through `TMPDIR`. On Windows with neither variable named there is no temp root:
  the system's fallback is the user's profile. A temp folder is no root when it would cover the home
  directory, a protected path, a workspace or a served repository's checkout, or sit inside a workspace or
  a checkout (`src/host/write-roots.ts`), because a planted hook or setting there runs code in the owner's
  next session. Never a root: the operator's checkout of any served repository, another key's worktree, a
  home configuration. The temp folder is shared by every session on the machine; the protected set is what
  keeps credentials out of it. A refusal with one root reads as it always did; with more it names each.
  Reads, searches and a relative path's placement still use the session's directory alone.
- **The local git the allow-list admits, and where the line sits.** Reads, local-only writes and
  download-only network, organised around publishing: `read-tree` and `checkout-index` (a baseline tree
  built into an index and a folder of the caller's choosing), `show-ref`, `clone` (a new repository, sending
  nothing), `archive` of a local tree, and `worktree add` beside `worktree list`. Still refused: `archive`
  with `--remote` or `--exec` in any abbreviation git accepts (it asks another repository's server, and
  names what that server runs), every other `worktree` subcommand (`prune`, `remove`, `move` and `lock`
  change or delete a tree another session may be using), every `config` write (it lands in the shared
  `.git/config`, where `core.hooksPath` or `core.sshCommand` runs code in every worktree), and `send-pack`
  with the rest of the publishing plumbing.
- Optional in the type, supplied by default by `PeriscopeHost`: writes jailed to the session's own
  roots (above), with `credentialPaths(env, { agentHome, modelEndpointFiles, codexHome, qwenHome, piHome, copilotHome, copilotSdk, copilotTokenFile, opencodeHome, opencodeSdk })` as the protected set and the home directory
  the shell scan expands from `homeDirectory(env)`, and the session's spawn environment its path
  variables are read from. That set, stated once (`src/host/paths.ts`): the
  host's own config directory (`PERISCOPE_CONFIG_DIR` or `~/.periscope`, which holds the token
  cache, the paired credential and the config file); the agent CLI's token cache and configuration
  file (`.credentials.json` and `.claude.json`) in `~/.claude`, in `CLAUDE_CONFIG_DIR` when set and
  in the effective agent home, plus `~/.claude.json`; and `~/.aws`, `~/.config/gcloud`, `~/.azure`,
  `~/.ssh`; the model endpoints file (`PERISCOPE_MODEL_ENDPOINTS`) with every credential file it
  names; Codex's sign-in files (`auth.json` and `.credentials.json`) in the runner's Codex home
  (`PERISCOPE_CODEX_HOME`) and in `~/.codex`; and, in the runner's Codex home, the files that make
  periscope's hook the gate there (`hooks.json`, the `hooks` directory and `config.toml`, which records
  the hook's trust); Qwen Code's session homes (`sessions` beneath `PERISCOPE_QWEN_HOME`, each
  holding the session's settings and the endpoint's key); Qwen Code's sign-in, token, extension-secret,
  settings and variables files (`oauth_creds.json`, `mcp-oauth-tokens.json`,
  `mcp-oauth-tokens-v2.json`, `extension-secrets-v1.json`, `settings.json`, `.env`) in `~/.qwen` and
  in an operator's own `QWEN_HOME`; `~/.env`, which Qwen Code loads into its own environment
  whatever its home; the whole of pi's runner home (`PERISCOPE_PI_HOME`: its agent home with the
  sign-in and the endpoints' keys, the session store every pi session's file is kept in, and each
  session's run directory with its channel's token); pi's sign-in, MCP token and models files
  (`auth.json`, `mcp-auth.json`, `models.json`) in `~/.pi/agent`; the whole of Copilot's runner base
  (`PERISCOPE_COPILOT_HOME`: each session's home, which is its `COPILOT_HOME` and holds the
  `COPILOT_CACHE_HOME`, `LOCALAPPDATA` and `APPDATA` it starts with, and every session state kept for a
  resume), the
  operator's Copilot SDK install (`PERISCOPE_COPILOT_SDK`, the runtime every session starts from) and
  the token file (`PERISCOPE_COPILOT_TOKEN_FILE`); the operator's own `~/.copilot` and
  `COPILOT_HOME`, whole; the whole of opencode's runner base (`PERISCOPE_OPENCODE_HOME`: each session's
  home, with its database, and every database kept for
  a resume; an endpoint's key is in none of them, since the configuration that carries it crosses into
  the host process over its stdin and is never written to a file) and the operator's opencode SDK install (`PERISCOPE_OPENCODE_SDK`, the server every session's
  host process loads); the operator's own opencode directories (`~/.local/share/opencode`,
  `~/.config/opencode`, `~/.local/state/opencode`, and each under `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and
  `XDG_STATE_HOME` when set), whole; and opencode's machine-wide configuration directory
  (`%ProgramData%\opencode`, `/Library/Application Support/opencode`, `/etc/opencode`), which every
  opencode process reads and no setting turns off. The rest of the CLI's home (its settings, skills and tool output) is the agent's to
  read, and so is the rest of the operator's own `~/.codex` and the runner home's rollouts and state,
  and the Qwen Code base's shared `runtime` directory, where the chats a resume reads are kept.
  The host's own cache location derives from the same function, so the two cannot disagree about
  what is protected. The repository and workspace read doors honour the same set.
- Shell commands are parsed before they are judged (`src/gate/command.ts`, `src/gate/shell.ts`):
  the classifier sees a parsed shape, never text. An interpreter payload (`bash -c "..."`) is
  scanned as the nested command it is, with the interpreter's own delimiter closing it, so a nested
  quote of the other kind and a `#` inside the payload are the nested command's own syntax. A POSIX
  command is also read as bash reads its escapes and quotes, beside the split reading, when that changes
  its words: an escaped blank joins its word (`C:/Program\ Files/…` one path) and a `#` after one is
  mid-word, so `echo a\ # ; git push origin main` reads the push; inside a double-quoted span a
  backslash escapes `"`, `\`, `$` and a backtick, so `echo "a \" # " ; git push origin main` reads it
  too; and each command word is read after quote removal, so `g''it`, `"g"it` and `g\it` are git.
  Outside a quote a backslash before a quote is not read as an escape (`echo \" ; …` keeps the quote),
  and the split reading keeps a backslash as a path separator (`C:\Git\bin\git.exe` is git there), the
  readings that scan more. A POSIX command is read once more with each `$( … )`, `${ … }` and backtick
  kept inside its word, in order, for the command words an expansion supplies whose program the line
  names; in that reading the word a redirection names is a file (`G=git; echo hi > $G` runs `echo`),
  and `do`, `then`, `else` and `elif` open a command only as a command's first word.

  A heredoc is found and bounded as bash finds and bounds it. Its operator is a `<<` or `<<-` outside
  every quote, escape, `${…}`, `$((…))`, `$[…]` and `((…))`, every one on a line, and its delimiter is the
  whole word after it with the quotes and backslashes removed (`<<'END-X'` ends at `END-X`). Its body
  starts after the newline that ends the line it is on, so a quote left open on that line moves the body
  down, and the bodies a line opens are read one after another. A body ends on a line equal to its
  delimiter, leading tabs stripped under `<<-` and nothing else: a line with a blank before or after the
  delimiter does not end it, and a body that never meets its line runs to the end of the input, as bash
  runs it. A here-string (`<<<`) is the word after it.

  What a body is read as depends on what receives it. A body is data, blanked before anything reads it,
  only when that is proven: its receiver is `cat` or `tee` whose output ends as data, or a message read
  from standard input (`git commit -F -`, `gh pr create` and `edit`, `az repos pr create` and `update`);
  its operator stands on a line that begins and ends outside every quote, substitution and group; the
  receiver is the command that owns the redirect, under a name the line binds to nothing else (no
  function by that name, and no `alias`, `hash -p` or `enable` anywhere on it); and every heredoc in the
  command closes. Output ends as data in a plain file (not a device or process path, `/dev/null` and
  `/dev/stderr` aside, and not a target that expands), on standard error while it is still the
  caller's (no redirect of the command's own and no `exec` on the line has moved descriptor 2), printed
  while no `exec` on the line has moved standard output, or in another `cat` or `tee` whose own output
  does. A pipe into anything else, a
  process substitution (`> >(bash)`, `python3 <(cat <<'EOF' …)`) or a substitution handed to another
  program is no proof. A body fed to a shell stays where it is and is read line by line. Every other
  body, and the word of a here-string fed to a program that is neither a shell nor a data receiver, is
  read in place and also read whole by the residual check, Layer 1 only, with each line's `#` comments
  blanked (a `#` that begins a word outside a quote): a program such as `python -`, `node`, or one this
  reading cannot place may run a string in it as a command, and only the whole body holds that string's
  words in order. So `os.system("git push origin main")`,
  `subprocess.run("git push origin main", shell=True)` and
  `subprocess.run(["git", "push", "origin", "main"])` each escalate as a push, whether the heredoc closes
  or not, and a string naming no boundary operation still flows. Last of all, a command
  whose program word is not one plain name is read from that word on, Layer 1 only, so a string that
  lands at a command position (`"$(git push)"`, a script's line read as a command) is still read; a word
  that is one parameter expansion is left to the expanded-command reading, which guesses no program the
  line does not name.

  The classifier refuses when any reading refuses. `src/gate/shell.property.test.ts` holds totality,
  determinism and monotone refusal under quoting and composition, and
  `src/gate/bash-oracle.property.test.ts` holds the heredoc reading against bash itself: generated shapes
  are run under bash with a marker command, and every shape in which bash runs the marker must refuse
  once the marker is a push. `scripts/classifier-diff.mjs` measures a change to the classifier: it
  classifies one corpus with two builds, prints every answer that moved, and checks named controls that
  must flow and must refuse. Nothing runs it but a person.

## The five outcomes that must never blur

| Outcome                                                                                | Cause on the transition                                                        | Fix lives with                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------- |
| A deliberate denial                                                                    | `control/permission_denied`                                                    | nobody; it worked             |
| A locally-decided refusal, taken before anyone was asked                               | `refusal/<reason>` (for example `path-escapes-root`, `credential-path-denied`) | the embedder's policy         |
| An outage (the decider threw, the transport failed, a non-2xx status, a non-JSON body) | `refusal/permission-decision-unavailable`                                      | the controller's availability |
| A decision this build does not know (valid JSON, unknown `behavior`)                   | `refusal/permission-decision-unrecognised`                                     | the controller's version      |
| The host's own deadline passed                                                         | `timeout/hook_timed_out`                                                       | the configuration             |

Beside them is one degrade, which reports on the gate's own configuration rather than on a request:
`gate-cannot-grant`, raised at most once per gate on the first allow that does not take effect. It
is a `RefusalReason` declared in `src/core/refusal.ts`, not a free string, so a degrade cannot be
invented at a call site.

The unknown decision is never an allow. Its raw payload is preserved into the emitted transition
(bounded, marked when truncated) and it is refused by the gate, not the transport:
`escalatingDecider` returns well-formed nonsense intact so the tool's fate is a policy act with a
receipt, not a parse error. Malformed JSON is an outage because version skew produces a different
decision, never a broken one. `cause.event` is `permission_denied` in `CONTROL_EVENTS`; naming the
SDK's `PermissionDenied` hook would write into the trace the name of an event that does not fire.

## Two deadlines, the inner one the host's

- The matcher's `timeout` (per matcher, in seconds, fail-closed; `DEFAULT_MATCHER_TIMEOUT_SECONDS`)
  is CLI-enforced; the handler never learns it fired, so a block would read as a hang.
- The host's `decisionTimeoutMs` (`DEFAULT_DECISION_TIMEOUT_MS`) fires first, blocks, and names the
  expiry; the matcher remains the backstop for the case where this code is what hung. A decision
  still open after `holdAfterMs` (`DEFAULT_HOLD_AFTER_MS`) opens the hold described below. `permissionHooks()` throws at construction
  when `decisionTimeoutMs >= matcherTimeoutSeconds * 1000`; equal is refused too, because two timers
  racing at the same instant is a coin flip, not an ordering.
- A controller that holds a decision for a person keeps its own budget strictly inside
  `decisionTimeoutMs` and answers with a non-2xx status when the budget passes. An unanswered hold
  that runs into the host's deadline reports as a timeout, and one that runs past the matcher's
  reads as a hang.

A per-session `gate` in `session_new` (`decisionTimeoutMs`, `holdAfterMs`, `matcherTimeoutSeconds`)
overrides the host defaults; an inverted pair answers the named refusal `gate-deadlines-inverted`
rather than a throw, enforced in two places from one declaration (`deadlineOrderRefusal`).

## The hold

A decision taking longer than `holdAfterMs` opens a `permission:<toolUseId>` entry through the
state machine and closes it at resolution; a synchronous allow or deny opens nothing, because an
entry opened and closed in one tick is noise in the one signal it carries. It is keyed by
`tool_use_id`, so another call of the same tool cannot close a live hold; the
observer's `permission:<toolName>` lane is single-writer, and dormant wherever the gate's allow is the
grant (`grantOnAllow`, as `PeriscopeHost` sets it): only `PermissionRequest` opens it, and that hook
fires for a call the hooks left to the CLI's own permission flow ([state-machine.md](state-machine.md)). Emission rides outside the deny path's `try/catch`: a
gate that fails closed still says it did.

The hold reaches the wire. `forwardSession` subscribes to `machine.onTransition` and emits every
recorded transition whatever caused it, so a hold, a deny, an outage and an expiry are all visible
off-box. That is also why `system/hook_started` and `system/hook_response` are declined in
`MESSAGE_ROUTING`: the decision's transition already rides the wire, and forwarding the hook
messages too would invite a consumer to count one decision twice.

Register the gate after the observer: `mergeHooks(observationHooks(...), permissionHooks(...))`.
Matchers are dispatched in array order but awaited concurrently, and a gate registered first would
open a hold the observer closes in the same event. No test pins the order; it lives at both sites.

## Escalation

`escalatingDecider()` asks the controller over HTTP and discriminates the status before reading the
body: a 500 with a parseable body must never impersonate a human "no". An `EscalationUnavailable`
keeps its own detail so an outage says which lane failed.

`DecisionRequest` carries `sessionKey`, the controller's handle for the session, so a decision can
be correlated without re-deriving it from transport state. It also carries `toolKind`, one of
`TOOL_KINDS`, read from `toolName` by Claude's map (`src/gate/tool-kind.ts`), and `runtime`, the
session's runtime, which the composer passes in beside `sessionKey` (`PermissionGateOptions.runtime`).
A decider can hold one policy per kind across runtimes; `toolName` is unchanged and still says
exactly which tool it is. The map names the shell, file and web tools and every `mcp__` tool; a tool
it does not name is `other`, whatever its input carries, and never left without a kind. Claude's
`Monitor` runs the command its input names, so it is `shell` and in the shell family; a `Monitor` call
that watches a socket (`ws`, no `command`) runs none and is `web`: it opens a connection to an address
the model chose. Only `Monitor` watches a socket; any other shell tool's call with a `ws` and no command,
on any runtime, is a shell call with no command and is refused `shell-command-missing`. A shell call
also carries `shellDialect` (`SHELL_DIALECTS`: `posix` or `powershell`), the grammar its command runs
in: Claude's `Bash` and `Monitor` are `posix` and its `PowerShell` is `powershell` (which shell
`Monitor` runs on a Windows host whose shell tool is PowerShell is not measured); Qwen Code's `run_shell_command`
is `cmd` on Windows, unless the environment the CLI starts with names Git Bash (`posix`) or PowerShell
(`powershell`) as its shell, and `posix` elsewhere. For Claude it is data for the decider only; the
local gate reads Claude's commands as it always has. Both are
filled where the hook input becomes a request (`readRequest`), so the local gate, an in-process
decider and the escalated body see the same request; an input the gate cannot read is refused with
a request that states `other`. The POST presents a credential per
request (`EscalationOptions.credential`, resolved at call time), and a refusing credential is an
outage, the deliberate opposite of the link's posture: a prompt that cannot be delivered is
retried; a gate that cannot authenticate must not proceed. Resolving per request makes this lane a
second caller of `authorize()`, so a busy session reports one `cache-hit` per decision; read a
stream of them as the gate working, never as a credential problem.

## The Codex gate

Codex is gated by a `PreToolUse` command hook, periscope's own, that asks the session's host for each
decision. The host decides it with the same per-call decision a Claude call gets
(`createCallDecision`, `src/gate/call-decision.ts`): the local gate, the decider under the host's
deadline, the hold, and one recorded outcome. Its callers are Claude's `PreToolUse` and
`PreSkillShellCommand` callbacks, the hook channel, and Codex's approval channel.

- **Two outputs, and nothing else.** A hook fails when it times out, crashes, exits non-zero, or writes
  output Codex cannot parse or does not support (a bare allow, `ask`, `continue: false`, a stop reason, an
  unknown key). Periscope's is written with `onFailure: 'block'`, so a failure blocks the call; Codex's own
  default lets it proceed. Measured on Codex 0.180.0 with a hook that exited 1, one that wrote a key Codex
  does not know and one that ran past its timeout: each let the command run without the setting, and none
  did with it. And the command does not lean on that: `periscope hook codex` (`src/bin/hook.ts`)
  writes either nothing (proceed) or a deny with a non-empty reason, and exits 0 and writes nothing to
  standard error on every path. It fails closed itself: no channel, a channel it cannot reach, an
  answer that does not verify, unreadable input, an error, or its own deadline each writes the deny.
  `src/gate/hook-exchange.test.ts` states, shape by shape, what Codex does with each output and shows
  every answer the host can give reaches Codex as one of the two.
- **The hook channel** (`src/host/hook-channel.ts`): a named pipe on Windows and a Unix socket in a
  directory only this user can enter elsewhere, never a TCP port, one per session. The hook finds it,
  and proves it belongs to the session, through `PERISCOPE_HOOK_CHANNEL` and `PERISCOPE_HOOK_TOKEN`
  in the app-server's environment, which Codex's shell exclusion keeps from the agent's tools. A
  request with the wrong token is refused without asking anyone; every answer carries an HMAC keyed by
  the token, which the hook verifies, so a process that takes over the channel's name cannot answer
  allow.
- **Installed and trusted over the wire.** The host writes the hook into the runner's Codex home at
  start (`hooks.json` and a `.cmd` shim) and probes it through the shell Codex will run it under. At
  every Codex session's open it lists the hooks (`hooks/list`), records periscope's as trusted the way
  Codex's own interface does (`config/batchWrite` on `hooks.state`) when it is not, lists them again,
  and lists them once more after the thread opens. Unless periscope's hook is trusted, enabled and
  unchanged, the open is refused `codex-hook-not-active`: without the hook nothing enforces the
  protected set on Codex.
- **Approvals through the same decision** (`src/host/codex-approvals.ts`). Codex asks for an approval
  after its hook, and waits with no deadline of its own. An approval for a call the hook decided is
  answered from that decision, unless it asks for more than the hook was told of: a command or a patch the
  sandbox stopped, to be run again without it (`outsideSandbox`), and a command approval that states a
  reason, which is the agent's own for running outside the sandbox at once or a rule's. Each of those, and
  one the hook did not decide, is decided fresh; at the host's deadline it
  is declined and `gate-approval-unanswered` is raised. Input written to a running command is always
  decided fresh, and so is a command Codex's own requirements mark for a fresh decision (`humanCommand`),
  which the app-server sends only to a connection that opted into experimental API, which this host never
  does; with no such connection Codex refuses the call itself. An MCP tool approval names no call, so it is tied to the call pending on that server;
  with several pending, each is decided and the approval is accepted only when every one was allowed
  (`gate-approval-ambiguous` otherwise). The answers are `accept`, `decline` and `cancel`, never a
  grant for the session, an amendment to Codex's rules, or a root.
- **An allow that rewrites the input is refused on Codex** (`permission-decision-unrecognised`):
  Codex's hook can only let a call proceed as asked or block it, and running half the decision would
  run arguments nobody approved.
- **Codex's tools in the local gate** (`CODEX_TOOL_FAMILIES`): `Bash` through the shell rules, the
  directory it runs in through the protected set (`checksShellCwd`: Codex's hook input names a local shell
  call's own working directory as its `cwd`, and the call's input carries the command alone; a relative
  one is placed under the session's directory and one the call does not state is read as the session's,
  so neither skips the check and neither is refused for its form), `apply_patch`
  with every file its patch names (`src/gate/patch.ts`) through the jail, `view_image` through the
  protected set, relative paths resolved where the call runs. Codex's `Bash` runs
  PowerShell on Windows, so its commands are read both ways and refused when either reading refuses
  (`readsShellDialect`): the POSIX reading of `<# note #> git push` hides the push behind what it takes
  for a comment.
- **The deadline order**: the host's decision deadline, then the hook's own
  (`PERISCOPE_HOOK_DEADLINE_MS`, the decision deadline plus `HOOK_DEADLINE_MARGIN_MS`), then the hook's
  timeout in `hooks.json` (`CODEX_HOOK_TIMEOUT_SECONDS`), which Codex enforces and on which it blocks the
  call. A Codex session whose decision deadline leaves no room inside the hook's is refused
  `gate-deadlines-inverted`. `matcherTimeoutSeconds` does not apply to Codex.
- **The residual, named as it happens** (`src/host/codex-gate-watch.ts`). Each is a degrade on the
  session's state lane, never a refusal: a call went on undecided, or the session lost a guarantee.
  `gate-hook-timed-out`, `gate-hook-unspawnable` and `gate-hook-output-rejected` (a hook run that
  failed and let its call proceed, which is seen only where another definition stands in periscope's
  place: its own blocks, and that is recorded as a refusal); `gate-hook-missing` (a call Codex started, or its hook let proceed, that the host never
  decided); `gate-unhooked-call` (input written to a running command, a hosted web search, an image
  generation); `gate-approval-auto-reviewed`. Known when the session opens, and named in its opening
  tier: `gate-hook-foreign` (a hook periscope did not install would run), `gate-project-config-active`
  and `gate-sandbox-absent`. A degrade is raised once per call.

Codex is advertised at `intercepted-with-residual` (`CONTROL_TIERS`).

## The Qwen Code gate

Qwen Code is gated by its own permission request: in stream-json mode the CLI asks the host
(`can_use_tool`, a control request on its stdout) before every call its rules send to ask, and runs
the call only on the host's allow. So what decides coverage is which calls are sent to ask, and that
is the settings file this host writes for each session (`src/host/qwen-home.ts`).

- **Every call asks.** The session's settings sit at the system scope
  (`QWEN_CODE_SYSTEM_SETTINGS_PATH`), which the CLI applies over every user and project settings
  file, so a repository's own `.qwen/settings.json` cannot widen them. Their `permissions.ask` names
  every built-in tool of the pinned release (`contracts/qwen-code-names.json`, derived by
  `scripts/derive-qwen-names.mjs`) and `mcp__<server>` for each attached server; `disableAllHooks`
  turns off every hook a settings file could add. The operator's own `~/.qwen` is never the session's
  home.
- **One tool is turned off** (`QWEN_DENIED_TOOLS`, `src/host/qwen-home.ts`). `autofix_pr` runs the CLI's
  own pull-request helpers by name (`push`, `reply` and `rerun` among them), so a call to it pushes a
  branch or posts a reply while its decision request names only the tool and a helper, which no shell
  rule and no reading of a command recognises as a push. The session's settings deny it: the CLI merges
  each scope's rules into one list per kind and weighs a deny before any ask or allow, so no repository's
  rule turns it back on, and a tool a whole-tool deny names is never registered. Turning it back on is a
  later release's change to that list, once a decision request can say what such a call publishes.
- **Code mode stays off, so `exec` is never a session's tool.** `exec` runs a JavaScript script whose own
  tool calls the CLI schedules as calls of their own; that each of them reaches this host's decision is
  not shown. The CLI registers `exec` only in code mode (`registerExecIfEnabled`,
  `packages/core/src/config/config.ts` at 0.27.3), and takes code mode from `tools.codeModeOnly === true`
  in its merged settings alone (`packages/cli/src/config/config.ts`). The session's settings set it
  `false` at the system scope, merged last, so no repository's `true` turns it on. Turning it on is a
  later release's change, once each call a script makes is shown to ask this host as its own call.
- **Read back before the CLI starts.** The host reads the file back through the environment the CLI
  will start with: the environment names it, it parses, its ask rules cover every name, it denies every
  tool turned off, it keeps code mode off, and its hooks are off. Anything else refuses the open `qwen-ask-rules-not-active`, and
  no process starts.
  `QWEN_CODE_SAFE_MODE`, which would drop every rule, is removed from the CLI's environment.
- **What the CLI registered is read from its first list of tools.** The read-back reads the file this
  host wrote, so it cannot say what the CLI made of it. The first `system/init` lists the tools the CLI
  registered, and the host holds that list to the settings: a tool they deny (`QWEN_DENIED_TOOLS`), or
  `exec` while code mode is off, that is listed all the same is named `qwen-ask-rules-not-active` on
  the session's state lane, once a tool. The session opens and goes on. A call to a tool the settings
  deny is refused `qwen-ask-rules-not-active` before anyone is asked; a call to `exec` is asked about
  like any other.
- **One decision per call** (`src/host/qwen-gate.ts`). A `can_use_tool` request becomes a
  `DecisionRequest` (`toolName`, `tool_use_id`, the input, the session id, the call's own directory
  where the input names one, `toolKind`, `shellDialect`) and goes through the same call decision as
  a Claude call: the local gate, then the decider, with the session's deadline and hold. An allow is
  answered with no `updatedInput`, so the call runs exactly as the CLI asked it.
- **An allow that rewrites the input is refused on Qwen Code** (`permission-decision-unrecognised`):
  the CLI does not run a rewritten input, and running half the decision would run arguments nobody
  approved.
- **Qwen Code's tools in the local gate** (`QWEN_TOOL_FAMILIES`): `write_file`, `edit` and
  `notebook_edit` through the jail; `read_file`, `zoom_image`, `display_image` and `list_directory`
  through the protected set; `run_shell_command` and `monitor` through the shell rules, the
  `directory` a command runs in through the protected set (`checksShellDirectory`; a relative one placed
  under the session's directory); `glob` and
  `grep_search` through the protected set, relative paths placed where the call runs. A `cmd` command
  is read both ways, in `cmd`'s grammar (`readCmdCommand`, `src/gate/command.ts`: carets are escapes
  outside double quotes, a `#` is no comment, and there is no heredoc) and as POSIX, and refused when
  either reading refuses: the POSIX reading of `echo #& git push` takes the push for a comment.
- **The deadline order**: the host's decision deadline, then the CLI's own wait for the answer
  (`timeout.canUseTool` in `initialize`: the decision deadline plus `QWEN_PERMISSION_MARGIN_MS`, at
  most `QWEN_MAX_PERMISSION_TIMEOUT_MS`), at which the CLI cancels the call. A Qwen Code session whose
  decision deadline leaves no room inside that is refused `gate-deadlines-inverted`.
  `matcherTimeoutSeconds` does not apply to Qwen Code.
- **The modes.** `default` and `plan` are the CLI's own; `bypassPermissions` runs as `default`, every
  call still asked. The CLI's other modes (`auto-edit`, `auto`, `yolo`) approve calls themselves, so
  the host never asks for them, and a session that reports one is named.
- **The residual, named as it happens.** Each is a degrade on the session's state lane, never a
  refusal: `gate-tool-unruled` (the CLI's first init lists a tool no ask rule names, so a call to it
  the CLI allows by default runs without asking), `gate-mode-widened` (the CLI reports a mode other
  than `default` or `plan`). Known when the session opens, and named in its opening tier:
  `gate-credential-in-shell` (a variables file the CLI loads into its own environment, `~/.env` or
  `~/.qwen/.env`, or the endpoint's own variables, would reach every command the agent runs; the
  detail names the variables, never their values). Each is raised once per tool, mode or session.

Qwen Code is advertised at `intercepted-with-residual` (`CONTROL_TIERS`).

## The pi gate

pi has no permission system. What it has is an extension's `tool_call` handler, which every tool call
passes through before it runs and which can block it. So the gate is an extension of periscope's own
(`src/host/pi-extension.ts`, built to `dist/host/pi-extension.js`), and what decides coverage is that
it is loaded, that it is the last handler a call meets, and that nothing else is loaded beside it.

- **The launch rule** (`piArgs`, `src/host/pi-process.ts`). pi is started with `--mode rpc
--no-extensions --no-skills --no-approve`, then `-e builtin:mcp` and `-e` naming this package's
  extension by absolute path, the session's skill directories (`--skill`), the session store
  (`--session-dir`), the session to open, the model and the system prompt file. `--no-extensions` and
  `--no-skills` keep pi from finding any of its own; `--no-approve` leaves the workspace untrusted, so
  a repository's `.pi/settings.json` (which could name the shell binary), `.pi/mcp.json` and
  `.pi/extensions` are not read. pi loads its built-in extensions before the ones `-e` names, so
  periscope's handler runs after pi's MCP extension's: the input it decides is the input that runs.
- **Proven before the first prompt.** The extension's configuration (the channel's address and token,
  its deadline, the session's MCP servers) is a file only the runner can read, named by
  `PERISCOPE_PI_EXTENSION_CONFIG`; the extension reads it, takes the variable out of pi's environment,
  and says hello over the session's hook channel (`src/host/hook-channel.ts`) once pi's session has
  started, with what it can see: every tool and command pi lists and where each came from, and the
  MCP servers registered. The host deletes the file once the hello arrives. No prompt is written
  before it; one that does not arrive within `PI_HELLO_DEADLINE_MS`, or a pi that refuses to load the
  extension, refuses the open `pi-extension-not-active`.
- **Nothing else loaded, checked at the open** (`piForeignSources`, `src/host/pi-gate.ts`). Every
  tool, command and MCP server the hello names, and every command `get_commands` lists, must come from
  this package's extension, from one of pi's built-in tools (`builtin:<tool>`, the pinned release's
  list), from pi's MCP extension, or from a skill directory the host handed over. Anything else, and a
  list the extension could not read or had to cut, is named `gate-foreign-extension` and drops the
  opening tier to `intercepted-with-residual`. An extension that registers neither a tool nor a command
  is invisible to the check; the launch rule is what keeps one from loading.
- **One decision per call.** The extension asks the host about each `tool_call` over the channel, the
  answer verified by the session's token (`src/gate/hook-exchange.ts`), and the host reads it as a
  `DecisionRequest` (`readPiToolCall`, `src/gate/pi-request.ts`: the tool's name, the call id, the
  input, the session, the call's own directory, `toolKind`, `shellDialect`) through the same call
  decision as a Claude call: the local gate, then the decider, with the session's deadline and hold.
- **What blocks.** A deny blocks the call with its reason. So do the extension's own deadline (the
  decision deadline plus `HOOK_DEADLINE_MARGIN_MS`), an interrupt (the run's signal blocks at once and
  closes the exchange, which ends the host's decision rather than leaving pi's abort to wait on it), a
  reply that does not verify, and anything the handler throws.
- **An allow may rewrite the input** (`canRewriteInput`). The rewrite is applied to the call's input in
  place, and pi runs that object, unvalidated again; pi's session record and its `tool_execution_start`
  still show the input the model wrote.
- **pi's own `bash` command is refused.** It runs a command outside any tool call, and its handler has
  no way to block one but to throw, so the extension's handler throws: the command does not run, and
  the answer says so.
- **pi's tools in the local gate** (`PI_TOOL_FAMILIES`): `write` and `edit` through the jail, with a
  relative path placed where the session runs (`resolvesWritesAgainstCallCwd`); `read` through the
  protected set; `bash` and `powershell` through the shell rules, read in their own grammars (`posix`
  and `powershell`); `grep`, `find` and `ls` through the protected set, relative paths placed where the
  call runs.
- **MCP.** The session's servers are registered by the extension with `direct` exposure, so each tool
  is its own `mcp__<server>__<tool>` and asked about like every other call. Every header and variable
  value is escaped first, so pi neither runs a value starting `!` as a command nor expands a `$` in it.
- **The residual known at the open.** `gate-foreign-extension` (above), and `gate-credential-in-shell`
  when the session's endpoint has variables of its own, which pi's environment carries to every
  command the agent runs; the detail names the variables, never their values.
- **What it does not hold.** On Windows a program the agent's shell started can outlive the session's
  close. The close ends pi's stdin and waits a grace for pi to exit, and ends the process tree of a pi
  that has not. What ends a tree on Windows, this host's kill and pi's own, walks the process table by
  parent (`taskkill /T`), and pi's shell there is Git for Windows. Measured on the pinned pi, on a stub
  model:
  - A command the shell put in the background and left (`... &`) had no running parent before the
    close, and was running after it. pi's shell tool had returned when its shell exited; pi 1.5.2's own
    shell code says of such processes that "Windows cannot find them once the shell pid is gone". The
    live probe holds this one (`pi.live.test.ts`), so a pi or a host that ends such a command is
    noticed.
  - With a command still running when the close came, pi and its shells were gone after it. The
    program the shell was running (`sleep`) was not: before the close its parent in the table was
    already a process that had ended, so it was under neither shell.

  Each ran on until it ended by itself. Reaching either takes a way to hold a process and everything
  it starts that does not go by parent (on Windows, a job object), which this host does not have. Not
  measured off Windows.

pi is advertised at `intercepted` (`CONTROL_TIERS`); a session with either degrade known at its open
opens at `intercepted-with-residual`.

## The Copilot gate

Copilot has two places a call can be stopped, and neither holds on its own. Its pre-tool hook is called
for every tool call, but it fails open: a hook that throws, times out or has no route lets the call
proceed. Its permission service fails closed, waiting on silence and refusing on a failed answer, but it
asks only where its own rules say to ask. So the gate joins them (`src/host/copilot-gate.ts`): the hook
answers `ask` for every call, at once and with no I/O, and the permission request that answer raises is
the one this host decides.

- **One decision per call.** The hook records the call by its id (`toolCallId`) and answers `ask`. The
  `hook` permission request that follows names the same id, and the host reads the pair as a
  `DecisionRequest`: the tool's name in this host's spelling, the call id, the input, the directory the
  call runs in, the sub-agent that made it, `toolKind`, `shellDialect`, through the same call decision as
  a Claude call (the local gate, then the decider, with the session's deadline and hold). The input is
  the one the hook announced, which is the call's own. On the pinned runtime the request carried the
  same tool name and the same arguments by value for every tool measured (a shell line, `view`, `create`,
  `apply_patch`, `task`, a skill, an MCP tool, a sub-agent's call); a request that carries other arguments
  than its one hook is named `gate-hook-missing`, and the call is still decided, on the hook's. The host's
  own gate then reads both, the hook's arguments and the request's, and a refusal of either refuses the
  call: which of the two the runtime runs when they differ was not measured. The answer is
  one call approved, or refused with the outcome's words, which the model reads. Nothing broader is ever
  sent: no approval for the session, for a location or for good. An allow that rewrites the input is
  refused: the rewrite would live only in the fail-open hook (`canRewriteInput: false`).
- **A call is decided on its own hook, never another's.** The request carries no session, and a provider
  may hand two calls running at once one id (a sub-agent's and the session's own), so every hook announced
  under an id is kept until a request is tied to it, and a request is tied to the one hook whose tool and
  arguments it carries. Two calls under one id are each decided on their own hook, and their answers are
  kept apart by the thread that made each (a sub-agent's id, as its hook and its events state it). A
  request is refused `gate-hook-missing`, and nobody is asked, when it cannot be tied to one hook: no hook
  announced its id; the one hook under its id named another tool; or several hooks under its id
  announced calls and none of them, or more than one that would be decided differently (another
  directory, another thread), fits it. The hooks under the id are left for their own requests. No call the
  pinned runtime makes meets any of these: each request it raised carried its own hook's name and
  arguments.
- **What the model is told of the machine's folders** (`copilotSystemMessage`,
  `src/host/copilot-process.ts`). Its working directory, and nothing of the runner's home. The session's
  system message is the runtime's, with two of its sections named:
  - `environment_context` is asked for (`preserve`). The SDK's `empty` client mode removes it unless
    the caller names it (`getSystemMessageConfigForMode` in the SDK's own client), and with it the
    working directory, the git root, the operating system and the tools found. The file tools take
    only absolute paths, so a model told no directory has to make one up.
  - `runtime_instructions` passes through `copilotWithoutSessionFolder`, which takes out the runtime's
    account of its session folder (`<session_context>`): a folder under the session's home, in the
    protected set, which the runtime offers the model for its own files.

  Measured on the pinned runtime, in what it sends a model, driven by a stub model: before, the
  message named the session folder and never the working directory; now it names the working
  directory and nothing under the home (`copilot-local.test.ts`, and the live probe reads the same
  from the system message a real turn shows). On a real model, two first turns in six had named a file
  under the home, each refused `credential-path-denied`. A sub-agent's system message is built by the
  runtime and passes through none of this: it carries the environment section and the session folder
  both, and the SDK has no option for it short of turning infinite sessions off, which turns the
  runtime's own compaction off with them. A sub-agent's call that names the folder is refused like any
  other call into the home.

- **Sub-agents' calls take the same route.** A call a sub-agent makes fires the same hook and raises
  the same request, naming the call that spawned it; it is decided like the session's own. Shown
  against the pinned runtime driven by a stub model on a loopback port (`copilot-local.test.ts`), and by
  the release's live probe against a real model.
- **Proven before the first prompt** (`copilotReadBackProblem`, `src/host/copilot-home.ts`, and the
  probe in `src/host/copilot-process.ts`). The session is created in the `manual` permission mode with
  discovery off, and read back: the mode applied and still `manual`; the agent mode `interactive`, or
  `plan` for a plan open; no approve-all grant (`active`, `autoApproval`, a stored approval, a runtime
  override, or a baseline for tools, paths or URLs); no path approved for the session; no plugin;
  none of the tools below offered. The directories the runtime allows are read too, and refuse nothing
  (`copilotOutsideDirectories`): the runtime allows its temp folder by itself, and its list is not
  what bounds a write, since the hook asks about every call and the host's own gate holds a write to
  the session's write limits. One that is none of the session's (not its own directory, a further
  worktree, the temp folder where that is one of its write roots, or inside its home) is named
  `gate-mode-widened`, once, and the session opens. Then one probe call runs through the session: `view` on the
  session's own directory, under an id the host minted. Its hook must fire and its `hook` request reach
  the host, which refuses it without asking anyone, so nothing runs. Anything else refuses the open
  `copilot-gate-not-active`, naming what differed.
- **The tools turned off** (`COPILOT_EXCLUDED_TOOLS`). Each is left out of the session's tools, the
  open is refused if the runtime offers it anyway, and a call of it that reaches the gate is refused
  without asking anyone:
  - `write_powershell` and `write_bash` type input into a shell already running. A call carries text a
    running program reads, never a command any reading of a command can see. Turning one back on needs
    a decision request that can say what the running program does with the text.
  - `manage_schedule` schedules a prompt to run later, outside the queue a controller sends prompts
    into. Turning it back on needs the schedule to be a controller's, on the wire.
- **The deadline is held to what was measured** (`copilotDeadlineOrderRefusal`). The runtime holds a
  permission request with no timeout of its own: one was measured waiting 240 seconds on runtime
  1.0.112 (SDK 1.0.34) on 2026-11-15, and nothing longer has been measured. A session whose
  `decisionTimeoutMs` is above 240,000ms is refused `gate-deadlines-inverted` at the open. The hook's
  own timeout was not reached within 130 seconds on the same pin; the hook answers at once, so that
  timeout bounds only the fail-open residual below. Everything the host does between the request and
  its answer is inside that one deadline, the wait for a server's tool list (below) included: what the
  wait takes comes out of the time the decision has, so a request is never held longer than
  `decisionTimeoutMs`.
- **Where a server's tools are learned.** At the open, from the runtime's own list of the tools it
  offers, which names each tool's server and its name there. A server that had listed nothing by then
  is asked when a call first names it, and that wait is the decision's own: it ends with the decision,
  and after 10 seconds or a quarter of `decisionTimeoutMs`, whichever is shorter
  (`COPILOT_TOOL_LIST_WAIT_MS`). A list that has not arrived by then leaves the call asked about under
  Copilot's spelling, as a list that fails does, and is kept for the next call when it does arrive.
- **The MCP spelling.** Copilot names a server's tool `<server>-<tool>`, and a server's name and a
  tool's may each hold a hyphen. The gate maps the name to `mcp__<server>__<tool>` by the tools each
  attached server lists: exactly one pair that spells the name maps it. None, or more than one, keeps
  Copilot's spelling, so a controller holds the call as a stranger's. It never splits on a hyphen. A
  call's item needs no list: the event that starts the call states its server and its tool, and the
  item is named `mcp__<server>__<tool>` from those, the first call to a server included.
- **Copilot's tools in the local gate** (`COPILOT_TOOL_FAMILIES`): `create`, `edit` and
  `str_replace_editor` through the jail, with a relative path placed where the call runs
  (`resolvesWritesAgainstCallCwd`); every command of `str_replace_editor`, its `view` included, is held
  as a write; `view` through the protected set; `powershell` and `bash` through the shell rules, read
  in their own grammars (`powershell` and `posix`); `grep`, `rg` (the search tool offered in place of `grep` under some models) and `glob` through the protected set, their
  `paths` a root when it is one string and each entry a root when it is a list (any other shape names no
  root here, and the tool rejects it); `apply_patch` through the jail, by the files its patch names. The
  runtime's own home is in the environment the local gate reads, so `$env:COPILOT_HOME` is read as the
  protected path it is.
- **What the reused names mean on Copilot.** Each is raised once per call, request or mode:
  - `gate-hook-missing`: a permission request of any kind but `hook` (the runtime's own flow, so the
    hook did not ask; the request is refused, never decided), a `hook` request that cannot be tied to
    one hook (above; refused), a `hook` request whose arguments are not the ones its one hook announced
    (decided on the hook's, with this host's own gate reading both), a pre-tool hook the runtime reports
    as failed (after which it lets the call
    proceed), or a call that finished with no decision of this host's behind it: none at all, one still
    awaited, or a refusal the call ran against. Each call's answer is kept by its thread and its call id
    until `tool.execution_complete` and forgotten then, so an id a provider hands out again is a new call; only
    the probe id this gate minted is exempt, never an id that merely starts the same. The detail names
    the call's tool, which the runtime states at the call's start and not at its end. One such call is
    the runtime's own: when a command started in the shell's background mode ends
    (`system.notification`, `shell_completed`), the pinned runtime reads its output with a
    `read_powershell` call under an id of its own, which fires no hook and raises no request (measured
    on a real model). It is named, with the shell it read, as the runtime's own read.
  - `gate-hook-foreign`: a hook this host did not install answered a request (`resolvedByHook`), or a
    machine-wide policy hook was found at the open, which lowers the opening tier. The runtime is asked
    for the hooks it finds and the machine's managed settings (`hooks.discover`, `managedSettings.read`)
    on every platform, and on Windows the host also reads `policy.d\*.json` under
    `%ProgramData%\GitHub\Copilot` and the `HKLM\Software\Policies\GitHub\Copilot` key. A source
    that could not be read is named too, as one that may hold a hook; the session opens either way.
  - `gate-unhooked-call`: a tool the model's provider ran itself (`assistant.server_tool_progress`),
    which no hook sees.
  - `gate-mode-widened`: the runtime reports a permission mode other than `manual`, or an agent mode
    other than `interactive` and `plan`; or, at the open, it allows a directory that is none of the
    session's (the detail names each). Measured on the pinned runtime: in `allow-all` a call still
    asks while the hook answers `ask`. A sub-agent's events carry its id, session-scoped kinds included
    (measured: a sub-agent's `session.model_change` arrives under its id), so a mode a sub-agent reports
    is named as that sub-agent's, by its id, and never as the session's. No sub-agent was seen to
    report a mode on the pinned runtime.
  - `gate-tool-unnamed`: the runtime offers the session, or the model called, a built-in none of the
    three tables names (`COPILOT_TOOL_KINDS`, `COPILOT_OTHER_TOOLS`, `COPILOT_EXCLUDED_TOOLS`). The
    session opens all the same, and each call of that tool asks like any other, as kind `other` with no
    local family; the name is said once per tool, at the open or at its first call, so the tables can
    learn it. A tool the runtime lists as an attached server's is never taken for one.
- **The close.** The runtime lets a call proceed when its hook has no route, and a disconnected session's
  hook has none. So the close ends every waiting decision, then everything the runtime started
  (`killDescendants`), then the turn (`abort`) and its background sub-agents
  (`cancelAllBackgroundAgents`), and only then disconnects the session, ends the runtime's process
  tree and stops the client. A call that arrives while the turn winds down is asked through the hook as
  any other and refused, since its decision is already ended. A turn that does not end within the
  close's grace is never disconnected while it runs: its process tree is ended first. So is the tree of
  a runtime whose processes could not be found (on Windows, a process table that could not be read):
  its turn is not ended first, since that would leave what it started running, and the session says so
  (`what the Copilot runtime had started could not be found`). That the runtime
  would run a disconnected turn's call was not measured: the order rests on the SDK's own account of
  its hook.

  What the runtime started goes before the turn because ending the turn makes the runtime end its
  shells, each without the command it is running. Measured on the pinned runtime, driven by a stub
  model, with PowerShell 7 as the runtime's shell: before the close a command a turn had started in the
  shell's background mode was under the shell, under the runtime; after it the shell and the runtime
  were gone and the command was not, its parent a process that had ended, which no walk from the
  runtime finds. With Windows PowerShell as the shell the same close left nothing: that shell is still
  there when the tree is ended. The real-runtime test puts PowerShell 7 on its search path where the
  machine has one (`copilot-local.test.ts`).

- **What it does not hold.** A command the agent detaches from its shell on purpose (on Windows,
  `Start-Process`, measured on the pinned runtime) is in no process tree of the session, so it outlives
  the session's close. A command the session's shell still runs, in the foreground or the background,
  ends with it, while the runtime is there to root its tree. A runtime that exits on its own leaves what
  it had started: the close ends a process tree only by the id of a runtime that is still running,
  since the id of one that exited may be another process's, and the session says a tree was not ended.
  A Windows Credential Manager entry an operator's own `copilot login` left on the
  machine is no file, so the protected set does not hold it: a session's runtime never reads or writes
  one (the SDK's `empty` mode turns the keyring off), but it is readable by any program running as the
  same user, a command the agent runs included.

Copilot is advertised at `intercepted-with-residual` (`CONTROL_TIERS`).

## The opencode gate

opencode decides every call by its permission rules: an action and a resource, each a wildcard, and the
effect of the last rule that matches, `allow`, `deny` or `ask`. A call whose rule asks raises a
permission request on the server's stream (`permission.asked`) and waits on its answer with no timeout of
its own. So the gate (`src/host/opencode-gate.ts`) writes the rules every session runs under, and answers
every request they raise.

- **Every action asks.** Every session is created with this host's rules (`opencodeRuleset`,
  `src/host/opencode-home.ts`): `* * ask`, then a denial for each tool turned off below. The same rules are
  the session's configuration's, which opencode places after each agent's own, so whatever an agent allows
  by itself, the last rule a call matches asks. A subagent's session inherits the rules at its creation,
  and a fork copies them. Shown on the pinned SDK driven by a stub model on a loopback port
  (`opencode-local.test.ts`): a subagent's call and a forked session's call each ask.
- **A shell call is decided before it runs.** The `shell` tool raises a request only for the commands
  the runtime's own reading finds in a line; a line it finds none in (on PowerShell, an assignment
  through a provider path such as `${C:\path\file} = 'x'`) raises nothing and would run undecided. So
  each session's server is created with one plugin of this host's (`periscope.gate`, handed to the SDK's
  `create`, so it is set up before any run starts), which registers the SDK's pre-call hook
  (`execute.before`). The server runs that hook before every tool call it runs itself, a subagent's
  included, and a hook that rejects fails that call alone with its words. For a call of a tool in
  `OPENCODE_HELD_TOOLS` (`shell`) the hook asks this host and waits: the host reads the call as a
  `DecisionRequest` (the whole line as its input, its directory, its dialect, the subagent that made
  it) and decides it by the same call decision as any other. It has no deadline of its own beyond the
  session's `decisionTimeoutMs`, and ends refused when the turn is interrupted, the session closes or
  the host is gone. A call that reaches the hook before the open is proven waits for the proof, and is
  refused only if the proof fails. A call allowed there is not asked about again: each request it then
  raises (`external_directory` for its directory, `shell` for a command the runtime found) is held to
  this host's own gate alone, which still reads every path the request names. Every other tool keeps
  the route below, since each raises its request. Shown on the pinned SDK (`opencode-local.test.ts`):
  a line with no command, refused, writes nothing; allowed, it runs after one decision; a subagent's
  line is decided the same way.
- **One decision per request.** A request names its own id, the session it asks for, its action, the
  resources it names (a path, a command, a URL), and the call that raised it (`source.id`). The host reads it
  as a `DecisionRequest`: the tool's name in this host's spelling (a built-in's action, an MCP tool as
  below), the call's id, its input (an MCP request's `metadata.input`, else the input the stream announced
  for the call, else the request's resources), the directory a shell call runs in, the subagent's session and
  agent, `toolKind` and `shellDialect`, through the same call decision as a Claude call (the local gate,
  then the decider, with the session's deadline and hold). The answer is `once`, or `reject` with the
  outcome's words, which the model reads and goes on from; a reject never goes without words, since one
  without would end the turn. Nothing broader is ever sent: no `always`. An allow that rewrites the input
  is refused (`canRewriteInput: false`).
- **Every session of the server is the session's.** One server runs one session of this host's, so a
  request is decided whichever of the server's sessions raised it: the session's own, a subagent's, and
  one an earlier process of the same session started, which a resumed session never sees created. The
  server restarts what an earlier process left running as soon as it is created, before the open is
  proven, so a request raised before the proof waits for it and is refused only where it fails; and a
  request raised before this host read the stream at all is found by asking the server for every
  request still waiting, once the open is proven. A resumed session also reads the sessions the
  database holds and takes each whose line of parents reaches it as its own, so their commands run
  with the shell's environment, as a subagent started now does.
- **No request is lost to its size.** This host reads a line of the host process's of at most 8 MiB and
  drops a longer one whole, and an edit's request carries the whole text it writes, so a very large
  write would have asked in a line that was dropped: nothing decided, nothing named, the call waiting
  for good. The host process sends no such line. A line over half the bound has its longest texts cut,
  each cut marked ` [cut: longer than one line to this host carries]`, until it fits; an id is never
  that long, so the request arrives and is decided, on an input that says it was cut. A held `shell`
  call is the exception: its line is what the host's own gate reads, so one too long to send whole is
  refused by the hook, `rpc-line-too-large`, and never runs. A line this host does drop is named on the
  session, `rpc-line-too-large`, once, and in the host's log each time.
- **A subagent's call can come after the session's own run has ended.** A subagent always runs in the
  background (the SDK's own `subagent` tool says so): the call that starts it returns at once, and the
  session's run ends when its model has answered, whatever the subagent is still doing. Measured on
  the pinned SDK on a stub model whose subagent answers late: the session's run ended with no call of
  the subagent asked, the subagent's read reached this host four seconds later, named as the
  subagent's, and was decided like any other; the session was then told its subagent had gone idle and
  ran again. A session closed in between ends its subagent before the subagent makes a call, and
  nothing of it runs.
- **An interrupt reaches the subagents.** A subagent runs in a session of its own, and the server does
  not interrupt it with the session that started it: measured on the pinned SDK, an interrupt of the
  session left a subagent waiting on its decision untouched. So an interrupt goes to the session and to
  every subagent session with a run under way, and ends the decisions any of the session's sessions
  still waits on, each refused. Shown on the pinned SDK: the subagent's run ends and its decision ends
  refused. A command a shell still runs in the background is not a run of any session; whether an
  interrupt ends it was not measured, and it ends at the close.
- **One call can ask twice.** A path outside the session's location asks `external_directory` for its
  directory first, then its own action; decisions are kept by the request's id, so each is decided once.
  A `shell` call is the exception: it was decided whole before it ran, so its requests ask nobody.
- **A request refused with another.** When this host refuses one request, opencode refuses every other
  request of the same session still waiting, with the same words. Each such decision still pending here is
  ended, recorded as refused (`permission-decision-unavailable`, with the words the runtime refused it
  with), and never answered twice. The runtime also drops a session's waiting requests with its
  interrupt (measured on the pinned SDK: an answer sent afterwards finds no request). In each case the
  request was settled by the runtime before this host answered, so the answer that finds it gone is not
  reported as one that failed to arrive; an answer of this host's own that the server refuses still is.
- **Proven before the first prompt** (`opencodeReadBackProblem`, and the open in
  `src/host/opencode-process.ts`). Once the server's plugins are active, the server is read back: the
  session's rules are exactly this host's; every agent's rules end with them; no approval is saved; every
  plugin is the runtime's own or this host's pre-call gate (by its id and the source the server states
  for a plugin handed to `create`, `sdk`, both), and none turned off runs; the MCP servers are the session's; every
  configuration place it read is inside the session's home; and no model but the endpoint provider's is
  offered. Anything else refuses the open `opencode-gate-not-active`, naming what differed, and no prompt
  is sent. A planted allow rule and a second provider are each refused on the pinned SDK. The pre-call
  gate counts as there only when the server lists it and states it `active` (`opencodeGateNotActive`):
  one it states `failed`, or lists with no state, has a hook that decides nothing, and is read as missing
  (below). The pinned SDK's server states it `active` (`opencode-local.test.ts`).
- **The tools turned off** (`OPENCODE_DENIED_TOOLS`, one list the rules, the read-back, the census of the
  tools a model is offered and the gate all read). Each is denied by the rules, so the runtime never offers
  it, and a request naming one is refused without asking anyone:
  - `execute` (Code Mode) runs a program whose tool calls share its own call id. Denied, every tool is
    offered directly and each call keeps its own id in the record.
  - `question` waits on a form with no timeout; an agent asks through the controller's MCP server instead.
  - `experimental_image_generate` writes its image under a name it chooses after the call was asked.
  - `browser` is every browser tool's action; the browser's own plugin writes allow rules into the session
    when a browser attaches.
  - `opencode_session_rename`, `opencode_session_move`, `opencode_worktree_create`,
    `opencode_worktree_list` and `opencode_models` run without asking at all.
  - The artifact and schedule tools run without asking at all, and a schedule runs a prompt later, outside
    the queue a controller sends prompts into.
    Turning any of them back on needs a decision request that can say what it does. The built-in plugins
    behind the browser and the image, schedule, artifact and MCP-event tools are turned off in the
    configuration as well, so their code never runs.
- **Forms are cancelled.** A web search's provider choice and an MCP server's request for input each wait on
  a form with no timeout, which no interface of this host answers; each is cancelled as it is raised, and
  what asked fails with words.
- **The deadline.** opencode waits on a request with no timeout of its own, so the session's
  `decisionTimeoutMs` is the only deadline: a decision nobody gives ends refused at it, and the call does
  not run (shown on the pinned SDK).
- **The MCP spelling.** opencode names a server's tool `<server>_<tool>`, and a server's name and a tool's
  may each hold an underscore. The open refuses a server name opencode would rewrite, and one that with an
  `_` begins another's, so the gate reads the server out of a tool's name by the attached servers' names:
  exactly one that, with an `_`, begins the name maps it to `mcp__<server>__<tool>`. None keeps opencode's
  spelling, so a controller holds the call as a stranger's. It never splits on an underscore.
- **opencode's tools in the local gate** (`OPENCODE_TOOL_FAMILIES`): `edit` (the action the `write`,
  `edit`, `patch` and `opencode_worktree_remove` tools ask) through the jail, each path the request names
  checked one at a time, a relative one placed in the session's location; `read` and `external_directory`
  (`<directory>/*` read as the directory) through the protected set; `shell` through the shell rules, in the
  grammar of the shell this host names (`powershell` on Windows, or `cmd` where Windows PowerShell is not at
  its fixed path; `posix` elsewhere); `glob` and `grep` through the protected set. The variables a command's
  paths are read with are the agent's shell's. opencode's own reading of a line is a POSIX one whatever the
  shell, so where the shell is `cmd.exe` the commands its requests name can differ from what `cmd` runs;
  this host decides the whole line, in the `cmd` grammar, before it runs.
- **What the reused names mean on opencode.** Each is raised once per call, request or session:
  - `gate-unhooked-call`: a tool the model's provider ran itself (`session.tool.called` with
    `executed: true`), which raises no request.
  - `gate-hook-missing`: a call the server began to run with no decision of this host's behind it. The
    pre-call hook tells this host of every call the server begins (a held one by asking, any other by
    a notification), so such a call is named however it leaves: when it succeeds, when it fails, when
    its turn is interrupted, and at the close if it is still running. A success for a call this process
    never saw begin is one an earlier process ran, which the server states again to a resumed session,
    and is not named. At the open the same name says this host's pre-call gate is missing from the
    server's plugins, or is listed and not active (the server's own words for a failure in the detail),
    and the session opens; then no call is known to have begun, and a call is named on its success alone, as
    a shell line that names no command would be. One call the pinned SDK runs this way with the gate in
    place: `opencode_list_mcp_resources` asks about each MCP server it would list (the SDK's own
    source), so in a session with no server attached it asks about none, lists nothing, and is named
    (seen on a real model). What is kept for a call (its input, whether it was
    decided, whether it runs) is kept by its session and its id together, since one server runs a
    session and its subagents and a provider may hand two of them the same call id.
  - `gate-mode-widened`: the rules of one of the session's sessions changed after the open and are no
    longer this host's (`session.permissions`), or an answer this host never gave approved a request
    (`permission.replied`): one it had answered nothing about, or one it was still deciding, whose
    wait then ends, since nothing it decides can stop a call already approved. On the pinned SDK a
    session's rules are published only when something sets them (`Session.setPermissions`); a
    subagent's creation publishes none, so a subagent starting is no change of rules.
  - `gate-foreign-extension`: a plugin that is neither the runtime's own nor this host's pre-call gate
    loaded after the open (`plugin.updated`, after which the plugins are read again).
- **What it does not hold.**
  - A `webfetch` the gate allows follows the redirects the site sends, up to opencode's limit: the decision
    request names the URL asked for, and opencode holds each redirect only to the rules' denials, which
    this host's rules never make of a URL, so a redirect is followed without a request of its own.
  - A tool the model's provider runs itself raises no request, so it is named after the fact
    (`gate-unhooked-call`), never decided.
  - The workspace's `.opencode` and `.agents` folders are not protected: project configuration is off, so
    the server never loads them, but a session may write there.
  - opencode's process daemon, which runs the shell's commands, accepts its owner over a Unix socket or a
    named pipe registered under the session's home, with a token; it opens no port. A command the agent's
    shell runs could reach it, as the same user, and start a process through it, as the shell itself can.
  - A command the agent detaches from its shell on purpose was not measured on opencode. A command the
    session's shell still runs, in the foreground or the background, ends with the session, and so does
    a process such a command started and still waits on (both shown on the pinned SDK). The server's own
    close ends its shells and not what they started, and the host process then exits by itself, after
    which nothing on Windows is under it for a tree kill to find. So the close ends everything under the
    host process first, while it is still there to root the walk, and only then asks it to exit. On
    Windows that walk reads the process table through PowerShell, about a second at each close. Where
    the table cannot be read there, nothing under the host process is found, so its whole tree is ended
    at once, the host process with it, in place of asking it to exit.

opencode is advertised at `intercepted-with-residual` (`CONTROL_TIERS`).

## What is deliberately not covered

- `bypassPermissions` is composable, as the SDK's own `permissionMode` vocabulary. It travels wire
  to `readSessionRequest` to `src/host/agent-process.ts` and nowhere else, and
  `pins/permission-config.test.ts` holds three things:
  - no settings-file or rule-list option anywhere;
  - `permissionMode` only on that path;
  - `setPermissionMode` called from one module (by `session_configure`), and the other mid-session
    mutators uncalled, except one: `applyFlagSettings` is called once, by `setEffort`, with the
    single key `effortLevel`.

  The gate keeps its authority through `PreToolUse` in every mode. The package's own measurement of
  a hook deny surviving bypass is the unexercised probe above.

- The bypass flag is set only for a bypass start. A session started in `bypassPermissions` gets the
  SDK's `allowDangerouslySkipPermissions`, which the SDK names as the mode's requirement; a session
  started in any other mode does not. On Claude Code 2.1.284 the CLI refuses a switch into bypass
  for a session started without it ("the session was not launched with
  --dangerously-skip-permissions"), and the controller hears `session-configure-failed`. With the
  flag at start, the same switch is accepted. A controller that wants bypass asks for it when it
  opens the session.
- Plan mode does not move the decision. On Claude Code 2.1.284 a `PreToolUse` deny held under
  `plan` exactly as under `default`: the hook was asked for the call, the call did not run, and the
  model was told why.
- Both measurements above come from `agent-controls.live.test.ts`, run from inside an agent session.
  They are the CLI's own answers (a named refusal, and this hook's deny holding), not the enclosing
  session's; rerun them outside an agent session before relying on them for more than that.
- `permissionDecision: 'defer'` was evaluated and not adopted: it ends the query for a later
  resume, a different lifecycle from "hold, then continue with everything you knew".
- `outputFor` cannot render a hold: `holding` is excluded by the type, not by a branch. A branch
  that returned `{}` for it would be no opinion, which the CLI reads as allow, so the one state that
  could open the door is made unrepresentable rather than handled.
- Shell shapes the classifier lets through, each a known gap rather than a choice:
  - git's plumbing publish where only the boundary rules read: inside another program's words
    (`ssh build-host git send-pack origin main`), in a string an interpreter's heredoc runs
    (`os.system("git send-pack origin main")`), and after a backslash before a quote
    (`echo \" ; git send-pack origin main`), where the quote is read as opening a span, so the rest of
    the line is one word of `echo`'s. The same shapes with `git push` refuse as `git-push`.
  - a command word an expansion supplies whose program the line does not name, which is not guessed:
    a variable set outside the line (`$G push origin main`), a parameter (`$1 push`, `"$@" push`), a
    word an expansion only completes (`g$(echo it) push origin main`), and a variable a loop sets
    (`for G in git; do $G push origin main; done`).
  - a command word the line names that is not at a command position the reading reads: behind `!`
    (`G=git; ! $G push origin main`), behind assignments to the command
    (`G=git; FOO=1 $G push origin main`, `G=git; X=$(foo) $G push origin main`), and behind a launcher
    (`sudo $(echo git) push origin main`, `G=git; timeout 10 $G push origin main`), and as `eval`'s
    unquoted words (`G=git; eval $G push origin main`; the quoted `eval "$G push origin main"` refuses).
  - PowerShell's call operator on an expression (`& (Get-Command git) push origin main`,
    `$G = 'git'; & $G push origin main`), and `cmd`'s `%NAME%` as a command word
    (`%G% push origin main`).
  - a backslash before a newline, which a POSIX shell removes with the newline: `echo a\` with
    `# ; git push origin main` on the next line is one line to bash, which runs the push, while the
    comment stripper ends the command at the `#`.
  - a command word the line names through more than a name: a substitution whose last word is not the
    name (`$(echo git -C .) push origin main`, `$(echo git --no-pager) push origin main`,
    `$(echo git -c x=y) push origin main`); a value holding more than a name
    (`G="git push"; $G origin main`, `G="git -C ."; $G push origin main`); an assignment a shell
    inherits (`G=git bash -c '$G push origin main'`, `env G=git bash -c '$G push origin main'`,
    `bash -c "G=git; \$G push origin main"`); and a value set another way (`${X:-git} push origin main`,
    `G=gi; G+=t; $G push origin main`, `export G=git PATH; $G push origin main`,
    `printf -v G git; $G push origin main`).
  - a named command word behind `if`, `while` or `until` (`G=git; if $G push origin main; then :; fi`,
    `G=git; while $G push origin main; do :; done`).
  - git's plumbing publish behind a keyword, where only the boundary rules read it
    (`! git send-pack origin main`, `if git send-pack origin main; then :; fi`); the same shapes with
    `git push` refuse as `git-push`.
  - a quoted option or subcommand (`git reset "--hard"`, `git branch "-d" topic`, `gh pr "merge" 5`,
    `gh "pr" merge 5`), which the program reads as the option and the rules read as a word.
  - a ruled program's name as a launcher option's value, which takes the place of the command the
    launcher runs (`env -u gh git send-pack origin main`, `sudo -u az git send-pack origin main`).
  - the Azure CLI run as a Python module (`python -m azure.cli repos pr update --id 5 --status completed`),
    beside the raw REST call above.
  - a script the line writes to a file and then runs (`cat > ./x.py <<'EOF'` … `EOF`, then
    `python3 ./x.py`): a heredoc whose output ends in a plain file is file content, and what a file
    holds is not read as the command a later program may make of it.

## Where things live

| Path                                       | What                                                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `src/gate/gate.ts`                         | `permissionHooks()`: registration, the fail-closed wrappers, both deadlines                                       |
| `src/gate/call-decision.ts`                | `createCallDecision()`: the per-call decision every runtime's gate asks through, and the hold                     |
| `src/gate/decision.ts`                     | `Decision` (the SDK's `PermissionResult`) and `readDecision`, the total parser; `TOOL_KINDS`; `SHELL_DIALECTS`    |
| `src/gate/tool-kind.ts`                    | `claudeToolKind`, `codexToolKind`, and each runtime's shell dialect                                               |
| `src/gate/codex-request.ts`                | Codex's hook event read as a decision request                                                                     |
| `src/gate/patch.ts`                        | The files a patch's header lines name                                                                             |
| `src/gate/hook-exchange.ts`                | The hook channel's exchange, and the hook's two outputs                                                           |
| `src/bin/hook.ts`                          | `periscope hook codex`, the command Codex runs as its hook                                                        |
| `src/host/hook-channel.ts`                 | The per-session pipe or socket a runtime's hook asks over                                                         |
| `src/host/codex-hook.ts`                   | The hook in the Codex home: its lines, its shim, its probe, its listing and its trust write                       |
| `src/host/codex-gate.ts`                   | One Codex session's gate                                                                                          |
| `src/host/codex-approvals.ts`              | Codex's approvals through the per-call decision                                                                   |
| `src/host/qwen-home.ts`                    | A Qwen Code session's home and system-scope settings, their ask rules, and the read-back                          |
| `src/host/qwen-gate.ts`                    | One Qwen Code session's gate: the ask, its answer, the deadline order and the residual                            |
| `src/host/pi-extension.ts`                 | The extension pi loads: its configuration, its hello, its MCP servers and its call handlers                       |
| `src/host/pi-gate.ts`                      | One pi session's gate: the channel, the hello, the check for code this host did not load                          |
| `src/gate/pi-request.ts`                   | pi's `tool_call` event read as a decision request                                                                 |
| `src/host/pi-home.ts`                      | The pi base: its agent home's files, a session's run directory, a resume resolved to its file                     |
| `src/host/opencode-home.ts`                | An opencode session's home, its two environments, its rules and configuration, and the read-back                  |
| `src/host/opencode-gate.ts`                | One opencode session's gate: each request, its answer, a request refused with another, the degrades               |
| `src/host/opencode-host.ts`                | An opencode session's host process: the server in its own memory, its fixed calls, no listener                    |
| `src/host/codex-gate-watch.ts`             | The residual, watched and named as it happens                                                                     |
| `src/gate/outcome.ts`                      | `GateOutcome` (`holding`, `allow`, `deny`, `refused`, `expired`) to transitions, pure; `recordGateOutcome`        |
| `src/gate/escalate.ts`                     | `escalatingDecider()`: status before body, `EscalationUnavailable`; the HTTP lane the link does not carry         |
| `src/gate/local.ts`                        | `localGate()`: the host's own offline refusal; pure, synchronous, total                                           |
| `src/gate/jail.ts`                         | The path jail and the protected-path check; `pathFromToolInput`, `commandFromToolInput`                           |
| `src/gate/shell.ts`, `src/gate/command.ts` | `classifyShellCommand` over `parseCommand`'s parsed shape                                                         |
| `src/host/paths.ts`                        | `credentialPaths(env)` and `nodePathResolver`: the one source of the protected set and the token cache's location |
| `src/host/host.ts`                         | Where the gate is composed onto a session, and the `grantOnAllow` and `settingSources` refusal                    |
| `src/pins/permission-config.test.ts`       | The shadowing-lane pin, compile and scan halves                                                                   |
| `src/gate/gate.live.test.ts`               | The live probes, skipped unless `PERISCOPE_LIVE=1`                                                                |
