/**
 * Parsing a shell command into invocations, so the classifier can classify a shape instead of
 * grepping a string.
 *
 * Why this file exists. A classifier that reads the raw command string produces three defects:
 * a Python heredoc is refused because a boundary word sits in a code comment; `git -C <path>
 * status` is refused as an unrecognised verb because global flags before the subcommand defeat
 * the verb finder; and `gh pr create` is refused as `gh pr merge` because the word appears in the
 * PR body prose — so any body discussing the landing is unpublishable by an agent. All three are
 * one defect: text that the shell will never execute is read as if it were the command.
 *
 * The fix is structural, not a longer pattern. Data payloads are separated here, by construction,
 * and the classifier is only ever handed what is left. Masking them out afterwards fails open the
 * moment the masker misjudges a shape; separating them fails the other way — anything this parser
 * cannot confidently classify as data stays in the scan.
 *
 * The direction is absolute: this narrows what is scanned, never what is denied. Every ambiguity
 * — an unbalanced quote, an unterminated heredoc, a shape this file does not recognise — resolves by
 * leaving the text in the scan. A false refusal costs one human click; a false allow costs the
 * invariant.
 *
 * This is not a shell. It does not know operator precedence, expansion, or `$IFS`; it knows where
 * a command can begin and which argument positions are provably inert data. A general parser would be
 * a larger surface with more ways to be wrong, and the classifier does not need one.
 */

import type { ShellDialect } from './decision.js';

/** A flag that appears before the verb, with its argument when the grammar gives it one. */
export interface GlobalFlag {
  readonly flag: string;
  /** The following token, when this flag's argument is mandatory. Null otherwise. */
  readonly argument: string | null;
}

/**
 * One invocation at a command position.
 *
 * `verb` is null when the invocation has no provable verb — bare `git`, flags and then nothing. That
 * is a refusable state, not a missing value: a call whose verb cannot be determined cannot be shown
 * to be safe.
 */
export interface Invocation {
  /** The command word with any path and `.exe`, `.cmd` or `.bat` stripped, lower-cased. `''` for an empty segment. */
  readonly program: string;
  readonly globalFlags: readonly GlobalFlag[];
  readonly verb: string | null;
  /** Everything after the verb that is not a separated data payload. Quotes preserved. */
  readonly args: readonly string[];
  /** Message arguments and heredoc bodies proven inert. Never handed to the classifier. */
  readonly dataPayloads: readonly string[];
}

export interface ParsedCommand {
  readonly invocations: readonly Invocation[];
  /**
   * Everything the shell could actually execute, reassembled — comments and inert data payloads
   * removed, separators preserved so a pattern spanning a compound still matches.
   *
   * It is the raw command minus provable non-code, never a summary of it. The classifier reads the
   * invocations and the residual words, not this text; it is kept for an embedder that scans the
   * command's text itself.
   */
  readonly scannable: string;
  /** True when a shell interpreter or eval token is present anywhere. See `INTERPRETER_NAMES`. */
  readonly hasInterpreter: boolean;
  /**
   * The POSIX reading with each escaped blank joined into its word (`C:/Program\ Files/…` one path, and
   * `a\ #` one word whose `#` opens no comment), and an interpreter's double-quoted script read as the
   * shell hands it on (`\\` there is one backslash), when that changes the words. The classifier refuses when
   * either reading refuses, so the second reading can only add a refusal: a word that begins with an
   * escaped blank is read both ways.
   * @internal
   */
  readonly escapedReading?: ParsedCommand;
  /**
   * Each command word an expansion supplies whose program the command line itself names, with the words
   * after it, at any depth: `$(echo git) push origin x`, `G=git; $G push`. A POSIX reading's only;
   * absent when there is none.
   * @internal
   */
  readonly expandedCommands?: readonly ExpandedCommand[];
  /**
   * The body of each heredoc fed to a program that is neither a shell nor a data receiver (`python -`,
   * `node`, an unknown executor), whole, with each line's `#` comments blanked. Such a program may run a
   * string in it as a command (`os.system("git push origin main")`), and only the body read whole shows
   * that string's words in order. A POSIX reading's only; absent when there is none.
   * @internal
   */
  readonly foreignHeredocBodies?: readonly string[];
  /**
   * Each command whose program word is not one plain name, as written from that word on: a quoted string or a
   * call such as `os.system("git push origin main")` that lands at a command position. No program by such a name
   * runs, but the words inside it are what a script around it runs, so the classifier reads them. Absent when there
   * is none.
   * @internal
   */
  readonly unnamedProgramCommands?: readonly string[];
}

/**
 * A command word an expansion supplies, read as the program the command line names for it: a
 * substitution that prints the name (`$(echo git)`, `$(which git)`, `` `command -v gh` ``) or a variable
 * the line assigned it to earlier (`G=git; $G`).
 * @internal
 */
export interface ExpandedCommand {
  /** The named program, as `programNameOf` reads a command word. */
  readonly program: string;
  /** The words after the command word. */
  readonly words: readonly string[];
}

/**
 * Tokens that execute a string argument.
 *
 * Their presence inverts the tokenizer. Normally a quoted span is one argument, so
 * `bash -c "git push origin main"` puts `git` in the middle of an argument and never at a command
 * position. Handed to one of these, that quoted span is shell, so when any of them appears the quote
 * characters themselves become separators and the nested command lands at a command position where
 * the classifier can see it. Without this inversion, nesting smuggles.
 *
 * A closed, named set — extend by named entry, never by wildcard. Path components are stripped and
 * `.exe`, `.cmd` or `.bat` dropped, so `C:\Windows\System32\cmd.exe` fires and `deploy.sh` does not: running a script
 * file was never scannable at this layer, and pretending otherwise would be a claim the code cannot
 * keep.
 */
export const INTERPRETER_NAMES: readonly string[] = [
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'pwsh',
  'powershell',
  'cmd',
  'xargs',
  'eval',
  'source',
  'iex',
  'icm',
  'invoke-expression',
  'invoke-command',
];

/**
 * Where a new command can begin. Punctuation only; the keyword openers are separate.
 *
 * `{` and `}` are members because `if (…) { git send-pack … }` otherwise never reached a command
 * position at all — the same hole `do`/`then` closed for loops.
 */
const SEPARATORS = new Set(['|', '&', ';', '(', ')', '`', '<', '>', '{', '}', '\n', '\r']);

/**
 * Where a top-level segment ends, for deciding which invocation is receiving a heredoc.
 *
 * This is a different set from `SEPARATORS`, and confusing the two is a real defect: with the
 * wider set, `cat > notes.txt <<BODY` is read wrongly — the redirect ends the segment, so the
 * receiver reads as `notes.txt` rather than `cat`, and a heredoc that is plainly file content is
 * scanned as command text. A redirect changes where output goes; it does not start a new command,
 * so it must not end the segment that owns the heredoc.
 */
const SEGMENT_SEPARATORS = new Set(['|', '&', ';', '(', ')', '`', '\n', '\r']);

/**
 * Shell keywords that open a command position without being punctuation.
 *
 * More separators and more openers can only ever create more command positions, so strictly more
 * invocations reach the classifier and strictly more are refused. Widening this set is structurally
 * incapable of admitting something that is refused today.
 */
const OPENER_KEYWORDS = new Set(['do', 'then', 'else', 'elif']);

/** Receivers whose heredoc body is file content, never command text. */
const DATA_RECEIVERS = new Set(['cat', 'tee']);

/** Receivers whose heredoc body is a script of commands, read line by line as commands are. */
const HEREDOC_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell']);

/**
 * Programs whose message flags carry prose. The `gh` entries are keyed on `pr create`/`pr edit`, the `az`
 * entries on `repos pr create`/`repos pr update`.
 */
const MESSAGE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  git: ['-m', '--message'],
  gh: ['-t', '--title', '-b', '--body'],
  az: ['--title', '--description', '-d', '--merge-commit-message'],
};

const INLINE_MESSAGE_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  git: ['--message='],
  gh: ['--title=', '--body='],
  az: ['--title=', '--description=', '--merge-commit-message='],
};

/**
 * Message flags whose value is every word up to the next option (`endsVariadicRun`), not one token: `az`'s `--description`
 * takes `"line one" "line two"` as two paragraphs. Each inert literal in the run is data; anything else
 * stays in the scan, as one word after any other message flag does.
 */
const VARIADIC_MESSAGE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  az: ['--description', '-d'],
};

/** Does `words` hold `sequence` as adjacent entries? */
function holdsAdjacent(words: readonly string[], sequence: readonly string[]): boolean {
  for (let i = 0; i + sequence.length <= words.length; i += 1) {
    if (sequence.every((word, offset) => words[i + offset] === word)) return true;
  }
  return false;
}

/** `az repos pr create` or `az repos pr update`, read from the words that are not options. */
function isAzurePullRequestWrite(tokens: readonly string[]): boolean {
  const words = tokens.filter((token) => !token.startsWith('-'));
  return holdsAdjacent(words, ['repos', 'pr', 'create']) || holdsAdjacent(words, ['repos', 'pr', 'update']);
}

