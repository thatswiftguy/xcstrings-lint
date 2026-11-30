import { basename, dirname, posix } from 'node:path'
import { LineIndex, stripBom } from './line-index.js'
import {
  asCatalogParseError,
  CatalogParseError,
  type Catalog,
  type CatalogEntry,
  type DuplicateKey,
  type Localization,
  type SourceLocation,
  type Substitution,
  type ValueNode,
  type VariationKind,
  type VariationNode,
  type VariationStep,
} from '../types.js'
import { type PluralCategory } from '../cldr-plurals.js'
import { BASE, canonicalLanguage } from '../language.js'
import { leafPathLabel } from './value-node.js'

const PLURAL_CATEGORIES = new Set<string>(['zero', 'one', 'two', 'few', 'many', 'other'])

/**
 * Decode a legacy strings file.
 *
 * Xcode wrote `.strings` as UTF-16 for years and plenty of files still are, so
 * reading everything as UTF-8 would turn half a repo into mojibake. BOMs cover
 * most of them; the heuristic covers BOM-less UTF-16, which also exists.
 */
export function decodeTextFile(buffer: Buffer): string {
  if (buffer.length >= 2) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe) {
      return buffer.subarray(2).toString('utf16le')
    }
    if (buffer[0] === 0xfe && buffer[1] === 0xff) {
      return Buffer.from(buffer.subarray(2)).swap16().toString('utf16le')
    }
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }

  // BOM-less UTF-16: ASCII text leaves a NUL in every other byte. Which half
  // holds the NULs tells us the endianness.
  const sample = buffer.subarray(0, Math.min(buffer.length, 256))
  let evenNulls = 0
  let oddNulls = 0
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0x00) (i % 2 === 0 ? evenNulls++ : oddNulls++)
  }
  const nulls = evenNulls + oddNulls
  if (sample.length >= 4 && nulls > sample.length / 4) {
    const even = buffer.length % 2 === 0 ? buffer : buffer.subarray(0, buffer.length - 1)
    return oddNulls >= evenNulls
      ? even.toString('utf16le')
      : Buffer.from(even).swap16().toString('utf16le')
  }

  return stripBom(buffer.toString('utf8'))
}

export interface StringsEntry {
  key: string
  value: string
  loc: SourceLocation
  comment?: string
}

/**
 * Parse a legacy `"key" = "value";` table.
 *
 * The grammar is CoreFoundation's old-style plist, because that is what loads
 * the table at runtime: both comment styles, single- or double-quoted strings,
 * bare words, the shorthand `"key";` form that means key-equals-value, CF's
 * escapes (octal, `\U` with one to four hex digits, `\a\b\f\n\r\t\v`), and the
 * whole table optionally wrapped in `{ ... }`. Reading any of them differently
 * would lint a value the device never shows.
 *
 * @throws CatalogParseError, and nothing else, for a file it cannot read
 */
export function parseStringsFile(filePath: string, buffer: Buffer): StringsEntry[] {
  try {
    return readStringsTable(filePath, buffer)
  } catch (error) {
    throw asCatalogParseError(filePath, error)
  }
}

