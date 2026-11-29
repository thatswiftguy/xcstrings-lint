/**
 * Plain log lines the runner cannot mistake for workflow commands.
 *
 * `core.info` writes its message to stdout as it is, and the runner reads each
 * line of a step's output -- split on CR and LF -- as a workflow command when
 * it starts with `::` once leading whitespace is trimmed, or when it contains
 * `##[` anywhere (the older syntax). Repository text reaches the log: a file
 * path in a notice, a key in the job summary when there is no summary file to
 * write. A file named `x\n::error::...` then posted a forged annotation, and
 * `::stop-commands::` turned every real one after it into plain text.
 * `core.warning`, `core.error` and `core.debug` escape CR and LF themselves and
 * put the message after their own command, so only plain lines need this.
 *
 * The runner matches with .NET's culture-sensitive `StartsWith` and `IndexOf`,
 * which skip characters that carry no weight -- a soft hyphen, a zero-width
 * space -- so those count as nothing here as well. The fix is a visible
 * backslash, which does carry weight: an escaped line still reads as what it
 * says.
 */

/** What a culture-sensitive comparison may skip, plus whitespace the runner trims. */
const WEIGHTLESS = String.raw`[\s\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}]`

/** A line whose first character that counts is a colon. Escaping on one colon errs safe. */
const LEADING_COLON = new RegExp(String.raw`^${WEIGHTLESS}*:`, 'u')

/** The `[` of every `##[`, however many weightless characters sit between. */
const OLD_SYNTAX = new RegExp(String.raw`(?<=#${WEIGHTLESS}*#${WEIGHTLESS}*)\[`, 'gu')

/**
 * Everything the runner splits a line on, and the Unicode separators that
 * would look like one to a reader. One notice is one line.
 */
const LINE_BREAKS = /\r\n|[\r\n\u0085\u2028\u2029]/g

/** `message` as one log line that cannot run as a workflow command. */
export function inertLine(message: string): string {
  return inert(message.replace(LINE_BREAKS, ' '))
}

/**
 * Multi-line text, such as a job summary printed to the log instead, with every
 * line made inert. The line breaks stay.
 */
export function inertText(text: string): string {
  return text.split(/\r\n|\r|\n/).map(inert).join('\n')
}

function inert(line: string): string {
  const escaped = line.replace(OLD_SYNTAX, '\\[')
  return LEADING_COLON.test(escaped) ? `\\${escaped}` : escaped
}