/**
 * Git global flags whose following token is their argument rather than the verb.
 *
 * Deliberately not here: `--exec-path`. Bare `git --exec-path` prints and exits, so its argument
 * is optional and only legal in the `=` form — consuming the next token would swallow a real verb and
 * under-refuse. The set is exactly the flags whose argument is mandatory; one added by resemblance
 * rather than by grammar is a hole.
 */
const GIT_FLAGS_TAKING_AN_ARGUMENT = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/** Read-only terminal flags: git prints and exits, so they are the verb rather than a skipped flag. */
const TERMINAL_GIT_FLAGS = new Set(['--version', '--help']);

// ---------------------------------------------------------------------------

/**
 * The command word with any directory prefix and a trailing `.exe`, `.cmd` or `.bat` removed, lower-cased.
 * Windows runs a program through any of the three: `az` is `az.cmd`, and a `git.cmd` shim runs git.
 */
export function programNameOf(token: string): string {
  const bare = token.replace(/^["']|["']$/g, '');
  const lastSeparator = Math.max(bare.lastIndexOf('/'), bare.lastIndexOf('\\'));
  const component = lastSeparator >= 0 ? bare.slice(lastSeparator + 1) : bare;
  const withoutExtension = /\.(?:exe|cmd|bat)$/i.test(component) ? component.slice(0, -4) : component;
  return withoutExtension.toLowerCase();
}

/**
 * Does this word end a variadic message run? `az`'s argument parser ends one on a word that starts with
 * `-` once the shell has removed its quotes and holds no space, so a quoted option name (`"--status"`)
 * ends it as a bare one does, and a quoted paragraph that starts with a dash (`"- fixed it"`) does not.
 */
function endsVariadicRun(word: string): boolean {
  const received = word.replace(/["']/g, '');
  return received.startsWith('-') && !received.includes(' ');
}

/**
 * Is this token provably a literal that cannot expand?
 *
 * Parsing does not make a payload safe, and this is where that is enforced. A single-quoted span
 * is literal by grammar in both POSIX shells and PowerShell. A double-quoted span is literal only
 * without `$` or a backtick, because both shells expand `"$(git push …)"` inside double quotes — so
 * an interpolating message argument stays in the scan and is classified like any other command text.
 * A bare argument is never inert.
 */
export function isInertLiteral(token: string): boolean {
  if (token.length < 2) return false;
  const quote = token[0];
  if (quote !== '"' && quote !== "'") return false;
  if (token[token.length - 1] !== quote) return false;
  if (quote === "'") return true;
  return !token.includes('$') && !token.includes('`');
}

/**
 * Drop `#`-to-end-of-line comments at word position, outside quotes.
 *
 * This is the precise fix for the comment-in-heredoc defect. A boundary word inside `# don't do X`
 * cannot be executed by anything, yet a raw-string classifier reads it as command text and refuses
 * a benign script. `#` opens a comment at word position in sh, PowerShell, Python, Perl, Ruby and
 * PHP — it cannot open one mid-token (`a#b` is one word) and it cannot survive a quote, so both
 * conditions are checked rather than assumed.
 *
 * Narrowing what is scanned, again: a comment cannot invoke anything, so removing it cannot admit
 * an invocation. A `#` inside a quoted span is left alone, because a quoted span may be an argument
 * to an interpreter and interpreters do not honour this parser's idea of a comment.
 */
export function stripComments(command: string): string {
  return stripPosixComments(command, false);
}

/** The characters a backslash escapes inside a POSIX double-quoted span. */
const DOUBLE_QUOTE_ESCAPES: ReadonlySet<string> = new Set(['"', '\\', '$', '`']);

/**
 * `stripComments`, with a POSIX shell's escapes read when `escapes` is set. Outside a quote, a blank
 * after an unpaired backslash is part of the word before it, so it starts no word and a `#` after it is
 * mid-word, as bash reads `echo a\ # ; git push` (one word `a #`, then the push); a backslash before a
 * quote there is not read as an escape, so the quote still opens a span, the reading that scans more.
 * Inside a double-quoted span a backslash escapes `"`, `\`, `$` and a backtick, so `\"` does not close
 * the span: `echo "a \" # " ; git push` is one argument and then the push. A single-quoted span has no
 * escapes. Not part of the gate's barrel.
 * @internal
 */
export function stripPosixComments(command: string, escapes: boolean): string {
  let result = '';
  let quote = '';
  let atWordStart = true;
  let backslashes = 0;

  for (let i = 0; i < command.length; i += 1) {
    const character = command[i] as string;

    if (quote !== '') {
      result += character;
      if (escapes && quote === '"' && character === '\\' && DOUBLE_QUOTE_ESCAPES.has(command[i + 1] ?? '')) {
        result += command[i + 1] as string;
        i += 1;
        continue;
      }
      if (character === quote) quote = '';
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      result += character;
      atWordStart = false;
      backslashes = 0;
      continue;
    }

    if (character === '#' && atWordStart) {
      // Skip to the end of the line; the newline itself survives because it is a separator.
      while (i < command.length && command[i] !== '\n') i += 1;
      if (i < command.length) result += '\n';
      atWordStart = true;
      backslashes = 0;
      continue;
    }

    result += character;
    const escapedBlank = escapes && backslashes % 2 === 1 && (character === ' ' || character === '\t');
    backslashes = character === '\\' ? backslashes + 1 : 0;
    atWordStart =
      !escapedBlank &&
      (character === ' ' ||
        character === '\t' ||
        character === '\n' ||
        character === '\r' ||
        SEPARATORS.has(character));
  }

  return result;
}

/**
 * Drop PowerShell's comments: a `<# … #>` block, which ends at its own `#>` and lets the line go on,
 * and a `#` at word position, which runs to the end of the line. Outside quotes a backtick escapes the
 * next character, so `` `# `` is not a comment; inside double quotes a backtick escapes the next
 * character and `""` is a quote, and inside single quotes `''` is a quote, so a quote that closes in
 * neither grammar's sense does not end the span early.
 *
 * The POSIX reading of the same text sees `<#` as a redirection followed by a comment to the end of
 * the line, which hides `<# note #> git push` from every later check. That is why a PowerShell command
 * is read both ways and refused when either reading refuses. An unterminated `<#` is left in place:
 * the reading that scans more.
 */
export function stripPowerShellComments(command: string): string {
  let result = '';
  let quote = '';
  let atWordStart = true;

  for (let i = 0; i < command.length; i += 1) {
    const character = command[i] as string;

    if (quote === "'") {
      result += character;
      if (character === "'") {
        if (command[i + 1] === "'") {
          result += "'";
          i += 1;
        } else quote = '';
      }
      continue;
    }

    if (quote === '"') {
      result += character;
      if (character === '`' && i + 1 < command.length) {
        result += command[i + 1] as string;
        i += 1;
      } else if (character === '"') {
        if (command[i + 1] === '"') {
          result += '"';
          i += 1;
        } else quote = '';
      }
      continue;
    }

    if (character === '`' && i + 1 < command.length) {
      result += character + (command[i + 1] as string);
      i += 1;
      atWordStart = false;
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      result += character;
      atWordStart = false;
      continue;
    }

    if (character === '<' && command[i + 1] === '#') {
      const close = command.indexOf('#>', i + 2);
      if (close === -1) {
        // Unterminated: kept, and its `#` is not read as a comment either, so the rest stays scanned.
        result += '<#';
        i += 1;
        atWordStart = false;
        continue;
      }
      // The block is replaced by a space, so the words on either side stay apart.
      result += ' ';
      i = close + 1;
      atWordStart = true;
      continue;
    }

    if (character === '#' && atWordStart) {
      while (i < command.length && command[i] !== '\n') i += 1;
      if (i < command.length) result += '\n';
      atWordStart = true;
      continue;
    }

    result += character;
    atWordStart =
      character === ' ' ||
      character === '\t' ||
      character === '\n' ||
      character === '\r' ||
      SEPARATORS.has(character);
  }

  return result;
}

/**
 * A `cmd.exe` command as the shared tokenizer can read it: what `cmd.exe` itself would run.
 *
 * Three rules differ from a POSIX shell's, and each would hide text from the POSIX reading. Outside
 * double quotes a caret escapes the next character, so `git pu^sh` runs `git push`: the caret is
 * removed and the character kept. A single quote is no quote at all, so `echo 'a & git push'` runs
 * `git push` after the `&`: each one is read as a space. And `#` opens no comment, so nothing is
 * stripped. Inside double quotes a caret is an ordinary character. There is no heredoc to set aside.
 * Every difference is resolved toward scanning more text, never less.
 */
export function readCmdCommand(command: string): string {
  let result = '';
  let quoted = false;
  for (let i = 0; i < command.length; i += 1) {
    const character = command[i] as string;
    if (character === '"') {
      quoted = !quoted;
      result += character;
      continue;
    }
    if (!quoted && character === '^' && i + 1 < command.length) {
      result += command[i + 1] as string;
      i += 1;
      continue;
    }
    result += !quoted && character === "'" ? ' ' : character;
  }
  return result;
}

/**
 * Split into tokens, with separators preserved as their own single-character tokens.
 *
 * `quotesAreSeparators` is the interpreter inversion: when set, the quote characters that delimit a
 * payload become separators, not merely token breaks, so an interpreter's quoted payload starts at
 * a command position and the classifier can see the invocation inside it. A token break alone would
 * not be enough: `bash -c "git send-pack …"` would put `git` immediately after `-c`, which is an
 * argument position, and the verb allowlist only reads invocations at command positions.
 *
 * Inside a delimited payload a quote of the other kind is the nested command's own quoting and stays
 * inside its token: `bash -c "git branch 'topic' -d"` must reach the classifier as one segment, or a
 * quoted argument splits a segment-scoped rule between the verb and its flag. The delimiter itself
 * always closes the payload, even inside such a nested quote, so text after it is never swallowed
 * into a token and stays in the scan.
 *
 * An unbalanced quote does not fail: it falls through to the end of the input as one long token,
 * which keeps its text in the scan. Failing would have to choose a direction, and the only safe
 * direction is the one that scans more.
 *
 * Inside a delimited payload a `#` at word start opens a comment to the end of the line, as the
 * interpreter receiving the payload reads it. `stripComments` leaves quoted spans alone because a
 * quoted span may be data; once the inversion has decided a span is a nested command, the nested
 * shell's own comment rule applies, so `bash -c "git status # push"` scans `git status` and
 * nothing else, exactly as the same text does outside the quotes.
 */
export function tokenize(command: string, quotesAreSeparators = false): string[] {
  return splitWords(command, quotesAreSeparators, false, false);
}

/**
 * The index just past the expansion that opens at `start` (`$( … )`, `${ … }`, or a backtick and its
 * pair), or -1 when it does not close before the end of its line. Inside one a quoted span is skipped,
 * so a closer inside quotes does not end it; where quotes are separators (an interpreter is named) a
 * quote ends the attempt instead, and the text is split as it always is.
 */
function expansionEnd(characters: readonly string[], start: number, quotesAreSeparators: boolean): number {
  const backtick = characters[start] === '`';
  const open = backtick ? '`' : (characters[start + 1] as string);
  const close = backtick ? '`' : open === '(' ? ')' : '}';
  let depth = 0;
  let quote = '';
  for (let i = start + (backtick ? 1 : 2); i < characters.length; i += 1) {
    const character = characters[i] as string;
    if (character === '\n' || character === '\r') return -1;
    if (quote !== '') {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      if (quotesAreSeparators) return -1;
      quote = character;
      continue;
    }
    if (character === close && depth === 0) return i + 1;
    if (backtick) continue;
    if (character === open) depth += 1;
    else if (character === close) depth -= 1;
  }
  return -1;
}

/** Does an expansion open at this character: a `$( … )`, a `${ … }` or a backtick? */
const opensExpansion = (characters: readonly string[], index: number): boolean =>
  characters[index] === '`' ||
  (characters[index] === '$' && (characters[index + 1] === '(' || characters[index + 1] === '{'));

/**
 * Programs whose output is the name they are given, or the path of the program they are given: in a
 * substitution, `$(echo git)`, `$(which git)` and `$(command -v gh)` print a name the line can see.
 */
const NAME_PRINTERS: ReadonlySet<string> = new Set(['echo', 'printf', 'which', 'command', 'type', 'where']);

/**
 * The program a substitution's text prints, read from its last word, when the text is one command of a
 * program that prints a name (`echo git`, `which git`, `command -v gh`). Null for anything else: what
 * other text prints is not visible on the line.
 */
function printedName(text: string): string | null {
  const tokens = tokenize(text);
  if (tokens.length < 2) return null;
  if (tokens.some((token) => (token.length === 1 && SEPARATORS.has(token)) || OPENER_KEYWORDS.has(token)))
    return null;
  if (!NAME_PRINTERS.has(programNameOf(tokens[0] as string))) return null;
  return programNameOf(tokens.at(-1) as string);
}

/**
 * The program a word names when the command line makes it visible: a word that is one substitution,
 * quoted or not, of text that prints a name (`$(echo git)`, `` `which git` ``, `"$(command -v gh)"`), or
 * one variable (`$G`, `${G}`, `"$G"`) the line assigned a name to earlier. Null for any other expansion
 * (`$DOCKER`, `$1`, `"$@"`, `g$(echo it)`): its program is not on the line, so it is not guessed.
 */
function visibleProgram(word: string, assigned: ReadonlyMap<string, string>): string | null {
  const inner = word.length >= 2 && word.startsWith('"') && word.endsWith('"') ? word.slice(1, -1) : word;
  const characters = [...inner];
  if (opensExpansion(characters, 0) && expansionEnd(characters, 0, false) === characters.length) {
    if (characters[0] === '`') return printedName(characters.slice(1, -1).join(''));
    if (characters[1] === '(') return printedName(characters.slice(2, -1).join(''));
  }
  const variable = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(inner);
  if (variable === null) return null;
  return assigned.get((variable[1] ?? variable[2]) as string) ?? null;
}

/** Keywords that assign the variables after them in the shell running the line. */
const ASSIGNING_KEYWORDS: ReadonlySet<string> = new Set([
  'export',
  'declare',
  'local',
  'readonly',
  'typeset',
]);

/**
 * Record the variables a command position assigns in the shell itself: a statement of assignments
 * (`G=git`) or one behind `export` and its kin (`export G=git`). A value the line can read the program of
 * is kept under its name (a name, a path, a quoted name, or a substitution that prints one); any other
 * value forgets the variable. Assignments before a command (`G=git cmd`) are that command's alone.
 */
function recordAssignments(position: readonly string[], assigned: Map<string, string>): void {
  const keyword = ASSIGNING_KEYWORDS.has(position[0] as string);
  const words = keyword ? position.slice(1) : position;
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
  if (!words.every((word) => assignment.test(word) || (keyword && word.startsWith('-')))) return;
  for (const word of words) {
    const match = assignment.exec(word);
    if (match === null) continue;
    const [, name, value] = match as unknown as [string, string, string];
    const named = /[$`]/.test(value) ? visibleProgram(value, assigned) : programNameOf(value);
    if (named === null || named === '') assigned.delete(name);
    else assigned.set(name, named);
  }
}

/** The text inside each expansion in a word (`$( … )`, `${ … }`, a backtick pair), outside single quotes. */
function expansionBodies(word: string): string[] {
  const characters = [...word];
  const bodies: string[] = [];
  let quote = '';
  for (let i = 0; i < characters.length; i += 1) {
    const character = characters[i] as string;
    if (quote === "'") {
      if (character === "'") quote = '';
      continue;
    }
    if (character === "'" && quote === '') quote = "'";
    else if (character === '"') quote = quote === '"' ? '' : '"';
    else if (opensExpansion(characters, i)) {
      const end = expansionEnd(characters, i, false);
      if (end === -1) continue;
      bodies.push(characters.slice(i + (character === '`' ? 1 : 2), end - 1).join(''));
      i = end - 1;
    }
  }
  return bodies;
}

/** The characters a redirection operator is made of after its first `<` or `>`: `>>`, `>&`, `>|`, `<<`. */
const REDIRECTION_TAIL: ReadonlySet<string> = new Set(['<', '>', '&', '|']);

/**
 * A command's tokens split into command positions as a POSIX shell starts a command: at a separator, and
 * at `do`, `then`, `else` or `elif` when one is the first word of a position. A redirection (`> out`,
 * `< in`, `2>&1`, `<<EOF`) belongs to the command it sits in, and the word after it names a file, not a
 * command: `G=git; echo hi > $G` runs `echo`, and `> out $G push` runs `$G`. The expansion reading's
 * alone: the split reading starts a command at every `<`, `>` and keyword, the reading that scans more.
 */
function commandPositions(tokens: readonly string[]): string[][] {
  const positions: string[][] = [];
  let position: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === '<' || token === '>') {
      let next = i + 1;
      while (next < tokens.length && REDIRECTION_TAIL.has(tokens[next] as string)) next += 1;
      const target = tokens[next];
      // The target is skipped; a separator where one would be is left to end the position.
      i = target !== undefined && !(target.length === 1 && SEPARATORS.has(target)) ? next : next - 1;
      continue;
    }
    if (token.length === 1 && SEPARATORS.has(token)) {
      if (position.length > 0) positions.push(position);
      position = [];
    } else if (position.length === 0 && OPENER_KEYWORDS.has(token.toLowerCase())) continue;
    else position.push(token);
  }
  if (position.length > 0) positions.push(position);
  return positions;
}

/**
 * Each command word an expansion supplies whose program the line names, with the words after it, at every
 * command position and inside every expansion's text, read with each expansion kept inside its word as
 * the shell reads a word before expanding it: `$(echo git) push origin x` is the word `$(echo git)` and
 * then `push origin x`, where the split reading has `)` end a command and `push` begin one. The line is
 * read in order, so a variable is named only by an assignment before it; the text inside an expansion
 * sees the assignments made before it.
 */
function expansionCommands(
  text: string,
  quotesAreSeparators: boolean,
  escapes: boolean,
  assigned: Map<string, string> = new Map(),
): ExpandedCommand[] {
  const tokens = splitWords(text, quotesAreSeparators, escapes, true);
  const found: ExpandedCommand[] = [];
  for (const position of commandPositions(tokens)) {
    for (const body of position.flatMap(expansionBodies)) {
      const nested = tokenize(body).some((word) => INTERPRETER_NAMES.includes(programNameOf(word)));
      found.push(...expansionCommands(body, nested, escapes, new Map(assigned)));
    }
    const program = visibleProgram(position[0] as string, assigned);
    if (program !== null) found.push({ program, words: position.slice(1) });
    recordAssignments(position, assigned);
  }
  return found;
}

/**
 * Does this character, after an escaped blank, continue the word? A `#` does: the escaped blank started
 * no word, so the `#` is mid-word and opens no comment.
 */
function continuesWord(character: string | undefined): boolean {
  return (
    character !== undefined &&
    character !== ' ' &&
    character !== '\t' &&
    character !== '\n' &&
    character !== '\r' &&
    !SEPARATORS.has(character)
  );
}

/**
 * `tokenize`, with a POSIX shell's escaped blank read when `escapes` is set: outside a quote, a
 * backslash before a blank that continues the word joins the word, as `C:/Program\ Files/…` is one path
 * to bash. Read only where it splits words: `\\` is a pair, so its second backslash escapes nothing, and a
 * blank before a separator or the end is left as it was. Inside an interpreter's payload a `#` after an
 * escaped blank is joined into the word too, so it opens no comment there either. PowerShell and cmd.exe
 * read a backslash as an ordinary character, so only the POSIX reading sets it.
 *
 * With `keepExpansions` set, a `$( … )`, `${ … }` or backtick pair outside a quote is kept inside the word
 * it sits in rather than split at its brackets, for `expansionCommands`.
 */
function splitWords(
  command: string,
  quotesAreSeparators: boolean,
  escapes: boolean,
  keepExpansions: boolean,
): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote = '';
  let nested = '';
  let skippingComment = false;

  const flush = (): void => {
    if (current !== '') tokens.push(current);
    current = '';
  };

  const characters = [...command];
  for (let i = 0; i < characters.length; i += 1) {
    const character = characters[i] as string;
    if (quotesAreSeparators) {
      if (skippingComment) {
        if (character !== '\n') continue;
        skippingComment = false;
      }
      if (character === '"' || character === "'") {
        if (quote === '') {
          flush();
          tokens.push('\n');
          quote = character;
          continue;
        }
        if (character === quote) {
          flush();
          tokens.push('\n');
          quote = '';
          nested = '';
          continue;
        }
        nested = nested === character ? '' : character;
        current += character;
        continue;
      }
      if (nested !== '') {
        current += character;
        continue;
      }
      if (quote !== '' && character === '#' && current === '') {
        skippingComment = true;
        continue;
      }
    } else if (quote !== '') {
      current += character;
      if (
        escapes &&
        quote === '"' &&
        character === '\\' &&
        DOUBLE_QUOTE_ESCAPES.has(characters[i + 1] ?? '')
      ) {
        current += characters[i + 1] as string;
        i += 1;
        continue;
      }
      if (character === quote) quote = '';
      continue;
    } else if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }

    if (keepExpansions && opensExpansion(characters, i)) {
      const end = expansionEnd(characters, i, quotesAreSeparators);
      if (end !== -1) {
        current += characters.slice(i, end).join('');
        i = end - 1;
        continue;
      }
    }

    if (escapes && character === '\\') {
      const next = characters[i + 1];
      if (next === '\\') {
        current += '\\\\';
        i += 1;
        continue;
      }
      if ((next === ' ' || next === '\t') && continuesWord(characters[i + 2])) {
        current += next;
        i += 1;
        continue;
      }
    }

    if (SEPARATORS.has(character)) {
      flush();
      tokens.push(character);
      continue;
    }

    if (character === ' ' || character === '\t') {
      flush();
      continue;
    }

    current += character;
  }

  flush();
  return tokens;
}