function readStringsTable(filePath: string, buffer: Buffer): StringsEntry[] {
  rejectBinaryPlist(filePath, buffer)
  const text = decodeTextFile(buffer)
  const index = new LineIndex(text)
  const at = (offset: number): SourceLocation => {
    const { line, column } = index.locate(offset)
    return { file: filePath, line, column }
  }
  const fail = (offset: number, message: string): never => {
    const { line, column } = index.locate(offset)
    throw new CatalogParseError(filePath, `${message} at line ${line}, column ${column}`, line, column)
  }

  // CF loads an XML property list as a strings table just as happily, and
  // plutil writes one on request.
  if (/^\s*<(?:\?xml|!DOCTYPE|!--|plist)/.test(text)) {
    return xmlStringsEntries(filePath, parsePlist(text, at, fail))
  }

  const entries: StringsEntry[] = []
  let i = 0
  let pendingComment: string | undefined

  const skipTrivia = (): void => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i] as string)) i++
      if (text[i] === '/' && text[i + 1] === '/') {
        const start = i + 2
        while (i < text.length && text[i] !== '\n') i++
        pendingComment = text.slice(start, i).trim() || pendingComment
        continue
      }
      if (text[i] === '/' && text[i + 1] === '*') {
        const start = i + 2
        const end = text.indexOf('*/', start)
        if (end === -1) fail(i, 'unterminated block comment')
        pendingComment = text.slice(start, end).trim() || pendingComment
        i = end + 2
        continue
      }
      return
    }
  }

  const readQuoted = (): string => {
    const quote = text[i]
    i++ // opening quote
    let out = ''
    while (i < text.length) {
      const ch = text[i] as string
      if (ch === quote) {
        i++
        return out
      }
      if (ch === '\\') {
        i++
        out += readEscape(text, () => i, (next) => (i = next), fail)
        continue
      }
      out += ch
      i++
    }
    return fail(i, 'unterminated string')
  }

  // Old-style plists allow bare words as keys and values. The character set is
  // CF's: `/` and `:` are in (so `http://x.y/z` is one word, not a comment),
  // `@` is out (CF rejects the whole file on it).
  const readBare = (): string => {
    const start = i
    while (i < text.length && /[A-Za-z0-9_$/:.-]/.test(text[i] as string)) i++
    if (i === start) fail(i, `unexpected character ${JSON.stringify(text[i] ?? '<eof>')}`)
    return text.slice(start, i)
  }
  const readToken = (): string => (text[i] === '"' || text[i] === "'" ? readQuoted() : readBare())

  // CF also loads the table written as an old-style dictionary, wrapped in
  // `{ ... }` -- what NSDictionary's description and OpenStep tools write.
  // The entries inside follow the same rules, the `;` after the last one
  // included, and only comments may follow the `}`: CF rejects anything else.
  skipTrivia()
  /** Where the opening `{` is, when the table has one. */
  let openBrace: number | undefined
  if (text[i] === '{') openBrace = i++

  for (;;) {
    skipTrivia()
    if (openBrace !== undefined && text[i] === '}') {
      i++
      skipTrivia()
      if (i < text.length) fail(i, 'unexpected text after the closing "}"')
      break
    }
    if (i >= text.length) {
      if (openBrace !== undefined) fail(openBrace, 'the "{" that opens the table is never closed')
      break
    }

    const keyOffset = i
    const key = readToken()
    let valueEnd = i

    skipTrivia()
    let value: string
    if (text[i] === '=') {
      i++
      skipTrivia()
      value = readToken()
      valueEnd = i
      skipTrivia()
    } else {
      // `"key";` -- the value is the key.
      value = key
    }

    // The terminator is required on every entry, the last one included.
    // CoreFoundation rejects the whole file without it, so every string in the
    // table -- not just this one -- goes missing at runtime. At end of file,
    // point at the entry that is missing it rather than past the last line.
    if (text[i] === ';') i++
    else fail(i < text.length ? i : valueEnd, `expected ";" after the value for "${key}"`)

    entries.push({
      key,
      value,
      loc: at(keyOffset),
      ...(pendingComment === undefined ? {} : { comment: pendingComment }),
    })
    pendingComment = undefined
  }

  return entries
}

/** The entries of a strings table written as an XML property list. */
function xmlStringsEntries(filePath: string, root: PlistValue | undefined): StringsEntry[] {
  if (!root || root.type !== 'dict') {
    throw new CatalogParseError(filePath, 'expected a <plist> containing a <dict>')
  }
  return root.entries.map(({ key, loc, value }) => {
    if (value.type === 'string') return { key, value: value.value, loc }
    // The device cannot use it as a string, so neither can we guess one.
    throw new CatalogParseError(
      filePath,
      `the value for "${key}" is not a <string> at line ${value.loc.line}`,
      value.loc.line,
      value.loc.column,
    )
  })
}

/**
 * Refuse a compiled binary plist up front.
 *
 * Xcode compiles `.strings` and `.stringsdict` to this for iOS, so one in the
 * repository is a build product -- usually inside a vendored SDK -- and never
 * something to lint. Read as text, it fell into the UTF-16 heuristic and failed
 * with a line of mojibake that did not say what the file was.
 */
function rejectBinaryPlist(filePath: string, buffer: Buffer): void {
  if (buffer.subarray(0, 6).toString('latin1') === 'bplist') {
    throw new CatalogParseError(
      filePath,
      'compiled binary property list (an Xcode build product, not a source file); ' +
        'exclude it with ignore.files',
    )
  }
}

