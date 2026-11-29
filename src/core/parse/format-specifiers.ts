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
 *     %[argnum$]#@name@   String Catalog substitution reference
 *     %arg                the substituted argument, inside a substitution branch
 *
 * The two String Catalog forms have to be special-cased: `#` is a valid C flag
 * and `@` a valid conversion, so `%1$#@files@` would otherwise scan as "object
 * at position 1" when it actually stands in for whatever `formatSpecifier` the
 * substitution declares -- usually `lld`.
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

const FLAGS = "-+ #0'"
const LENGTH_MODIFIERS = ['hh', 'll', 'h', 'l', 'L', 'q', 'j', 'z', 't', 'Z'] as const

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
  Z: 'size',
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

export function parseFormatSpecifiers(value: string): FormatSpecifier[] {
  const out: FormatSpecifier[] = []
  let implicit = 0
  let i = 0

  while (i < value.length) {
    if (value[i] !== '%') {
      i++
      continue
    }

    const start = i
    i++
    if (i >= value.length) break

    // %% -- a literal percent, not an argument.
    if (value[i] === '%') {
      i++
      continue
    }

    // %arg -- String Catalog placeholder for the substituted argument itself.
    if (value.startsWith('arg', i) && !/[A-Za-z0-9]/.test(value[i + 3] ?? '')) {
      i += 3
      out.push({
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
        out.push({
          kind: 'substitution',
          raw: value.slice(start, i),
          position: position ?? ++implicit,
          explicitPosition: position !== undefined,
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

    while (i < value.length && FLAGS.includes(value[i] as string)) i++

    if (value[i] === '*') {
      readStar('width')
    } else {
      while (isDigit(value[i])) i++
    }

    if (value[i] === '.') {
      i++
      if (value[i] === '*') {
        readStar('precision')
      } else {
        while (isDigit(value[i])) i++
      }
    }

    let length: string | undefined
    for (const modifier of LENGTH_MODIFIERS) {
      if (value.startsWith(modifier, i)) {
        length = modifier
        i += modifier.length
        break
      }
    }

    const conversion = value[i]
    if (conversion === undefined) break
    i++

    // C reads width, then precision, then the value -- so the stars take the
    // implicit positions before the conversion does.
    const resolvedStars = stars.map(({ role, explicit }) => ({
      role,
      position: explicit ?? ++implicit,
    }))
    const typeClass = TYPE_CLASSES[conversion] ?? 'unknown'
    out.push({
      kind: 'conversion',
      raw: value.slice(start, i),
      position: position ?? ++implicit,
      explicitPosition: position !== undefined,
      offset: start,
      conversion,
      ...(length === undefined ? {} : { length }),
      typeClass,
      width: widthOf(typeClass, length),
      ...(resolvedStars.length > 0 ? { consumesExtraArgs: true, stars: resolvedStars } : {}),
    })
  }

  return out
}

export type MismatchKind = 'missing' | 'extra' | 'type' | 'width'

export interface FormatMismatch {
  kind: MismatchKind
  /**
   * `error` for anything that changes how the argument is read -- that is a
   * crash. `warn` for a width change within the same type class, which is a
   * real bug on 64-bit but usually prints garbage rather than trapping.
   */
  severity: 'error' | 'warn'
  position: number
  expected?: string
  found?: string
  message: string
}

export interface FormatComparisonOptions {
  /** Substitution tables, used to resolve `%#@name@` down to a real conversion. */
  sourceSubstitutions?: Record<string, { formatSpecifier?: string }> | undefined
  targetSubstitutions?: Record<string, { formatSpecifier?: string }> | undefined
}

interface Resolved {
  specifier: FormatSpecifier
  typeClass: TypeClass
  width: WidthClass
  display: string
}

/**
 * Resolve a substitution reference to the conversion it actually stands for, so
 * `%1$#@files@` declared as `lld` compares equal to a plain `%1$lld`.
 */
function resolve(
  specifier: FormatSpecifier,
  substitutions: Record<string, { formatSpecifier?: string }> | undefined,
): Resolved {
  if (specifier.kind === 'substitution') {
    const declared = substitutions?.[specifier.substitutionName ?? '']?.formatSpecifier
    if (declared) {
      const parsed = parseFormatSpecifiers(`%${declared}`)[0]
      if (parsed) {
        return {
          specifier,
          typeClass: parsed.typeClass ?? 'unknown',
          width: parsed.width ?? 'default',
          display: specifier.raw,
        }
      }
    }
    // Undeclared substitution: we know it is *an* argument but not its type.
    return { specifier, typeClass: 'unknown', width: 'default', display: specifier.raw }
  }

  if (specifier.kind === 'argument') {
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
  substitutions: Record<string, { formatSpecifier?: string }> | undefined,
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
    add(specifier.position, resolve(specifier, substitutions))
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
  const sourceMap = byPosition(parseFormatSpecifiers(source), options.sourceSubstitutions)
  const targetMap = byPosition(parseFormatSpecifiers(target), options.targetSubstitutions)

  const positions = [...new Set([...sourceMap.keys(), ...targetMap.keys()])].sort((a, b) => a - b)
  const mismatches: FormatMismatch[] = []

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

    const expectation = expectationFor(sourceMap.get(position) ?? [])
    if (!expectation) continue
    const { reference, widthKnown } = expectation

    // An unknown type in the translation means we could not resolve it; do
    // not invent a mismatch we cannot stand behind.
    const comparable = (targetMap.get(position) ?? []).filter((o) => o.typeClass !== 'unknown')

    const wrongType = distinctByDisplay(
      comparable.filter((o) => o.typeClass !== reference.typeClass),
    )
    for (const occurrence of wrongType) {
      mismatches.push({
        kind: 'type',
        severity: 'error',
        position,
        expected: reference.display,
        found: occurrence.display,
        message: `expected ${reference.display} at position ${position}, found ${occurrence.display}`,
      })
    }
    // A crash at this position outranks a width change at the same one.
    if (wrongType.length > 0 || !widthKnown) continue

    for (const occurrence of distinctByDisplay(
      comparable.filter((o) => o.width !== reference.width),
    )) {
      mismatches.push({
        kind: 'width',
        severity: 'warn',
        position,
        expected: reference.display,
        found: occurrence.display,
        message: `expected ${reference.display} at position ${position}, found ${occurrence.display} (same type, different width)`,
      })
    }
  }

  return mismatches
}