// ---------------------------------------------------------------------------

/** A blank, as bash skips one between a redirect operator and its word. */
const isBlank = (character: string | undefined): boolean => character === ' ' || character === '\t';

/** What ends an unquoted word: a blank, a newline, or an operator character. */
const ENDS_A_WORD: ReadonlySet<string> = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);

/** A `<<` or `<<-` redirect, and the body bash reads for it. */
interface Heredoc {
  /** Where the operator starts. */
  readonly operator: number;
  /** The delimiter as bash compares it: the operator's word with its quotes and backslashes removed. */
  readonly delimiter: string;
  /** `<<-`: a line's leading tabs are stripped before it is compared with the delimiter. */
  readonly stripTabs: boolean;
  /** Inside a substitution, a process substitution, a subshell or a brace group. */
  readonly nested: boolean;
  /** The operator's line begins where a command can: no quote, substitution or continuation is open before it. */
  readonly lineStartsClean: boolean;
  /** The body begins on the next line: no quote, substitution or continuation runs past the operator's line. */
  readonly bodyFollowsLine: boolean;
  /** The body's first character. */
  readonly bodyStart: number;
  /** Where bash ends the body: the start of the line equal to the delimiter, or the end of the text. */
  readonly end: number;
  /** Where the body ends when each line is compared with its blanks trimmed; never after `end`. */
  readonly trimmedEnd: number;
  /** A line equal to the delimiter ends the body; an unclosed body runs to the end of the input. */
  readonly closed: boolean;
}