const SIMPLE_ESCAPES = new Map<string, string>([
  ['a', '\x07'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
])

/**
 * NeXTSTEP Latin, bytes 0x80-0xFD. CF decodes an octal escape as one byte in
 * this encoding, so `\351` is `Ø`, not `é`. 0xFE and 0xFF are unassigned and
 * CF rejects the file. Taken from `plutil`'s own decoding of every byte.
 */
// prettier-ignore
const NEXTSTEP_HIGH = [
  0x00a0, 0x00c0, 0x00c1, 0x00c2, 0x00c3, 0x00c4, 0x00c5, 0x00c7,
  0x00c8, 0x00c9, 0x00ca, 0x00cb, 0x00cc, 0x00cd, 0x00ce, 0x00cf,
  0x00d0, 0x00d1, 0x00d2, 0x00d3, 0x00d4, 0x00d5, 0x00d6, 0x00d9,
  0x00da, 0x00db, 0x00dc, 0x00dd, 0x00de, 0x00b5, 0x00d7, 0x00f7,
  0x00a9, 0x00a1, 0x00a2, 0x00a3, 0x2044, 0x00a5, 0x0192, 0x00a7,
  0x00a4, 0x2019, 0x201c, 0x00ab, 0x2039, 0x203a, 0xfb01, 0xfb02,
  0x00ae, 0x2013, 0x2020, 0x2021, 0x00b7, 0x00a6, 0x00b6, 0x2022,
  0x201a, 0x201e, 0x201d, 0x00bb, 0x2026, 0x2030, 0x00ac, 0x00bf,
  0x00b9, 0x02cb, 0x00b4, 0x02c6, 0x02dc, 0x00af, 0x02d8, 0x02d9,
  0x00a8, 0x00b2, 0x02da, 0x00b8, 0x00b3, 0x02dd, 0x02db, 0x02c7,
  0x2014, 0x00b1, 0x00bc, 0x00bd, 0x00be, 0x00e0, 0x00e1, 0x00e2,
  0x00e3, 0x00e4, 0x00e5, 0x00e7, 0x00e8, 0x00e9, 0x00ea, 0x00eb,
  0x00ec, 0x00c6, 0x00ed, 0x00aa, 0x00ee, 0x00ef, 0x00f0, 0x00f1,
  0x0141, 0x00d8, 0x0152, 0x00ba, 0x00f2, 0x00f3, 0x00f4, 0x00f5,
  0x00f6, 0x00e6, 0x00f9, 0x00fa, 0x00fb, 0x0131, 0x00fc, 0x00fd,
  0x0142, 0x00f8, 0x0153, 0x00df, 0x00fe, 0x00ff,
]

/**
 * One escape, read the way CoreFoundation reads it.
 *
 * The differences from C or Swift matter because the result is what the format
 * and empty checks see: `\045@` is `%@` on the device, and CF has no
 * lowercase-u escape at all, so a backslash before `u0025@` just yields the
 * literal text `u0025@` and the placeholder is gone.
 */
function readEscape(
  text: string,
  get: () => number,
  set: (next: number) => void,
  fail: (offset: number, message: string) => never,
): string {
  const i = get()
  const ch = text[i]
  if (ch === undefined) return fail(i, 'unterminated escape sequence')

  // Up to three octal digits make one byte (wrapping, as CF's uint8_t does).
  if (ch >= '0' && ch <= '7') {
    let end = i + 1
    while (end < i + 3 && /[0-7]/.test(text[end] ?? '')) end++
    const byte = parseInt(text.slice(i, end), 8) & 0xff
    if (byte < 0x80) {
      set(end)
      return String.fromCharCode(byte)
    }
    const mapped = NEXTSTEP_HIGH[byte - 0x80]
    if (mapped === undefined) {
      return fail(i - 1, `\\${text.slice(i, end)} is not a character CoreFoundation can read`)
    }
    set(end)
    return String.fromCharCode(mapped)
  }

  // One to four hex digits; CF stops at the first non-hex character.
  if (ch === 'U') {
    let end = i + 1
    while (end < i + 5 && /[0-9a-fA-F]/.test(text[end] ?? '')) end++
    if (end === i + 1) return fail(i - 1, '\\U is not followed by a hex digit')
    set(end)
    return String.fromCharCode(parseInt(text.slice(i + 1, end), 16))
  }

  // Everything else, a quote, backslash or newline included, is itself.
  set(i + 1)
  return SIMPLE_ESCAPES.get(ch) ?? ch
}

type PlistValue =
  | { type: 'dict'; entries: Array<{ key: string; loc: SourceLocation; value: PlistValue }>; loc: SourceLocation }
  | { type: 'array'; items: PlistValue[]; loc: SourceLocation }
  | { type: 'string'; value: string; loc: SourceLocation }
  | { type: 'other'; loc: SourceLocation }

export interface StringsdictEntry {
  key: string
  localization: Localization
  loc: SourceLocation
}

/**
 * Parse the plural structure out of a `.stringsdict`.
 *
 * This is a targeted reader, not a general plist implementation: it understands
 * `dict`, `array` and `string`, which is everything a stringsdict uses, and it
 * exists so plural coverage works for projects that never migrated. The result
 * maps onto the same `Localization` shape as a String Catalog, so every
 * downstream check applies unchanged.
 *
 * @throws CatalogParseError, and nothing else, for a file it cannot read
 */
export function parseStringsdictFile(filePath: string, buffer: Buffer): StringsdictEntry[] {
  try {
    return readStringsdict(filePath, buffer)
  } catch (error) {
    throw asCatalogParseError(filePath, error)
  }
}

function readStringsdict(filePath: string, buffer: Buffer): StringsdictEntry[] {
  rejectBinaryPlist(filePath, buffer)
  const text = decodeTextFile(buffer)
  const index = new LineIndex(text)
  const at = (offset: number): SourceLocation => {
    const { line, column } = index.locate(offset)
    return { file: filePath, line, column }
  }
  const fail = (offset: number, message: string): never => {
    const { line, column } = index.locate(offset)
    throw new CatalogParseError(filePath, `${message} at line ${line}, column ${column}`, line, column)
  }

  const root = parsePlist(text, at, fail)
  if (!root || root.type !== 'dict') {
    throw new CatalogParseError(filePath, 'expected a <plist> containing a <dict>')
  }

  const out: StringsdictEntry[] = []
  for (const entry of root.entries) {
    if (entry.value.type !== 'dict') continue
    out.push({ key: entry.key, loc: entry.loc, localization: toLocalization(entry.value, entry.loc) })
  }
  return out
}

type PlistDict = Extract<PlistValue, { type: 'dict' }>

/** The two stringsdict rule types that vary a string by something other than a number. */
const RULE_KINDS = new Map<string, VariationKind>([
  ['NSStringDeviceSpecificRuleType', 'device'],
  ['NSStringVariableWidthRuleType', 'width'],
])

function toLocalization(dict: PlistDict, loc: SourceLocation): Localization {
  const substitutions = dictionary<Substitution>()
  const localization: Localization = readRuleDict(dict, loc, [], substitutions)
  if (Object.keys(substitutions).length > 0) localization.substitutions = substitutions
  return localization
}

/**
 * One stringsdict rule dictionary: a format string, the plural substitutions
 * it names, and device or width rules.
 *
 * Device and width rules become `device` and `width` variation groups, the
 * same model a String Catalog uses, so every source branch is required of the
 * target. Before, they produced no strings at all, and a fully translated key
 * read as `missing` in every language. A rule's branch is either a string or,
 * as Apple documents for device -> plural, a rule dictionary of its own.
 *
 * @param path where this dictionary sits, `[]` at the top of an entry
 * @param substitutions the entry's table, which plural substitutions go into
 */
function readRuleDict(
  dict: PlistDict,
  loc: SourceLocation,
  path: VariationStep[],
  substitutions: Record<string, Substitution>,
): ValueNode {
  const node: ValueNode = { loc }
  const groups: VariationNode[] = []
  const plurals: Array<[name: string, substitution: Substitution]> = []

  for (const entry of dict.entries) {
    const { key, value } = entry
    if (key === 'NSStringLocalizedFormatKey') {
      if (value.type === 'string') node.unit = { state: 'translated', value: value.value }
      continue
    }
    if (value.type !== 'dict') continue

    const kind = RULE_KINDS.get(key)
    if (kind) {
      // Every branch the file has, not an allowlist of device names: one this
      // reader did not know would otherwise vanish without a word.
      const branches = dictionary<ValueNode>()
      for (const child of value.entries) {
        if (child.key.startsWith('NSString')) continue
        if (child.value.type === 'string') {
          const unit = { state: 'translated', value: child.value.value }
          branches[child.key] = { unit, loc: child.loc }
        } else if (child.value.type === 'dict') {
          const step = { kind, branch: child.key }
          branches[child.key] = readRuleDict(child.value, child.loc, [...path, step], substitutions)
        }
      }
      if (Object.keys(branches).length > 0) groups.push({ kind, branches })
      continue
    }

    const branches = dictionary<ValueNode>()
    for (const child of value.entries) {
      if (!PLURAL_CATEGORIES.has(child.key) || child.value.type !== 'string') continue
      branches[child.key] = {
        unit: { state: 'translated', value: child.value.value },
        loc: child.loc,
      }
    }
    if (Object.keys(branches).length === 0) continue

    const valueType = value.entries.find((e) => e.key === 'NSStringFormatValueTypeKey')
    plurals.push([
      key,
      {
        loc: entry.loc,
        variations: [{ kind: 'plural', branches }],
        ...(valueType?.value.type === 'string' ? { formatSpecifier: valueType.value.value } : {}),
      },
    ])
  }

  const [only] = plurals
  if (path.length > 0 && plurals.length === 1 && only && node.unit !== undefined) {
    // Inside a device or width branch, the one plural is how that branch
    // varies -- `device.iphone / plural.one`, exactly as a String Catalog
    // writes it -- so each device's forms are checked against the same
    // device's source forms. Not in a branch with no format string: its
    // plural is shown nowhere, and folded in it made the branch look
    // translated (Foundation throws looking the key up on that device).
    // Filed apart, it leaves the branch empty, which is reported as such.
    const [name, plural] = only
    groups.push(...(plural.variations ?? []))
    // Its value type has nowhere to go on the branch, and Foundation shows
    // "(null)" without one. So an untyped one keeps an entry, with the type
    // and no branches, for the format check to find it by.
    if (plural.formatSpecifier === undefined || plural.formatSpecifier.trim() === '') {
      const { loc: at, formatSpecifier } = plural
      substitutions[`${name} (${leafPathLabel(path)})`] = {
        loc: at,
        ...(formatSpecifier === undefined ? {} : { formatSpecifier }),
      }
    }
  } else {
    for (const [name, substitution] of plurals) {
      // Several branches routinely define the same name (xcstringstool
      // writes the substitutions out again under each device), so a nested
      // one is filed under its branch rather than replacing the last.
      substitutions[path.length > 0 ? `${name} (${leafPathLabel(path)})` : name] = substitution
    }
  }

  if (groups.length > 0) node.variations = groups
  return node
}

function parsePlist(
  text: string,
  at: (offset: number) => SourceLocation,
  fail: (offset: number, message: string) => never,
): PlistValue | undefined {
  let i = 0
  // Set once `<plist>` is read: between its elements CF takes comments and
  // processing instructions, but no declaration.
  let inPlist = false

  // Only XML's four whitespace characters separate elements. CF rejects a
  // no-break space (Option-Space), form feed, vertical tab or U+2028 there
  // ("unexpected character ... while looking for open tag"), and the whole
  // table then fails to load.
  const skipTrivia = (): void => {
    for (;;) {
      while (i < text.length && XML_SPACE.has(text[i] as string)) i++
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4)
        i = end === -1 ? text.length : end + 3
        continue
      }
      if (text.startsWith('<?', i)) {
        const end = text.indexOf('?>', i + 2)
        i = end === -1 ? text.length : end + 2
        continue
      }
      if (text.startsWith('<!', i)) {
        // The one declaration CF takes is a `<!DOCTYPE ...>` before
        // `<plist>`, and not one with an internal subset in brackets.
        // `<![CDATA[`, `<!ELEMENT`, or any of them inside `<plist>`, makes
        // it reject the file.
        const close = text.indexOf('>', i)
        const declaration = text.slice(i, close === -1 ? text.length : close)
        if (inPlist) fail(i, 'unexpected "<!" declaration inside <plist>')
        if (!declaration.startsWith('<!DOCTYPE') || close === -1) {
          fail(i, 'unexpected "<!" declaration before <plist>')
        }
        if (declaration.includes('[')) fail(i, 'a <!DOCTYPE> with an internal subset')
        i = close + 1
        continue
      }
      return
    }
  }

  interface Tag {
    name: string
    selfClosing: boolean
    closing: boolean
    offset: number
  }

  /** The next tag, or undefined at the end of the file. */
  const readTag = (expected = 'a tag'): Tag | undefined => {
    skipTrivia()
    if (i >= text.length) return undefined
    if (text[i] !== '<') fail(i, `unexpected ${describeCharacter(text, i)}, expected ${expected}`)
    const offset = i
    const end = text.indexOf('>', i)
    if (end === -1) fail(i, 'unterminated tag')
    const inner = text.slice(i + 1, end).trim()
    i = end + 1
    const closing = inner.startsWith('/')
    // CF takes nothing in a close tag but the name and trailing whitespace:
    // `</dict x>` and `</ dict>` make it reject the whole file.
    if (closing && !CLOSE_TAG_BODY.test(text.slice(offset + 1, end))) {
      fail(offset, `malformed close tag ${text.slice(offset, end + 1)}`)
    }
    const selfClosing = inner.endsWith('/')
    const name = inner.replace(/^\//, '').replace(/\/$/, '').trim().split(/\s/)[0] ?? ''
    return { name, selfClosing, closing, offset }
  }

  // Character data up to `</name>`. A CDATA section is copied verbatim -- no
  // entity decoding, and a `</string>` inside it does not end the value --
  // because that is how CF reads it: `<![CDATA[]]>` is "", not the markup.
  //
  // Any other `<` makes CF reject the whole file: a literal one, a comment,
  // a processing instruction, a nested element, or a close tag that is not
  // exactly this one (`</strings>`, `</string x>`). Keeping it as text read a
  // table the app cannot load as fully translated.
  const readTextUntilClose = (name: string, offset: number): string => {
    let out = ''
    for (;;) {
      const lt = text.indexOf('<', i)
      if (lt === -1) return fail(offset, `unterminated <${name}>`)
      out += decodeXmlEntities(text.slice(i, lt), i, fail)
      if (text.startsWith('<![CDATA[', lt)) {
        const end = text.indexOf(']]>', lt)
        if (end === -1) return fail(lt, 'unterminated CDATA section')
        out += text.slice(lt + '<![CDATA['.length, end)
        i = end + ']]>'.length
        continue
      }
      const close = closeTagAt(lt, name)
      if (close === undefined) {
        return fail(lt, `unexpected "<" inside <${name}> (write &lt; for a literal "<")`)
      }
      i = close
      return out
    }
  }

  // Where `</name>` at `lt` ends, whitespace before the `>` allowed, or
  // undefined if something else is there.
  const closeTagAt = (lt: number, name: string): number | undefined => {
    const head = `</${name}`
    if (!text.startsWith(head, lt)) return undefined
    let j = lt + head.length
    while (j < text.length && XML_SPACE.has(text[j] as string)) j++
    return text[j] === '>' ? j + 1 : undefined
  }

  const parseValue = (tag: Tag): PlistValue => {
    const loc = at(tag.offset)
    // Where a value belongs, a close tag means the value is missing:
    // `<array></dict>` would otherwise read on as a dictionary.
    if (tag.closing) fail(tag.offset, `unexpected </${tag.name}> where a value belongs`)
    // CF rejects the whole file at a tag it does not know ("unknown tag
    // strng"), so a misspelled `<strng>` loses every string in the table.
    if (!PLIST_TAGS.has(tag.name)) fail(tag.offset, `unknown tag <${tag.name}>`)
    if (tag.selfClosing) {
      // The empty value, not an unknown one: plutil and Xcode write an empty
      // dictionary as `<dict/>`, and CF reads `<string/>` as "". Anything else
      // turns a table with no entries yet into an unreadable file, and an
      // empty translation into no translation at all.
      switch (tag.name) {
        case 'dict':
          return { type: 'dict', entries: [], loc }
        case 'array':
          return { type: 'array', items: [], loc }
        case 'string':
          return { type: 'string', value: '', loc }
        default:
          return { type: 'other', loc }
      }
    }

    switch (tag.name) {
      case 'dict': {
        const entries: Array<{ key: string; loc: SourceLocation; value: PlistValue }> = []
        for (;;) {
          const next = readTag()
          if (!next) fail(tag.offset, 'unterminated <dict>')
          if (next.closing && next.name === 'dict') break
          if (next.closing || next.name !== 'key') {
            fail(next.offset, `expected <key>, found <${next.closing ? '/' : ''}${next.name}>`)
          }
          // `<key/>` is the empty key. Reading on to the next `</key>` would
          // swallow the entry after it.
          const key = next.selfClosing ? '' : readTextUntilClose('key', next.offset)
          const valueTag = readTag()
          if (!valueTag || valueTag.closing) fail(next.offset, `<key>${key}</key> has no value`)
          entries.push({ key, loc: at(next.offset), value: parseValue(valueTag) })
        }
        return { type: 'dict', entries, loc }
      }
      case 'array': {
        const items: PlistValue[] = []
        for (;;) {
          const next = readTag()
          if (!next) fail(tag.offset, 'unterminated <array>')
          if (next.closing && next.name === 'array') break
          items.push(parseValue(next))
        }
        return { type: 'array', items, loc }
      }
      case 'string':
        return { type: 'string', value: readTextUntilClose('string', tag.offset), loc }
      default:
        readTextUntilClose(tag.name, tag.offset)
        return { type: 'other', loc }
    }
  }

  const tag = readTag('<plist>')
  if (!tag) return undefined
  // CF knows no element but a plist's own: `<foo/>` before `<plist>` is an
  // "unknown tag".
  if (tag.closing || tag.name !== 'plist') {
    fail(tag.offset, `expected <plist>, found <${tag.closing ? '/' : ''}${tag.name}>`)
  }
  inPlist = true

  const inner = readTag()
  if (!inner || (inner.closing && inner.name === 'plist')) return undefined
  const root = parseValue(inner)

  // CF rejects the file unless the one value is followed by `</plist>`, with
  // only comments and whitespace between: a missing close tag ("unexpected
  // EOF"), stray text, or a second value ("plist can only include one
  // object"). It stops reading at `</plist>`, so whatever follows is ignored.
  const close = readTag('</plist>')
  if (!close) {
    fail(i, 'expected </plist> before the end of the file')
  } else if (!close.closing) {
    fail(
      close.offset,
      `a <plist> holds one value, so expected </plist>, found a second <${close.name}>`,
    )
  } else if (close.name !== 'plist') {
    fail(close.offset, `expected </plist>, found </${close.name}>`)
  }
  return root
}

