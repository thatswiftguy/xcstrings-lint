/**
 * Format-specifier parsing and comparison.
 *
 * This is the highest-value check in the tool. A missing translation shows the
 * wrong language; a specifier mismatch between `"You have %lld items"` and
 * `"Sie haben %@ Artikel"` reads a 64-bit integer as an object pointer and
 * crashes at runtime.
 *
 * Grammar (C99 + Apple extensions + String Catalog extensions):
 *
 *     %[argnum$][flags][width][.precision][length]conversion
 *     %%                  literal percent
 *     %<anything else>    the % is dropped, reads no argument (malformed)
 *     %[argnum$]#@name@   String Catalog substitution reference
 *     %arg                the substituted argument, inside a substitution branch
 *
 * The two String Catalog forms have to be special-cased: `#` is a valid C flag
 * and `@` a valid conversion, so `%1$#@files@` would otherwise scan as "object
 * at position 1" when it actually stands in for whatever `formatSpecifier` the
 * substitution declares -- usually `lld`.
 *
 * Foundation is looser than C99 about the middle part: it takes flags, width,
 * precision and length in any order. It is also stricter about the end: a
 * conversion it does not know is printed as text without reading an argument,
 * which shifts every sequential specifier after it. The tokeniser follows the
 * runtime, not the standard, because the runtime is what crashes.
 */

export type TypeClass =
  | 'object'
  | 'string'
  | 'integer'
  | 'float'
  | 'char'
  | 'pointer'
  | 'count'
  | 'unknown'

/**
 * Argument width implied by the length modifier. It matters for integers
 * (`%lld` vs `%d`), for wide strings and characters (`%ls` vs `%s`), and for
 * `L` on a floating conversion (long double). `l` on a floating conversion is
 * a no-op in C, so `%lf` is `default` -- the same double as `%f`.
 */
export type WidthClass = 'default' | 'char' | 'short' | 'long' | 'longlong' | 'size' | 'intmax'

export type SpecifierKind = 'conversion' | 'substitution' | 'argument'

export interface FormatSpecifier {
  kind: SpecifierKind
  /** Exact source text, e.g. `%1$lld`. Used verbatim in messages. */
  raw: string
  /** 1-based argument position: explicit from `n$`, otherwise sequential. */
  position: number
  explicitPosition: boolean
  offset: number
  conversion?: string
  /** The flag characters as written, e.g. `-0`. Unset when there are none. */
  flags?: string
  length?: string
  typeClass?: TypeClass
  width?: WidthClass
  /** Set when `kind === 'substitution'`. */
  substitutionName?: string
  /** True when width or precision is `*`, which consumes an extra argument. */
  consumesExtraArgs?: boolean
  /**
   * The `int` arguments a `*` width or precision reads, in the order they are
   * read: width, then precision, then the value at `position`. So `%*d|%@`
   * reads three arguments, and `%1$*2$d` reads its width from argument 2.
   */
  stars?: FormatStar[]
}

export interface FormatStar {
  role: 'width' | 'precision'
  position: number
}

// Not glibc's `'` grouping flag or `Z` length: Foundation knows neither, and
// prints `%'d` as `'d` and `%Zd` as `Zd`, reading no argument. Turkish writes
// `%50'lik` in prose, which is that same `%'`.
const FLAGS = '-+ #0'
const LENGTH_MODIFIERS = ['hh', 'll', 'h', 'l', 'L', 'q', 'j', 'z', 't'] as const

/**
 * Every conversion Foundation reads an argument for. Any other character after
 * a `%` is printed as text and reads nothing -- see `MalformedSpecifier`.
 */