type PendingHeredoc = Pick<Heredoc, 'operator' | 'delimiter' | 'stripTabs' | 'nested' | 'lineStartsClean'>;

/** A `<<<` redirect and the word it hands its program. */
interface HereString {
  readonly operator: number;
  /** The word as its program receives it, its quotes removed. */
  readonly text: string;
  readonly nested: boolean;
  readonly lineStartsClean: boolean;
}

interface CommandFrame {
  readonly kind: 'command';
  /** What ends it: `)` for `$(`, `<(`, `>(` and a subshell, a backtick for a backtick substitution, nothing at the top. */
  readonly closer: string;
  readonly nested: boolean;
  /** Brace groups open in it. */
  braces: number;
  /** Heredocs whose operator has been read and whose body starts after the next newline. */
  pending: PendingHeredoc[];
}

type ScanFrame =
  | CommandFrame
  | { readonly kind: 'single' | 'ansi' | 'double' }
  | { readonly kind: 'parameter'; depth: number }
  | { readonly kind: 'arithmetic'; readonly closer: string; depth: number };

interface HeredocScan {
  readonly heredocs: readonly Heredoc[];
  readonly hereStrings: readonly HereString[];
  /** A heredoc operator with no word after it: bash refuses the line, so nothing about its bodies is proven. */
  readonly malformed: boolean;
}

/**
 * The word a redirect operator takes, from `start`, as bash reads it: up to an unquoted blank, newline or operator
 * character, with single quotes, double quotes and backslashes honoured and removed.
 */
function readRedirectWord(text: string, start: number): { readonly end: number; readonly value: string } {
  let value = '';
  let i = start;
  while (i < text.length) {
    const character = text[i] as string;
    if (ENDS_A_WORD.has(character)) break;
    if (character === '\\') {
      if (text[i + 1] !== '\n') value += text[i + 1] ?? '';
      i += 2;
    } else if (character === "'") {
      const close = text.indexOf("'", i + 1);
      const stop = close < 0 ? text.length : close;
      value += text.slice(i + 1, stop);
      i = stop + 1;
    } else if (character === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && DOUBLE_QUOTE_ESCAPES.has(text[j + 1] ?? '')) j += 1;
        value += text[j] ?? '';
        j += 1;
      }
      i = j + 1;
    } else {
      value += character;
      i += 1;
    }
  }
  return { end: Math.min(i, text.length), value };
}

/**
 * Every heredoc and here-string in the text, found where bash finds an operator: outside quotes, outside `${…}`,
 * `$((…))`, `$[…]` and `((…))`, and not after a backslash. A heredoc's body starts after the newline that ends the
 * line it is on, as bash reads it, so a quote or substitution still open at the end of the operator's own line moves
 * the body down. The bodies a line opens are read one after another, each to a line equal to its delimiter or, when
 * none comes, to the end of the input.
 */