/** Every element CF reads in a property list; it rejects a file with any other. */
const PLIST_TAGS = new Set([
  'plist',
  'dict',
  'key',
  'array',
  'string',
  'integer',
  'real',
  'true',
  'false',
  'date',
  'data',
])

/** Whitespace as XML, and so CF, defines it. */
const XML_SPACE = new Set([' ', '\t', '\r', '\n'])

/**
 * One character for a message. One that does not show, or shows as a plain
 * space, is named by code point: a no-break space quoted would read `" "`.
 */
function describeCharacter(text: string, offset: number): string {
  const code = text.codePointAt(offset) ?? 0
  const char = String.fromCodePoint(code)
  return /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(char)
    ? `"${char}"`
    : `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
}

/** What may follow `<` in a close tag: `/`, the name, then whitespace only. */
const CLOSE_TAG_BODY = /^\/[^\s/>]+[ \t\r\n]*$/

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/**
 * Decode the entities in one run of character data, the way CoreFoundation
 * does.
 *
 * Anything CF refuses -- an unknown name, a bare `&`, `&#1f;`, `&#X41;`, a
 * surrogate or a code point past U+10FFFF -- makes it reject the whole file,
 * so here it is a parse error at that spot. Handing such a number to
 * `String.fromCodePoint` instead used to throw a RangeError that ended the
 * run with a stack trace and no file name.
 *
 * @param offset where `raw` starts in the file, so the error has a line
 */
function decodeXmlEntities(
  raw: string,
  offset: number,
  fail: (offset: number, message: string) => never,
): string {
  const decode = (
    match: string,
    name: string | undefined,
    decimal: string | undefined,
    hex: string | undefined,
    at: number,
  ): string => {
    if (name !== undefined) return XML_ENTITIES[name] as string
    if (decimal !== undefined || hex !== undefined) {
      // CF reads `&#;` and `&#x;` as NUL, so no digits is zero here too.
      const code = decimal !== undefined ? parseInt(decimal || '0', 10) : parseInt(hex || '0', 16)
      if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) return String.fromCodePoint(code)
    }
    const bad = match === '&' ? (/^&[^\s&<;]*;?/.exec(raw.slice(at))?.[0] ?? match) : match
    return fail(
      offset + at,
      bad === '&' ? 'unescaped "&" (write &amp;)' : `invalid character reference ${bad}`,
    )
  }
  return raw.replace(/&(?:(amp|lt|gt|quot|apos)|#([0-9]*)|#x([0-9a-fA-F]*));|&/g, decode)
}

/**
 * A map keyed by names from the files. With no prototype, a language or branch
 * called `toString` or `constructor` is just a name rather than a lookup that
 * finds an Object.prototype method where there is no translation.
 */
function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

export interface LegacyFileInfo {
  /** Directory that holds the `.lproj` folders. */
  baseDir: string
  /**
   * Language folder name with `.lproj` removed, in its canonical spelling:
   * `pt_BR.lproj` is `pt-BR`, as a String Catalog writes it, and
   * `English.lproj` is `en`.
   */
  language: string
  /** The folder's language as written: `English`, `pt_BR`. */
  folder: string
  /** Table name, e.g. `Localizable`. */
  table: string
  extension: 'strings' | 'stringsdict'
}

/** Pull the language and table out of `.../de.lproj/Localizable.strings`. */
export function legacyFileInfo(path: string): LegacyFileInfo | undefined {
  const normalized = path.split('\\').join('/')
  const folder = basename(dirname(normalized))
  if (!folder.endsWith('.lproj')) return undefined

  const file = basename(normalized)
  const extension = file.endsWith('.stringsdict') ? 'stringsdict' : file.endsWith('.strings') ? 'strings' : undefined
  if (!extension) return undefined

  const written = folder.slice(0, -'.lproj'.length)
  return {
    baseDir: posix.dirname(posix.dirname(normalized)),
    language: canonicalLanguage(written),
    folder: written,
    table: file.slice(0, -(extension.length + 1)),
    extension,
  }
}

export interface LegacyFile {
  path: string
  buffer: Buffer
}

export interface AssembleOptions {
  /**
   * The configured source language. A table with a file for it uses that
   * file; one without falls back to Base.lproj -- see `legacySourceLanguage`.
   */
  sourceLanguage?: string | undefined
  /**
   * The development language of the whole scan (see `developmentLanguage`):
   * the source of a table with no Base.lproj, whether it has a file for it
   * or not. Defaults to `sourceLanguage`, else `en`.
   */
  developmentLanguage?: string | undefined
  /**
   * Called for each file that fails to parse. When supplied, that one file is
   * skipped and the rest of the tables still assemble, so a single broken file
   * reports as a single broken file rather than swallowing every other table.
   * When omitted, the error propagates.
   */
  onError?: ((error: CatalogParseError) => void) | undefined
  /** Called for each file that is read but not checked; see `shadowedFiles`. */
  onWarning?: ((message: string) => void) | undefined
}

/**
 * Which language a legacy table is translated from.
 *
 * The configured source language when the table has a file for it; else
 * Base.lproj, which holds the development language's strings by definition;
 * else the development language -- whether or not the table has a file for
 * it.
 *
 * Never a translation. Tables with no development-language file are common:
 * a storyboard's strings live in Base.lproj/Main.storyboard, and InfoPlist's
 * in Info.plist, neither of them a table. Taking the alphabetically first
 * language as the source in that case exempted it from every check -- a
 * German storyboard missing a button passed, because German was "the
 * source", even with `required: [de]`. With a source the table has no file
 * for, every language it does have is a target, against every key any of
 * them declares.
 */
export function legacySourceLanguage(
  languages: readonly string[],
  options: Pick<AssembleOptions, 'sourceLanguage' | 'developmentLanguage'> = {},
): string {
  const configured = options.sourceLanguage === BASE ? undefined : options.sourceLanguage
  if (configured !== undefined && languages.includes(configured)) return configured
  if (languages.includes(BASE)) return BASE
  return options.developmentLanguage ?? configured ?? 'en'
}

/**
 * Group `.lproj` files into one catalog per table.
 *
 * `Localizable.strings` and `Localizable.stringsdict` are the same table -- the
 * stringsdict supplies plural forms for keys the strings file declares -- so
 * they merge rather than becoming two catalogs that each look half-empty.
 */
export function assembleLegacyCatalogs(
  files: LegacyFile[],
  options: AssembleOptions = {},
): Catalog[] {
  interface Table {
    baseDir: string
    table: string
    languages: Set<string>
    /** key -> language -> localization */
    keys: Map<string, Map<string, Localization>>
    /** key -> language -> where that language's file declares it */
    declared: Map<string, Map<string, SourceLocation>>
    /**
     * key -> first location seen: the entry's anchor when its source
     * language does not declare it, as for an orphan key.
     */
    anchors: Map<string, SourceLocation>
    order: string[]
    duplicateKeys: DuplicateKey[]
  }

  const tables = new Map<string, Table>()
  const shadowed = shadowedFiles(files)

  for (const file of files) {
    const info = legacyFileInfo(file.path)
    if (!info) continue
    const readInstead = shadowed.get(file.path)
    if (readInstead !== undefined) {
      options.onWarning?.(
        `${file.path} is not checked: ${readInstead} is the same table in the same language ` +
          `(${info.language}), and an app reads only one of them`,
      )
    }

    const id = `${info.baseDir}\u0000${info.table}`
    let table = tables.get(id)
    if (!table) {
      table = {
        baseDir: info.baseDir,
        table: info.table,
        languages: new Set(),
        keys: new Map(),
        declared: new Map(),
        anchors: new Map(),
        order: [],
        duplicateKeys: [],
      }
      tables.set(id, table)
    }
    table.languages.add(info.language)

    const record = (key: string, localization: Localization, loc: SourceLocation): void => {
      // Still parsed, so a broken copy is reported, but not one of its
      // strings is what the app shows.
      if (readInstead !== undefined) return
      let byLanguage = table.keys.get(key)
      if (!byLanguage) {
        byLanguage = new Map()
        table.keys.set(key, byLanguage)
        table.order.push(key)
      }
      // Only a redeclaration *within the same file* is a duplicate. A key that
      // appears in both `Localizable.strings` and `Localizable.stringsdict` is
      // the documented way to give a key plural forms, not a mistake.
      const previous = byLanguage.get(info.language)
      if (previous && previous.loc.file === loc.file) {
        table.duplicateKeys.push({ key, loc, firstLoc: previous.loc, language: info.language })
      }

      byLanguage.set(info.language, localization)
      const where = table.declared.get(key) ?? new Map<string, SourceLocation>()
      where.set(info.language, loc)
      table.declared.set(key, where)
      if (!table.anchors.has(key)) table.anchors.set(key, loc)
    }

    try {
      if (info.extension === 'strings') {
        for (const entry of parseStringsFile(file.path, file.buffer)) {
          record(
            entry.key,
            { unit: { state: 'translated', value: entry.value }, loc: entry.loc },
            entry.loc,
          )
        }
      } else {
        for (const entry of parseStringsdictFile(file.path, file.buffer)) {
          // A stringsdict entry supersedes the flat string for the same key: it
          // is the richer, plural-aware definition of the same table entry.
          // One this reader got nothing out of -- a rule type it does not know
          // -- must not throw a working flat translation away, though.
          const { unit, variations, substitutions } = entry.localization
          const flat = table.keys.get(entry.key)?.get(info.language)
          const empty = !unit && !variations && !substitutions
          if (empty && flat) continue
          // The flat string is still what a device its device rule does not
          // list shows.
          if (flat?.unit && flat.loc.file !== entry.loc.file) entry.localization.flatFallback = true
          record(entry.key, entry.localization, entry.loc)
        }
      }
    } catch (error) {
      if (!options.onError || !(error instanceof CatalogParseError)) throw error
      options.onError(error)
    }
  }

  return [...tables.values()]
    .map((table): Catalog => {
      const languages = [...table.languages].sort()
      const sourceLanguage = legacySourceLanguage(languages, options)

      const entries: CatalogEntry[] = table.order.map((key) => ({
        key,
        shouldTranslate: true,
        localizations: Object.assign(
          dictionary<Localization>(),
          Object.fromEntries(table.keys.get(key) ?? []),
        ),
        // The source file's line, where the key is defined, rather than the
        // first file read: de.lproj sorts before en.lproj, and "no fr
        // translation" belongs on the English line, not on a German one.
        loc: table.declared.get(key)?.get(sourceLanguage) ??
          table.anchors.get(key) ?? { file: table.baseDir, line: 1 },
      }))

      return {
        // Synthetic: a legacy table spans one file per language, so the catalog
        // identity is the table, while every issue still points at a real file.
        path: posix.join(table.baseDir, `${table.table}.strings`),
        format: 'strings',
        sourceLanguage,
        entries,
        languages,
        duplicateKeys: table.duplicateKeys,
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Files of a table that another file stands in front of, each with that file.
 *
 * Two folders can spell one language -- `English.lproj` and `en.lproj`,
 * `pt_BR.lproj` and `pt-BR.lproj` -- and a table can have a file in each. A
 * bundle loads one file per table, language and kind, looking in `en.lproj`
 * before `English.lproj`. Merging the two key by key checked strings the app
 * never shows, and a key in only the other file passed as translated; so the
 * file in the canonically spelled folder is read, the first by path when
 * none is, and the other is reported.
 */
function shadowedFiles(files: LegacyFile[]): Map<string, string> {
  const groups = new Map<string, Array<{ path: string; canonical: boolean }>>()
  for (const { path } of files) {
    const info = legacyFileInfo(path)
    if (!info) continue
    const id = [info.baseDir, info.table, info.language, info.extension].join('\u0000')
    const group = groups.get(id) ?? []
    group.push({ path, canonical: info.folder === info.language })
    groups.set(id, group)
  }

  const shadowed = new Map<string, string>()
  for (const group of groups.values()) {
    const [read, ...rest] = group.sort(
      (a, b) => Number(b.canonical) - Number(a.canonical) || a.path.localeCompare(b.path),
    )
    for (const { path } of rest) if (read) shadowed.set(path, read.path)
  }
  return shadowed
}