const TYPE_CLASSES: Record<string, TypeClass> = {
  '@': 'object',
  s: 'string',
  S: 'string',
  d: 'integer',
  i: 'integer',
  o: 'integer',
  u: 'integer',
  x: 'integer',
  X: 'integer',
  D: 'integer',
  U: 'integer',
  O: 'integer',
  f: 'float',
  F: 'float',
  e: 'float',
  E: 'float',
  g: 'float',
  G: 'float',
  a: 'float',
  A: 'float',
  c: 'char',
  C: 'char',
  p: 'pointer',
  // Pascal string: rare, but Foundation reads a pointer argument for it.
  P: 'pointer',
  n: 'count',
}

const WIDTHS: Record<string, WidthClass> = {
  hh: 'char',
  h: 'short',
  l: 'long',
  ll: 'longlong',
  q: 'longlong',
  L: 'longlong',
  z: 'size',
  t: 'size',
  j: 'intmax',
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9'

/**
 * C makes `l` a no-op on a/e/f/g, and Swift extracts every interpolated Double
 * as `%lf`, so a translator's `%.2f` would otherwise draw a width warning on
 * every price in the app. `L` (long double) really is a different size and
 * keeps its width.
 */
function widthOf(typeClass: TypeClass, length: string | undefined): WidthClass {
  if (length === undefined) return 'default'
  if (typeClass === 'float' && length === 'l') return 'default'
  return WIDTHS[length] ?? 'default'
}

/**
 * A `%` that does not start a format specifier, like the look-alike typo
 * `%lI` (capital I for l). Foundation drops the `%`, prints the rest as text
 * and reads no argument for it, so it takes no position -- and every
 * sequential specifier after it reads the argument meant for the one before.
 * One the string ends inside, like a lone trailing `%`, is dropped whole.
 */
export interface MalformedSpecifier {
  /** Exact source text, e.g. `%lI`. */
  raw: string
  offset: number
  /**
   * The argument it stands where: explicit from `n$`, otherwise the next
   * sequential one. It names the slot the writer presumably meant; nothing is
   * read from it.
   */
  position: number
}

export interface FormatScan {
  /** Everything that reads an argument, in the order it appears. */
  specifiers: FormatSpecifier[]
  malformed: MalformedSpecifier[]
}

export interface ScanOptions {
  /**
   * Read a sequential conversion with the space flag as a literal `%` and
   * the word after it -- `50% off` rather than `% o`. Right for a string
   * that is never formatted; see `isFormatString`.
   */
  literalPercents?: boolean
  /**
   * With `literalPercents`, also read a bare `%` (or `%-`) and one conversion
   * letter that run straight into a Latin-script word as prose -- German
   * `50%ige`, `100%ig` and `50%-ige`, Spanish `50%de`. Right for a
   * translation of a string nothing formats, which shows it as typed. Only a
   * Latin letter after it counts: `%d个文件` and `%dшт.` are placeholders. Not
   * for deciding whether a string is formatted: `%dh %dm` would read as prose.
   */
  wordSuffixes?: boolean
  /**
   * The String Catalog substitutions the string names. xcstringstool writes
   * an unpositioned `%#@photos@` as `%<argNum>$#@photos@`, so it reads the
   * argument its substitution declares and the next plain specifier still
   * reads the next argument in turn: `%#@photos@ von %@` with argNum 2 is
   * "5 Fotos von Anna". Only a catalog has argNum; a stringsdict reads an
   * unpositioned `%#@name@` as the next argument, like any other specifier.
   */
  substitutions?: Record<string, { argNum?: number }> | undefined
}

/**
 * Tokenise a string the way Foundation's formatter does.
 *
 * Between the `%` and the conversion, Foundation takes flags, width, precision
 * and length in any order -- `%ll d` and `%ll-5d` both format an Int64 -- so
 * this does too, rather than holding translations to C99's order and calling
 * strings that work malformed.
 */
export function scanFormatSpecifiers(value: string, options: ScanOptions = {}): FormatScan {
  const specifiers: FormatSpecifier[] = []
  const malformed: MalformedSpecifier[] = []
  let implicit = 0
  let i = 0

  while (i < value.length) {
    if (value[i] !== '%') {
      i++
      continue
    }

    const start = i
    i++
    // A `%` the string ends in is dropped, as a `%)` would print `)`:
    // "Akku bei %lld%" shows "Akku bei 42".
    if (i >= value.length) {
      malformed.push({ raw: '%', offset: start, position: implicit + 1 })
      break
    }

    // %% -- a literal percent, not an argument.
    if (value[i] === '%') {
      i++
      continue
    }

    // %arg -- String Catalog placeholder for the substituted argument itself.
    if (value.startsWith('arg', i) && !/[A-Za-z0-9]/.test(value[i + 3] ?? '')) {
      i += 3
      specifiers.push({
        kind: 'argument',
        raw: value.slice(start, i),
        position: ++implicit,
        explicitPosition: false,
        offset: start,
      })
      continue
    }

    let position: number | undefined
    let digits = i
    while (isDigit(value[digits])) digits++
    if (digits > i && value[digits] === '$') {
      position = Number(value.slice(i, digits))
      i = digits + 1
    }

    // [argnum$]#@name@ -- substitution reference. Must precede flag scanning,
    // because '#' is itself a valid flag.
    if (value[i] === '#' && value[i + 1] === '@') {
      const close = value.indexOf('@', i + 2)
      if (close !== -1) {
        const name = value.slice(i + 2, close)
        i = close + 1
        // A position written out wins: xcstringstool keeps `%1$#@photos@`.
        const at = position ?? declaredArgument(options.substitutions, name)
        specifiers.push({
          kind: 'substitution',
          raw: value.slice(start, i),
          position: at ?? ++implicit,
          explicitPosition: at !== undefined,
          offset: start,
          substitutionName: name,
        })
        continue
      }
    }

    // A `*` reads an int argument of its own, ahead of the value; `*n$` names
    // which one. Positions are handed out once the conversion is known.
    const stars: Array<{ role: FormatStar['role']; explicit: number | undefined }> = []
    const readStar = (role: FormatStar['role']): void => {
      i++
      let end = i
      while (isDigit(value[end])) end++
      if (end > i && value[end] === '$') {
        stars.push({ role, explicit: Number(value.slice(i, end)) })
        i = end + 1
      } else {
        stars.push({ role, explicit: undefined })
      }
    }

    let flags = ''
    let length: string | undefined
    let conversion: string | undefined
    while (i < value.length) {
      const c = value[i] as string
      if (FLAGS.includes(c)) {
        flags += c
        i++
      } else if (isDigit(c)) {
        let end = i
        while (isDigit(value[end])) end++
        // Width or precision -- unless a `$` follows, which names the
        // argument wherever it appears, as it does in Foundation.
        if (value[end] === '$') {
          position = Number(value.slice(i, end))
          end++
        }
        i = end
      } else if (c === '*') {
        readStar('width')
      } else if (c === '.') {
        i++
        if (value[i] === '*') readStar('precision')
      } else {
        const modifier = LENGTH_MODIFIERS.find((m) => value.startsWith(m, i))
        if (modifier === undefined) {
          conversion = c
          i++
          break
        }
        // Foundation adds up split modifiers: `%l l d` reads a long long.
        length =
          length === modifier && (modifier === 'l' || modifier === 'h')
            ? modifier + modifier
            : modifier
        i += modifier.length
      }
    }
    // The string ran out before a conversion -- `%lld%.`, `50 % ` -- and
    // Foundation shows none of it.
    if (conversion === undefined) {
      malformed.push({ raw: value.slice(start), offset: start, position: position ?? implicit + 1 })
      break
    }

    const typeClass = TYPE_CLASSES[conversion]
    if (typeClass === undefined) {
      // The `%` is dropped and the rest printed as text, reading nothing --
      // not even for a `*` -- so the sequential count does not move.
      malformed.push({
        raw: value.slice(start, i),
        offset: start,
        position: position ?? implicit + 1,
      })
      continue
    }

    // `Up to 50% off` scans as `% o`, an octal integer with the space flag.
    // Neither Swift nor Xcode ever writes that flag, so in a string nothing
    // formats it is prose: skip just the `%` and read on from there.
    // `50%ige` scans as `%i` with a word after it, and the hyphenated
    // `50%-ige` as `%-i`. A placeholder someone means has a length (`%lld`),
    // a position, or no letter straight after. Only a Latin letter counts:
    // Chinese, Japanese, Korean and Russian run a real placeholder straight
    // into the next word (`%d个文件`, `%dшт.`), and their prose never needs
    // this -- `%オ` is no conversion at all.
    const raw = value.slice(start, i)
    const suffix =
      options.wordSuffixes === true &&
      (raw === `%${conversion}` || raw === `%-${conversion}`) &&
      /[A-Za-z]/.test(conversion) &&
      /\p{Script=Latin}/u.test(value[i] ?? '')
    if (options.literalPercents && position === undefined && (flags.includes(' ') || suffix)) {
      i = start + 1
      continue
    }

    // C reads width, then precision, then the value -- so the stars take the
    // implicit positions before the conversion does.
    const resolvedStars = stars.map(({ role, explicit }) => ({
      role,
      position: explicit ?? ++implicit,
    }))
    specifiers.push({
      kind: 'conversion',
      raw,
      position: position ?? ++implicit,
      explicitPosition: position !== undefined,
      offset: start,
      conversion,
      ...(flags === '' ? {} : { flags }),
      ...(length === undefined ? {} : { length }),
      typeClass,
      width: widthOf(typeClass, length),
      ...(resolvedStars.length > 0 ? { consumesExtraArgs: true, stars: resolvedStars } : {}),
    })
  }

  return { specifiers, malformed }
}

/** The argument a substitution's argNum names, when it names a usable one. */
function declaredArgument(
  substitutions: ScanOptions['substitutions'],
  name: string,
): number | undefined {
  if (!substitutions || !Object.hasOwn(substitutions, name)) return undefined
  const argNum = substitutions[name]?.argNum
  return argNum !== undefined && Number.isInteger(argNum) && argNum >= 1 ? argNum : undefined
}

/** Every specifier in `value` that reads an argument. */
export function parseFormatSpecifiers(value: string, options: ScanOptions = {}): FormatSpecifier[] {
  return scanFormatSpecifiers(value, options).specifiers
}

/**
 * Whether `value` looks like a string that is formatted with arguments, as
 * opposed to prose with a percent sign in it.
 *
 * Xcode only formats a string it extracted with an interpolation, and in one
 * of those it writes every literal `%` as `%%` -- so `Up to 50% off` is
 * shown exactly as typed and its `% o` reads nothing. A string with `%%` is
 * written to be formatted, and so is one with any specifier other than a
 * sequential one with the space flag. `%1$ d` is still a specifier: nobody
 * types `1$` into prose.
 *
 * Known gap: with no space, `100%complete` and `50%off` still read as `%c`
 * and `%o`, because `%d` with no space before the next word is a real
 * specifier too -- `%dh %dm`. A translation of a string this says is not
 * formatted is read more leniently; see `ScanOptions.wordSuffixes`.
 */
export function isFormatString(value: string): boolean {
  return value.includes('%%') || parseFormatSpecifiers(value, { literalPercents: true }).length > 0
}

/**
 * `substitution`: a `%#@name@` at an argument its source counterpart does not
 * read, though the type there matches -- it shows another argument's count.
 */
export type MismatchKind = 'missing' | 'extra' | 'type' | 'width' | 'malformed' | 'substitution'

export interface FormatMismatch {
  kind: MismatchKind
  /**
   * `error` for anything that changes how the argument is read -- that is a
   * crash. `warn` for a width change within the same type class, which is a
   * real bug on 64-bit but usually prints garbage rather than trapping.
   */
  severity: 'error' | 'warn'
  /** For `malformed`, the argument it stands where; it reads none. */
  position: number
  expected?: string
  found?: string
  message: string
}

/** What a `%#@name@` needs from its substitution: its type, and in a catalog its argument. */
export type SubstitutionTable = Record<string, { formatSpecifier?: string; argNum?: number }>

export interface FormatComparisonOptions {
  /**
   * Substitution tables, used to resolve `%#@name@` down to a real conversion
   * at the argument it reads; see `ScanOptions.substitutions`.
   */
  sourceSubstitutions?: SubstitutionTable | undefined
  targetSubstitutions?: SubstitutionTable | undefined
  /**
   * Whether the strings are formatted with arguments at runtime. Defaults to
   * `isFormatString(source)`. Pass it when that depends on more than this one
   * string: a plural branch that names no argument is still formatted with
   * the entry's arguments.
   */
  formatted?: boolean
  /**
   * For two branches of a substitution: the `formatSpecifier` each side's
   * substitution declares, which is what its `%arg` reads -- xcstringstool
   * compiles `%arg` to exactly that. Without it `%arg` has no type, and a
   * branch that reads the count as `%@` goes unreported.
   */
  sourceArgument?: string | undefined
  targetArgument?: string | undefined
  /**
   * For each of the translation's substitutions, the source substitution it
   * translates, when a translator renamed a stringsdict variable. Any other
   * is held to the source's of the same name.
   */
  substitutionSources?: ReadonlyMap<string, string> | undefined
}

interface Resolved {
  specifier: FormatSpecifier
  typeClass: TypeClass
  width: WidthClass
  display: string
  /** For a `%#@name@` or `%arg`, the conversion its declaration names: `lld`. */
  declared?: string
}

/**
 * How to name the two sides of a type or width mismatch. When both are
 * substitution or `%arg` references, their tokens say nothing about the
 * types that differ: a retyped `%#@photos@` reads the same on both sides,
 * and `%1$#@folders@` against a retyped `%#@folders@` (or a renamed
 * `%#@ordner@`) points only at a difference that is legal. So each is named
 * with its declared type -- "expected %#@photos@ (%lld) ..., found
 * %#@photos@ (%@)". A plain conversion on either side already names a type.
 */
function spellings(reference: Resolved, occurrence: Resolved): [string, string] {
  if (reference.declared === undefined || occurrence.declared === undefined) {
    return [reference.display, occurrence.display]
  }
  const typed = ({ display, declared }: Resolved): string => `${display} (%${declared})`
  return [typed(reference), typed(occurrence)]
}

/**
 * Resolve a substitution reference to the conversion it actually stands for, so
 * `%1$#@files@` declared as `lld` compares equal to a plain `%1$lld`.
 */
function resolve(
  specifier: FormatSpecifier,
  substitutions: SubstitutionTable | undefined,
  argument: string | undefined,
): Resolved {
  if (specifier.kind === 'substitution' || specifier.kind === 'argument') {
    const declared =
      specifier.kind === 'argument'
        ? argument
        : substitutions?.[specifier.substitutionName ?? '']?.formatSpecifier
    if (declared) {
      const parsed = parseFormatSpecifiers(`%${declared}`)[0]
      if (parsed) {
        return {
          specifier,
          typeClass: parsed.typeClass ?? 'unknown',
          width: parsed.width ?? 'default',
          display: specifier.raw,
          declared,
        }
      }
    }
    // Undeclared: we know it is *an* argument but not its type.
    return { specifier, typeClass: 'unknown', width: 'default', display: specifier.raw }
  }

  return {
    specifier,
    typeClass: specifier.typeClass ?? 'unknown',
    width: specifier.width ?? 'default',
    display: specifier.raw,
  }
}

/**
 * Every occurrence of every position, in reading order. A repeated position is
 * legal (`%1$@ ... %1$@`), and each occurrence reads the argument again -- so
 * a wrong type on any one of them crashes, not just on the last.
 */
function byPosition(
  specifiers: FormatSpecifier[],
  substitutions: SubstitutionTable | undefined,
  argument?: string,
): Map<number, Resolved[]> {
  const map = new Map<number, Resolved[]>()
  const add = (position: number, resolved: Resolved): void => {
    const existing = map.get(position)
    if (existing) existing.push(resolved)
    else map.set(position, [resolved])
  }
  for (const specifier of specifiers) {
    // A `*` is a C `int`, whatever the conversion it pads.
    for (const star of specifier.stars ?? []) {
      add(star.position, {
        specifier,
        typeClass: 'integer',
        width: 'default',
        display: `the * ${star.role} of ${specifier.raw}`,
      })
    }
    add(specifier.position, resolve(specifier, substitutions, argument))
  }
  return map
}

/**
 * The one type the source reads at a position, or undefined when there is
 * nothing to stand behind: every occurrence is unresolved, or the source
 * itself uses two types there. The second is a bug in the source string, and
 * this check runs once per language -- reporting it here would blame every
 * translation for it.
 */
function expectationFor(
  occurrences: Resolved[],
): { reference: Resolved; widthKnown: boolean } | undefined {
  const known = occurrences.filter((o) => o.typeClass !== 'unknown')
  const [reference] = known
  if (!reference) return undefined
  if (known.some((o) => o.typeClass !== reference.typeClass)) return undefined
  // Same type but two widths in the source: still check the type, but there
  // is no single width to hold the translation to.
  return { reference, widthKnown: known.every((o) => o.width === reference.width) }
}

/** One entry per distinct spelling, so `%1$@ ... %1$@` is one problem, not two. */
function distinctByDisplay(occurrences: Resolved[]): Resolved[] {
  const seen = new Set<string>()
  return occurrences.filter((o) => {
    if (seen.has(o.display)) return false
    seen.add(o.display)
    return true
  })
}

/**
 * A malformed `%` in a translation that gets formatted. In one that does not,
 * the `%` shows as typed; and a slip the source makes too is the source's
 * problem.
 */
function malformedIn(source: FormatScan, target: FormatScan): FormatMismatch[] {
  const inSource = new Set(source.malformed.map((m) => m.raw))
  const seen = new Set<string>()
  const out: FormatMismatch[] = []
  for (const token of target.malformed) {
    if (inSource.has(token.raw) || seen.has(token.raw)) continue
    seen.add(token.raw)
    out.push({
      kind: 'malformed',
      severity: 'error',
      position: token.position,
      found: token.raw,
      message: `found ${token.raw}, which is not a format specifier: Foundation drops the % and reads no argument`,
    })
  }
  return out
}

/**
 * Compare the specifiers of a source string against a translation.
 *
 * Order may legitimately differ -- that is the entire point of positional
 * specifiers -- so this compares the index-to-type mapping, never the sequence.
 */
export function compareFormatSpecifiers(
  source: string,
  target: string,
  options: FormatComparisonOptions = {},
): FormatMismatch[] {
  // Whether a `%` is prose depends on whether anything formats the string,
  // which the source decides: a translator's unescaped `% d` in a formatted
  // string reads an argument that was never passed.
  const formatted = options.formatted ?? isFormatString(source)
  const { sourceSubstitutions, targetSubstitutions, sourceArgument, targetArgument } = options
  const prose = !formatted
  const sourceScan = scanFormatSpecifiers(source, {
    literalPercents: prose,
    wordSuffixes: prose,
    substitutions: sourceSubstitutions,
  })
  const targetScan = scanFormatSpecifiers(target, {
    literalPercents: prose,
    wordSuffixes: prose,
    substitutions: targetSubstitutions,
  })
  const sourceMap = byPosition(sourceScan.specifiers, sourceSubstitutions, sourceArgument)
  const targetMap = byPosition(targetScan.specifiers, targetSubstitutions, targetArgument)

  // The arguments each source substitution reads, by name.
  const sourceReads = new Map<string, number[]>()
  for (const { kind, substitutionName: name, position } of sourceScan.specifiers) {
    if (kind !== 'substitution' || name === undefined) continue
    sourceReads.set(name, [...(sourceReads.get(name) ?? []), position])
  }
  /**
   * Whether a translation's `%#@name@` stands at an argument the source
   * substitution it translates does not read. Two variables of one type
   * swapped without positions pass the type check, and each shows the
   * other's count -- "In 1 Ordner: 5 Dateien" for 1 file in 5 folders.
   */
  const readsAnother = (occurrence: Resolved, position: number): boolean => {
    const name = occurrence.specifier.substitutionName
    if (occurrence.specifier.kind !== 'substitution' || name === undefined) return false
    const from = options.substitutionSources?.get(name) ?? name
    const reads = sourceReads.get(from)
    if (reads === undefined || reads.includes(position)) return false
    // Two argNums that differ are the rule's argNum check to report.
    const argNum = targetSubstitutions?.[name]?.argNum
    const sourceArgNum = sourceSubstitutions?.[from]?.argNum
    return argNum === undefined || sourceArgNum === undefined || argNum === sourceArgNum
  }

  // Reported first because it explains the shifted positions that follow.
  const mismatches: FormatMismatch[] = formatted ? malformedIn(sourceScan, targetScan) : []

  const positions = [...new Set([...sourceMap.keys(), ...targetMap.keys()])].sort((a, b) => a - b)

  for (const position of positions) {
    const expected = sourceMap.get(position)?.[0]
    const found = targetMap.get(position)?.[0]

    if (expected && !found) {
      mismatches.push({
        kind: 'missing',
        severity: 'error',
        position,
        expected: expected.display,
        message: `expected ${expected.display} at position ${position}, found nothing`,
      })
      continue
    }

    if (!expected && found) {
      mismatches.push({
        kind: 'extra',
        severity: 'error',
        position,
        found: found.display,
        message: `found ${found.display} at position ${position}, which the source does not have`,
      })
      continue
    }

    if (!expected || !found) continue

    const expectation = expectationFor(sourceMap.get(position) ?? [])
    const occurrences = targetMap.get(position) ?? []

    // An unknown type in the translation is an unresolved substitution or
    // `%arg`; do not invent a mismatch we cannot stand behind.
    const comparable = occurrences.filter((o) => o.typeClass !== 'unknown')

    if (expectation) {
      const { reference } = expectation
      const wrongType = distinctByDisplay(
        comparable.filter((o) => o.typeClass !== reference.typeClass),
      )
      for (const occurrence of wrongType) {
        const [want, got] = spellings(reference, occurrence)
        mismatches.push({
          kind: 'type',
          severity: 'error',
          position,
          expected: want,
          found: got,
          message: `expected ${want} at position ${position}, found ${got}`,
        })
      }
      // A crash at this position outranks anything else at the same one.
      if (wrongType.length > 0) continue
    }

    const swapped = distinctByDisplay(occurrences.filter((o) => readsAnother(o, position)))
    for (const occurrence of swapped) {
      mismatches.push({
        kind: 'substitution',
        severity: 'error',
        position,
        expected: expected.display,
        found: occurrence.display,
        message: `expected ${expected.display} at position ${position}, found ${occurrence.display}`,
      })
    }
    // A count shown in the wrong place outranks a width change.
    if (swapped.length > 0 || !expectation?.widthKnown) continue
    const { reference } = expectation

    for (const occurrence of distinctByDisplay(
      comparable.filter((o) => o.width !== reference.width),
    )) {
      const [want, got] = spellings(reference, occurrence)
      mismatches.push({
        kind: 'width',
        severity: 'warn',
        position,
        expected: want,
        found: got,
        message: `expected ${want} at position ${position}, found ${got} (same type, different width)`,
      })
    }
  }

  return mismatches
}