function scanHeredocs(text: string): HeredocScan {
  const heredocs: Heredoc[] = [];
  const hereStrings: HereString[] = [];
  let malformed = false;
  const cleanLineStarts = new Set<number>([0]);
  const top: CommandFrame = { kind: 'command', closer: '', nested: false, braces: 0, pending: [] };
  const stack: ScanFrame[] = [top];

  const lineEndOf = (index: number): number => {
    const newline = text.indexOf('\n', index);
    return newline < 0 ? text.length : newline;
  };
  const lineStartOf = (index: number): number => text.lastIndexOf('\n', index - 1) + 1;
  const innermostCommand = (): CommandFrame => {
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      const frame = stack[k] as ScanFrame;
      if (frame.kind === 'command') return frame;
    }
    return top;
  };
  const enclosed = (frame: CommandFrame): boolean => frame.nested || frame.braces > 0;
  const commandFrame = (closer: string): CommandFrame => ({
    kind: 'command',
    closer,
    nested: true,
    braces: 0,
    pending: [],
  });

  // Reads the bodies a frame's heredocs wait for, from the newline at `newline`; returns where the text goes on.
  const readBodies = (frame: CommandFrame, newline: number): number => {
    let cursor = Math.min(newline + 1, text.length);
    for (const pending of frame.pending) {
      const bodyStart = cursor;
      let end = text.length;
      let trimmedEnd = text.length;
      let after = text.length;
      let closed = false;
      let lineStart = bodyStart;
      while (lineStart < text.length) {
        const lineEnd = lineEndOf(lineStart);
        const line = text.slice(lineStart, lineEnd);
        if (trimmedEnd === text.length && line.trim() === pending.delimiter) trimmedEnd = lineStart;
        if ((pending.stripTabs ? line.replace(/^\t+/, '') : line) === pending.delimiter) {
          end = lineStart;
          after = Math.min(lineEnd + 1, text.length);
          closed = true;
          break;
        }
        lineStart = lineEnd + 1;
      }
      heredocs.push({
        ...pending,
        bodyStart,
        end,
        trimmedEnd: Math.min(trimmedEnd, end),
        closed,
        bodyFollowsLine: newline === lineEndOf(pending.operator),
      });
      cursor = after;
    }
    frame.pending = [];
    return cursor;
  };

  // Opens a substitution or an expansion at `index`; returns how many characters its opener takes, 0 for none.
  const openExpansion = (index: number): number => {
    const character = text[index];
    if (character === '`') {
      stack.push(commandFrame('`'));
      return 1;
    }
    if (character !== '$') return 0;
    const next = text[index + 1];
    if (next === '(' && text[index + 2] === '(') {
      stack.push({ kind: 'arithmetic', closer: '))', depth: 0 });
      return 3;
    }
    if (next === '(') {
      stack.push(commandFrame(')'));
      return 2;
    }
    if (next === '{') {
      stack.push({ kind: 'parameter', depth: 0 });
      return 2;
    }
    if (next === '[') {
      stack.push({ kind: 'arithmetic', closer: ']', depth: 0 });
      return 2;
    }
    return 0;
  };

  let i = 0;
  while (i < text.length) {
    const frame = stack[stack.length - 1] as ScanFrame;
    const character = text[i] as string;
    const next = text[i + 1];

    if (frame.kind === 'single') {
      if (character === "'") stack.pop();
      i += 1;
      continue;
    }
    if (frame.kind === 'ansi') {
      if (character === "'") stack.pop();
      i += character === '\\' ? 2 : 1;
      continue;
    }
    if (frame.kind !== 'command') {
      if (character === '\\') {
        i += 2;
        continue;
      }
      if (frame.kind === 'double' && character === '"') {
        stack.pop();
        i += 1;
        continue;
      }
      if (frame.kind === 'parameter') {
        if (character === '}' && frame.depth === 0) {
          stack.pop();
          i += 1;
          continue;
        }
        if (character === '{') frame.depth += 1;
        if (character === '}') frame.depth -= 1;
        if (character === '"' || character === "'") {
          stack.push({ kind: character === '"' ? 'double' : 'single' });
          i += 1;
          continue;
        }
      }
      if (frame.kind === 'arithmetic') {
        if (frame.closer === ']' && character === ']' && frame.depth === 0) {
          stack.pop();
          i += 1;
          continue;
        }
        if (frame.closer === '))' && character === ')' && next === ')' && frame.depth === 0) {
          stack.pop();
          i += 2;
          continue;
        }
        if (character === '(') frame.depth += 1;
        if (character === ')' && frame.depth > 0) frame.depth -= 1;
      }
      const consumed = openExpansion(i);
      i += consumed > 0 ? consumed : 1;
      continue;
    }

    // A command frame.
    if (frame.closer !== '' && character === frame.closer) {
      // Heredocs opened inside a substitution and still waiting are read at the enclosing command's next newline.
      stack.pop();
      innermostCommand().pending.push(...frame.pending);
      i += 1;
      continue;
    }
    if (character === '\\') {
      i += 2;
      continue;
    }
    if (character === "'" || character === '"') {
      stack.push({ kind: character === '"' ? 'double' : 'single' });
      i += 1;
      continue;
    }
    if (character === '$' && (next === "'" || next === '"')) {
      stack.push({ kind: next === "'" ? 'ansi' : 'double' });
      i += 2;
      continue;
    }
    const consumed = openExpansion(i);
    if (consumed > 0) {
      i += consumed;
      continue;
    }
    if ((character === '<' || character === '>') && next === '(') {
      stack.push(commandFrame(')'));
      i += 2;
      continue;
    }
    if (character === '<' && next === '<') {
      const lineStartsClean = cleanLineStarts.has(lineStartOf(i));
      if (text[i + 2] === '<') {
        let start = i + 3;
        while (isBlank(text[start])) start += 1;
        const word = readRedirectWord(text, start);
        hereStrings.push({ operator: i, text: word.value, nested: enclosed(frame), lineStartsClean });
        i = Math.max(word.end, i + 3);
        continue;
      }
      const stripTabs = text[i + 2] === '-';
      let start = i + (stripTabs ? 3 : 2);
      while (isBlank(text[start])) start += 1;
      const word = readRedirectWord(text, start);
      if (word.end === start) {
        malformed = true;
        i = Math.max(start, i + 2);
        continue;
      }
      frame.pending.push({
        operator: i,
        delimiter: word.value,
        stripTabs,
        nested: enclosed(frame),
        lineStartsClean,
      });
      i = word.end;
      continue;
    }
    if (character === '(') {
      if (next === '(') {
        stack.push({ kind: 'arithmetic', closer: '))', depth: 0 });
        i += 2;
        continue;
      }
      // `name()` defines a function; any other `(` opens a subshell.
      let after = i + 1;
      while (isBlank(text[after])) after += 1;
      if (text[after] === ')') {
        i = after + 1;
        continue;
      }
      stack.push(commandFrame(')'));
      i += 1;
      continue;
    }
    const startsAWord = i === 0 || /[\s;&|()]/.test(text[i - 1] as string);
    if (character === '{' && startsAWord && (isBlank(next) || next === '\n')) {
      frame.braces += 1;
      i += 1;
      continue;
    }
    if (character === '}' && startsAWord && frame.braces > 0) {
      frame.braces -= 1;
      i += 1;
      continue;
    }
    if (character === '\n') {
      i = frame.pending.length > 0 ? readBodies(frame, i) : i + 1;
      if (stack.length === 1) cleanLineStarts.add(i);
      continue;
    }
    i += 1;
  }
  for (const frame of stack) {
    if (frame.kind === 'command' && frame.pending.length > 0) readBodies(frame, text.length);
  }
  return { heredocs, hereStrings, malformed };
}

/** A token of one line: a word, its quotes removed in `value`, or an operator. */
interface LineToken {
  readonly text: string;
  readonly value: string;
  readonly operator: boolean;
  readonly start: number;
}

const LINE_OPERATOR = /^(?:\d*(?:<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)|&>>|&>|\|\||\|&|&&|;;|[|&;()])/;

/** Operators that end a command. Every other operator is a redirect, which takes the next word as its target. */
const CONTROL_OPERATORS: ReadonlySet<string> = new Set(['|', '|&', '||', '&&', ';', ';;', '&', '(', ')']);

/**
 * One line's words and operators, as bash splits them. Null when the line holds what this reading does not follow
 * (a substitution, a `${…}` expansion, or a quote the line does not close): a line read only in part proves nothing.
 */
function lexLine(line: string): LineToken[] | null {
  const opensExpansion = (index: number): boolean =>
    line[index] === '`' || (line[index] === '$' && /[({[]/.test(line[index + 1] ?? ''));
  const tokens: LineToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (isBlank(line[i])) {
      i += 1;
      continue;
    }
    const operator = LINE_OPERATOR.exec(line.slice(i));
    if (operator !== null) {
      tokens.push({ text: operator[0], value: operator[0], operator: true, start: i });
      i += operator[0].length;
      continue;
    }
    let value = '';
    let j = i;
    while (j < line.length && !ENDS_A_WORD.has(line[j] as string)) {
      const character = line[j] as string;
      if (opensExpansion(j)) return null;
      if (character === '\\') {
        value += line[j + 1] ?? '';
        j += 2;
      } else if (character === "'") {
        const close = line.indexOf("'", j + 1);
        if (close < 0) return null;
        value += line.slice(j + 1, close);
        j = close + 1;
      } else if (character === '"') {
        let k = j + 1;
        while (k < line.length && line[k] !== '"') {
          if (opensExpansion(k)) return null;
          if (line[k] === '\\' && DOUBLE_QUOTE_ESCAPES.has(line[k + 1] ?? '')) k += 1;
          value += line[k] ?? '';
          k += 1;
        }
        if (k >= line.length) return null;
        j = k + 1;
      } else {
        value += character;
        j += 1;
      }
    }
    tokens.push({ text: line.slice(i, j), value, operator: false, start: i });
    i = j;
  }
  return tokens;
}

/** One command of a lexed line: its words, its redirects, and the operator after it. */
interface LineCommand {
  /** The command's words, its redirects and their targets left out. */
  readonly words: readonly LineToken[];
  readonly redirects: readonly { readonly operator: string; readonly target: LineToken }[];
  /** The operator that ends the command, if one does. */
  readonly after: LineToken | undefined;
  readonly afterIndex: number;
}

/** The command around the token at `index`. Null when it opens inside a subshell or a redirect has no word. */
function commandAround(tokens: readonly LineToken[], index: number): LineCommand | null {
  const isControl = (token: LineToken | undefined): boolean =>
    token !== undefined && token.operator && CONTROL_OPERATORS.has(token.text);
  let from = index;
  while (from > 0 && !isControl(tokens[from - 1])) from -= 1;
  let to = index;
  while (to < tokens.length && !isControl(tokens[to])) to += 1;
  if (tokens[from - 1]?.text === '(') return null;
  const words: LineToken[] = [];
  const redirects: { operator: string; target: LineToken }[] = [];
  for (let k = from; k < to; k += 1) {
    const token = tokens[k] as LineToken;
    if (!token.operator) {
      words.push(token);
      continue;
    }
    const target = tokens[k + 1];
    if (target === undefined || target.operator) return null;
    redirects.push({ operator: token.text, target });
    k += 1;
  }
  return { words, redirects, after: tokens[to], afterIndex: to };
}

/** A command's words from its program on: an opening keyword and leading assignments left out. */
function programWords(command: LineCommand): string[] {
  let k = 0;
  while (
    k < command.words.length &&
    (OPENER_KEYWORDS.has((command.words[k] as LineToken).value.toLowerCase()) ||
      ASSIGNMENT_WORD.test((command.words[k] as LineToken).text))
  )
    k += 1;
  return command.words.slice(k).map((word) => word.value);
}

/**
 * Whether the text defines a function by this name, or binds names another way at all: an alias, a `hash -p`, which
 * binds a name to any file (`hash -p /usr/bin/python3 cat`), or an `enable`, which loads or removes a builtin.
 */
function redefines(text: string, name: string): boolean {
  const word = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    new RegExp(`(?:^|[\\s;&|(){}])(?:function\\s+)?${word}\\s*\\(\\s*\\)`, 'i').test(text) ||
    new RegExp(`(?:^|[\\s;&|(){}])function\\s+${word}(?=[\\s({]|$)`, 'i').test(text) ||
    /(?:^|[\s;&|(){}])(?:alias|enable)(?=\s|$)/.test(text) ||
    /(?:^|[\s;&|(){}])hash\s+[^\n;&|]*-[A-Za-z]*p/.test(text)
  );
}

/**
 * The file descriptors an `exec` on the line moves for the rest of it, read from its redirects: `exec > >(bash)` moves
 * standard output, `exec 2> >(bash)` standard error, `exec &> log` both. Read anywhere in the text, so an `exec` in any
 * part of the line counts.
 */
function descriptorsExecMoves(text: string): ReadonlySet<string> {
  const moved = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s;&|(){}])exec\b((?:[^\n;&|]|&(?=>)|(?<=[<>])&)*)/g)) {
    for (const redirect of (match[1] ?? '').matchAll(/&>>?|(\d*)(>>?|>\||>&|<>|<&|<)/g)) {
      if (redirect[0].startsWith('&')) {
        moved.add('1');
        moved.add('2');
      } else {
        moved.add(
          redirect[1] !== undefined && redirect[1] !== ''
            ? redirect[1]
            : redirect[2]?.startsWith('<')
              ? '0'
              : '1',
        );
      }
    }
  }
  return moved;
}

/**
 * Whether the command's standard error is still the caller's: no redirect of its own moves descriptor 2 (`2>&1`,
 * `2> f`, `&> f`), and no `exec` on the line has. Only then is writing to standard error printing.
 */
function standardErrorIsTheCallers(command: LineCommand, execMoves: ReadonlySet<string>): boolean {
  return !execMoves.has('2') && !command.redirects.some((redirect) => /^(?:2|&)/.test(redirect.operator));
}

/** Redirects of standard output. */
const STDOUT_REDIRECT = /^(?:1?(?:>|>>|>\||>&)|&>>?)$/;

/** A redirect target naming a plain file: no expansion, and no device or process path but `/dev/null` and `/dev/stderr`. */
function isInertFile(target: LineToken): boolean {
  const path = target.value;
  if (path === '' || /[$`]/.test(target.text)) return false;
  if (path === '/dev/null' || path === '/dev/stderr') return true;
  return !path.startsWith('/dev/') && !path.startsWith('/proc/');
}

/**
 * Whether a data receiver's output is proven to end as data: in a plain file (`isInertFile`), on standard error
 * while it is still the caller's (`standardErrorIsTheCallers`), printed while no `exec` on the line has moved standard
 * output, or handed to another `cat` or `tee` whose own output is followed the same way. A pipe into anything else, a
 * process substitution, a file descriptor or a target that expands is no proof.
 */
function outputIsData(text: string, tokens: readonly LineToken[], command: LineCommand): boolean {
  const execMoves = descriptorsExecMoves(text);
  const outputs = command.redirects.filter((redirect) => STDOUT_REDIRECT.test(redirect.operator));
  const output = outputs[outputs.length - 1];
  if (output !== undefined) {
    if (/^1?>&$/.test(output.operator) && /^(?:\d+|-)$/.test(output.target.value)) {
      return output.target.value === '2' && standardErrorIsTheCallers(command, execMoves);
    }
    if (output.target.value === '/dev/stderr' && !standardErrorIsTheCallers(command, execMoves)) return false;
    return isInertFile(output.target);
  }
  const after = command.after?.text;
  if (
    after === undefined ||
    after === ';' ||
    after === ';;' ||
    after === '&' ||
    after === '&&' ||
    after === '||'
  ) {
    return !execMoves.has('1');
  }
  if (after !== '|' && after !== '|&') return false;
  const next = commandAround(tokens, command.afterIndex + 1);
  if (next === null) return false;
  const program = programNameOf(programWords(next)[0] ?? '');
  return DATA_RECEIVERS.has(program) && !redefines(text, program) && outputIsData(text, tokens, next);
}

/**
 * Whether a receiver keeps what it is handed as data: `cat` or `tee` whose output is proven to end as data, or a
 * message read from standard input (`git commit -F -`, `gh pr create` and `gh pr edit`, `az repos pr create` and
 * `update`), whose output is the tool's own. A receiver whose name the line defines as a function, or a line that
 * defines an alias, proves nothing.
 */
function receivesData(text: string, tokens: readonly LineToken[], command: LineCommand): boolean {
  const words = programWords(command);
  const program = programNameOf(words[0] ?? '');
  if (program === '' || redefines(text, program)) return false;
  if (program === 'git') return words.includes('commit');
  if (program === 'gh') {
    const positional = words.slice(1).filter((word) => !word.startsWith('-'));
    return positional[0] === 'pr' && (positional[1] === 'create' || positional[1] === 'edit');
  }
  if (program === 'az') return isAzurePullRequestWrite(words.slice(1));
  return DATA_RECEIVERS.has(program) && outputIsData(text, tokens, command);
}

/** How a receiver treats what a heredoc or here-string hands it. */
type Receiving = 'data' | 'shell' | 'other';

/** How the receiver of the redirect at `operator` treats it, read from its whole line; null when the line cannot be read. */
function receivingOf(text: string, operator: number): Receiving | null {
  const lineStart = text.lastIndexOf('\n', operator - 1) + 1;
  const newline = text.indexOf('\n', operator);
  const tokens = lexLine(text.slice(lineStart, newline < 0 ? text.length : newline));
  if (tokens === null) return null;
  const offset = operator - lineStart;
  const index = tokens.findIndex(
    (token) => token.operator && token.start <= offset && offset < token.start + token.text.length,
  );
  if (index < 0) return null;
  const command = commandAround(tokens, index);
  if (command === null) return null;
  if (command.words.some((word) => HEREDOC_SHELLS.has(programNameOf(word.value)))) return 'shell';
  return receivesData(text, tokens, command) ? 'data' : 'other';
}

/** The words of the segment that receives a heredoc on `line`, up to its `<<`, by the raw separators. */
function heredocReceivingTokens(line: string, upTo: number): string[] {
  let segmentStart = 0;
  let quote = '';
  for (let i = 0; i < upTo; i += 1) {
    const character = line[i] as string;
    if (quote !== '') {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (SEGMENT_SEPARATORS.has(character)) segmentStart = i + 1;
  }
  return tokenize(line.slice(segmentStart, upTo).trim());
}

/**
 * Whether a shell receives the redirect at `operator`, when its line cannot be read whole: any word of the raw
 * segment before it naming one counts, behind a launcher too (`sudo bash <<EOF`). It decides only between a
 * shell's body, read line by line, and one read whole as well, so it can never make a body data.
 */
function segmentNamesAShell(text: string, operator: number): boolean {
  const lineStart = text.lastIndexOf('\n', operator - 1) + 1;
  return heredocReceivingTokens(text.slice(lineStart, operator), operator - lineStart).some((token) =>
    HEREDOC_SHELLS.has(programNameOf(token)),
  );
}

/**
 * How a heredoc's receiver treats its body. Only a heredoc on a line that begins and ends outside every quote,
 * substitution and group, its body on the next line, has its receiver read from the line; any other is a shell's,
 * by the raw segment, or else read whole. A heredoc inside a substitution is never data here: the words of a
 * substitution are scanned where it stands, a message flag's value included.
 */
function heredocReceiving(text: string, heredoc: Heredoc): Receiving {
  if (!heredoc.nested && heredoc.lineStartsClean && heredoc.bodyFollowsLine) {
    const read = receivingOf(text, heredoc.operator);
    if (read !== null) return read;
  }
  return segmentNamesAShell(text, heredoc.operator) ? 'shell' : 'other';
}

/** How a here-string's receiver treats its word, by the same reading as a heredoc's. */
function hereStringReceiving(text: string, hereString: HereString): Receiving {
  if (!hereString.nested && hereString.lineStartsClean) {
    const read = receivingOf(text, hereString.operator);
    if (read !== null) return read;
  }
  return segmentNamesAShell(text, hereString.operator) ? 'shell' : 'other';
}

/**
 * One line of a heredoc body with its `#` comment blanked: a `#` that begins a word, outside a quote that
 * opened on this line. A string a script runs keeps its `#`, and a note after one is not read.
 */
function withoutHashComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const character = line[i] as string;
    if (quote !== '') {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '#' && (i === 0 || /\s/.test(line[i - 1] as string))) return line.slice(0, i);
  }
  return line;
}

/** A body read whole, from `start` to `end`, each line's `#` comment blanked. */
function wholeBody(text: string, start: number, end: number): string {
  return text.slice(start, end).replace(/\n$/, '').split('\n').map(withoutHashComment).join('\n');
}

/** The text with every character but a newline removed from each range, so lines keep their places. */
function blanked(text: string, ranges: readonly (readonly [number, number])[]): string {
  let result = '';
  let from = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (start < from) continue;
    result += text.slice(from, start) + text.slice(start, end).replace(/[^\n]/g, '');
    from = end;
  }
  return result + text.slice(from);
}

/**
 * Set aside heredoc bodies as bash reads them.
 *
 * A body is blanked as data only where it is proven to be: its receiver keeps it as data (`receivesData`), its
 * operator stands on a line that begins and ends outside every quote, substitution and group, and every heredoc in
 * the command closes; only the lines both a bash-exact and a blank-trimmed delimiter line call the body are blanked.
 * A body fed to a shell stays in place and is read line by line. Every other body stays in place and is also set
 * aside whole, under bash's extent and the trimmed one, as is
 * a here-string's word fed to a program that is neither a shell nor a data receiver: such a program, `python -` or
 * one this reading cannot place, may run a string in it as a command, and only the whole body shows that string's
 * words in order.
 */
function separateHeredocBodies(command: string): { text: string; foreign: string[] } {
  const scan = scanHeredocs(command);
  const everyBodyCloses = !scan.malformed && scan.heredocs.every((heredoc) => heredoc.closed);
  const blanks: (readonly [number, number])[] = [];
  const foreign: string[] = [];
  for (const heredoc of scan.heredocs) {
    const receiving = heredocReceiving(command, heredoc);
    if (receiving === 'data') {
      if (everyBodyCloses) blanks.push([heredoc.bodyStart, heredoc.trimmedEnd]);
      continue;
    }
    if (receiving === 'shell') continue;
    foreign.push(wholeBody(command, heredoc.bodyStart, heredoc.end));
    if (heredoc.trimmedEnd < heredoc.end)
      foreign.push(wholeBody(command, heredoc.bodyStart, heredoc.trimmedEnd));
  }
  for (const hereString of scan.hereStrings) {
    if (hereStringReceiving(command, hereString) === 'other') foreign.push(hereString.text);
  }
  return { text: blanked(command, blanks), foreign };
}

// ---------------------------------------------------------------------------

/** Does this invocation's shape make its message flags carry prose rather than code? */
function isMessageBearing(program: string, tokens: readonly string[]): boolean {
  if (program === 'git') return tokens.some((token) => token === 'commit');
  if (program === 'az') return isAzurePullRequestWrite(tokens);
  if (program !== 'gh') return false;
  const words = tokens.filter((token) => !token.startsWith('-'));
  return words[0] === 'pr' && (words[1] === 'create' || words[1] === 'edit');
}

/**
 * One command position's tokens, read as an invocation.
 *
 * The verb is found by grammar, not by position. Global flags are skipped, and the five whose
 * argument is mandatory consume the token after them — which is the whole reason `git -C <path>
 * status` reads `status` here and not `<path>`.
 */
function readInvocation(tokens: readonly string[]): { invocation: Invocation; scannable: string[] } {
  if (tokens.length === 0) {
    return {
      invocation: { program: '', globalFlags: [], verb: null, args: [], dataPayloads: [] },
      scannable: [],
    };
  }

  const program = programNameOf(tokens[0] as string);
  const globalFlags: GlobalFlag[] = [];
  const args: string[] = [];
  const dataPayloads: string[] = [];
  const messageBearing = isMessageBearing(program, tokens.slice(1));
  const flags = MESSAGE_FLAGS[program] ?? [];
  const inlinePrefixes = INLINE_MESSAGE_PREFIXES[program] ?? [];
  const variadic = VARIADIC_MESSAGE_FLAGS[program] ?? [];

  // Built alongside, never filtered afterwards. Deriving the scannable tokens by removing anything
  // that appears in `dataPayloads` silently fails on the inline form: the token is `--body="…"`
  // while the payload is `"…"`, so the token matches nothing and the prose goes straight into the
  // scan. Deciding what is scannable at the point the payload is recognised
  // makes the two impossible to disagree.
  const scannable: string[] = [tokens[0] as string];

  let verb: string | null = null;
  let index = 1;

  // Global flags run until the first non-flag token, which is the verb.
  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (program === 'git' && TERMINAL_GIT_FLAGS.has(token)) {
      verb = token;
      scannable.push(token);
      index += 1;
      break;
    }
    if (program === 'git' && GIT_FLAGS_TAKING_AN_ARGUMENT.has(token)) {
      const argument = tokens[index + 1] ?? null;
      globalFlags.push({ flag: token, argument });
      scannable.push(token);
      if (argument !== null) scannable.push(argument);
      index += 2;
      continue;
    }
    if (token.startsWith('-')) {
      globalFlags.push({ flag: token, argument: null });
      scannable.push(token);
      index += 1;
      continue;
    }
    verb = token;
    scannable.push(token);
    index += 1;
    break;
  }

  // The tail, with message payloads separated out where the shape earns it.
  for (; index < tokens.length; index += 1) {
    const token = tokens[index] as string;

    if (messageBearing) {
      const inlinePrefix = inlinePrefixes.find((prefix) => token.startsWith(prefix));
      if (inlinePrefix !== undefined) {
        const payload = token.slice(inlinePrefix.length);
        if (isInertLiteral(payload)) {
          dataPayloads.push(payload);
          // The flag itself stays visible; only its argument leaves the scan.
          scannable.push(inlinePrefix);
        } else {
          // An interpolating payload is not data — it goes back into the scan as an argument.
          args.push(token);
          scannable.push(token);
        }
        continue;
      }
      if (flags.includes(token)) {
        args.push(token);
        scannable.push(token);
        // One word, or for a variadic flag every word up to the next option.
        const last = variadic.includes(token) ? tokens.length - 1 : index + 1;
        while (index + 1 <= last && index + 1 < tokens.length) {
          const payload = tokens[index + 1] as string;
          if (variadic.includes(token) && endsVariadicRun(payload)) break;
          if (isInertLiteral(payload)) dataPayloads.push(payload);
          else {
            args.push(payload);
            scannable.push(payload);
          }
          index += 1;
        }
        continue;
      }
    }

    args.push(token);
    scannable.push(token);
  }

  return { invocation: { program, globalFlags, verb, args, dataPayloads }, scannable };
}

/**
 * Words read as one invocation, by the same grammar as a command position: for the classifier, which
 * finds a command inside another's words — a launcher's (`env git push`) or text a program will run
 * (`ssh host "git push"`). Not part of the gate's barrel.
 */
export function invocationOf(tokens: readonly string[]): Invocation {
  return readInvocation(tokens).invocation;
}

/**
 * Parse a command into its invocations and the text a classifier may scan.
 *
 * Total: every input produces a result. An input this parser cannot make sense of yields invocations
 * it could read and a `scannable` that still holds everything else.
 */
export function parseCommand(command: string, dialect: ShellDialect = 'posix'): ParsedCommand {
  const withoutComments =
    dialect === 'powershell'
      ? stripPowerShellComments(command)
      : dialect === 'cmd'
        ? readCmdCommand(command)
        : stripComments(command);
  const plain = wordsOfText(withoutComments, dialect === 'posix', false);
  // PowerShell reads a line that starts with `$(…)` or `$G` as an expression, not a call, and cmd.exe
  // expands neither, so a command word an expansion supplies is a POSIX reading's alone.
  const parsed = readingOf(plain, false, dialect === 'posix');
  if (dialect !== 'posix') return parsed;
  // A POSIX shell joins an escaped blank into its word, so a `#` after one is inside that word and opens
  // no comment; PowerShell and cmd.exe have no such escape. Read that way too, from the comments on,
  // beside the reading above, only when it changes the words.
  const escaped = wordsOfText(stripPosixComments(command, true), true, true);
  const tokens = plain.tokens;
  if (
    escaped.tokens.length === tokens.length &&
    escaped.tokens.every((token, index) => token === tokens[index])
  )
    return parsed;
  return { ...parsed, escapedReading: readingOf(escaped, true, true) };
}

/**
 * One reading of a command: its invocations, its scannable text, and the commands an expansion names. A
 * POSIX reading (`posix`) also reads the command after its leading assignments and the words an expansion
 * supplies; PowerShell and cmd.exe have neither.
 */
function readingOf(words: WordsOfText, escapes: boolean, posix: boolean): ParsedCommand {
  const expanded = posix ? expansionCommands(words.body, words.hasInterpreter, escapes) : [];
  const { invocations, scannable, unnamedProgramCommands } = positionsOf(words.tokens, posix);
  return {
    invocations,
    scannable,
    hasInterpreter: words.hasInterpreter,
    ...(expanded.length > 0 ? { expandedCommands: expanded } : {}),
    ...(words.foreign.length > 0 ? { foreignHeredocBodies: words.foreign } : {}),
    ...(unnamedProgramCommands.length > 0 ? { unnamedProgramCommands } : {}),
  };
}

interface WordsOfText {
  readonly tokens: string[];
  readonly hasInterpreter: boolean;
  /** The text the tokens were split from, heredoc bodies a data sink receives already set aside. */
  readonly body: string;
  /** The bodies of heredocs fed to a program that is neither a shell nor a data sink, each whole. */
  readonly foreign: readonly string[];
}

/**
 * A command's text, its comments already removed, split into words: whether an interpreter is named, the
 * heredoc bodies a data sink receives set aside when `heredocs` is set, and the split. PowerShell and
 * cmd.exe have no heredoc: `<<` there is not a body to separate, so nothing is set aside as data. With
 * `escapes` set and an interpreter named, each double-quoted span is read as the shell hands it to the
 * interpreter (`withDoubleQuotedSpansResolved`).
 */
function wordsOfText(text: string, heredocs: boolean, escapes: boolean): WordsOfText {
  const names = (token: string): string[] =>
    escapes ? [programNameOf(token), programNameOf(removeQuotes(token))] : [programNameOf(token)];
  const hasInterpreter = tokenize(text).some((token) =>
    names(token).some((name) => INTERPRETER_NAMES.includes(name)),
  );
  const heredoc = heredocs ? separateHeredocBodies(text) : { text, foreign: [] };
  const separated = heredoc.text;
  const body = escapes && hasInterpreter ? withDoubleQuotedSpansResolved(separated) : separated;
  const tokens = splitWords(body, hasInterpreter, escapes, false);
  return {
    tokens: escapes ? withCommandWordsUnquoted(tokens) : tokens,
    hasInterpreter,
    body,
    foreign: heredoc.foreign,
  };
}

/**
 * The text with each double-quoted span as a POSIX shell hands it on: inside one, `\\`, `\$` and `` \` ``
 * become the character they escape and a backslash before a newline goes with the newline, so
 * `bash -c "echo a\\ # ; git push"` gives bash the script `echo a\ # ; git push`, an escaped blank and
 * then the push. `\"` is kept as written, so no span ends anywhere it did not, and any other backslash is
 * an ordinary character. A single-quoted span is kept as written, and a backslash outside a quote is not
 * read: a quote after one still opens a span, the reading that scans more.
 */
function withDoubleQuotedSpansResolved(text: string): string {
  let result = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] as string;
    if (quote === '"' && character === '\\') {
      const next = text[i + 1] ?? '';
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (DOUBLE_QUOTE_ESCAPES.has(next)) {
        result += next === '"' ? '\\"' : next;
        i += 1;
        continue;
      }
    }
    result += character;
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") quote = character;
  }
  return result;
}

/**
 * A word as a POSIX shell hands it to the program it names: single quotes removed with what they hold
 * kept as written, double quotes removed with `\"`, `\\`, `\$` and `\`` inside them resolved, and a
 * backslash outside a quote dropped before the character it escapes. An expansion is left as written.
 */
function removeQuotes(word: string): string {
  let result = '';
  let quote = '';
  for (let i = 0; i < word.length; i += 1) {
    const character = word[i] as string;
    if (quote === "'") {
      if (character === "'") quote = '';
      else result += character;
    } else if (quote === '"') {
      if (character === '"') quote = '';
      else if (character === '\\' && DOUBLE_QUOTE_ESCAPES.has(word[i + 1] ?? '')) {
        result += word[i + 1] as string;
        i += 1;
      } else result += character;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\' && i + 1 < word.length) {
      result += word[i + 1] as string;
      i += 1;
    } else result += character;
  }
  return result;
}

/**
 * The words with each command word read after quote removal, as a POSIX shell reads the name of the
 * program it runs: `g''it`, `"g"it` and `g\it` are all `git`. Only the escaped reading reads them so; the
 * split reading keeps a backslash as a path separator, which is how `C:\Git\bin\git.exe` names git there.
 */
function withCommandWordsUnquoted(tokens: readonly string[]): string[] {
  let atCommandPosition = true;
  return tokens.map((token) => {
    if ((token.length === 1 && SEPARATORS.has(token)) || OPENER_KEYWORDS.has(token.toLowerCase())) {
      atCommandPosition = true;
      return token;
    }
    const word = atCommandPosition ? removeQuotes(token) : token;
    atCommandPosition = false;
    return word;
  });
}

/** A word a POSIX shell reads as an assignment when it leads a command: `NAME=value` or `NAME+=value`. */
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/** A program word that is one plain name or path, as written: no quote, blank, expansion or bracket in it. */
const PLAIN_PROGRAM_WORD = /^[A-Za-z0-9_.,:+@%~/\\-]*$/;

/**
 * A program word that is one parameter expansion and nothing else (`$AZ`, `"${TOOL}"`, `$1`): which program it
 * names is the expanded-command reading's to decide, and that reading guesses no program the line does not name.
 */
const PARAMETER_PROGRAM_WORD = /^"?\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])"?$/;

/**
 * A command's tokens read position by position: its invocations and the text a classifier may scan.
 *
 * With `assignments` set, a position that opens with assignment words is read a second time from the
 * first word that is not one, which is the program a POSIX shell runs (`GIT_INDEX_FILE=x git read-tree`
 * runs git). The first reading is kept beside it, so the second can only add a refusal: a verb refused at
 * a command position is refused behind an assignment too, and nothing that refused before can flow.
 */
function positionsOf(
  tokens: readonly string[],
  assignments: boolean,
): { invocations: Invocation[]; scannable: string; unnamedProgramCommands: string[] } {
  const invocations: Invocation[] = [];
  const scannableTokens: string[] = [];
  const unnamedProgramCommands: string[] = [];

  let position: string[] = [];
  let atCommandPosition = true;

  const closePosition = (): void => {
    if (position.length > 0) {
      // The separation is what reaches the scan. The reader decides scannability as it recognises
      // each payload, so the classifier is handed text that could actually run.
      const read = readInvocation(position);
      invocations.push(read.invocation);
      scannableTokens.push(...read.scannable);
      const program = position.findIndex((token) => !ASSIGNMENT_WORD.test(token));
      if (assignments && program > 0) invocations.push(readInvocation(position.slice(program)).invocation);
      const programWord = position[program] ?? '';
      if (!PLAIN_PROGRAM_WORD.test(programWord) && !PARAMETER_PROGRAM_WORD.test(programWord)) {
        unnamedProgramCommands.push(position.slice(program).join(' '));
      }
    }
    position = [];
  };

  for (const token of tokens) {
    if (token.length === 1 && SEPARATORS.has(token)) {
      closePosition();
      scannableTokens.push(token);
      atCommandPosition = true;
      continue;
    }
    if (atCommandPosition && OPENER_KEYWORDS.has(token.toLowerCase())) {
      // A keyword opener is not part of the invocation it introduces, and it opens another one.
      closePosition();
      scannableTokens.push(token);
      continue;
    }
    if (!atCommandPosition && OPENER_KEYWORDS.has(token.toLowerCase())) {
      closePosition();
      scannableTokens.push(token);
      atCommandPosition = true;
      continue;
    }
    position.push(token);
    atCommandPosition = false;
  }
  closePosition();

  return { invocations, scannable: scannableTokens.join(' '), unnamedProgramCommands };
}
