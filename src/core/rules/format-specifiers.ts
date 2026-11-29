import { specifierReferenceFor, undefinedSubstitutions } from '../assess.js'
import { integersShownWith } from '../cldr-plurals.js'
import {
  compareFormatSpecifiers,
  isFormatString,
  parseFormatSpecifiers,
  type FormatMismatch,
  type FormatSpecifier,
  type SubstitutionTable,
  type TypeClass,
} from '../parse/format-specifiers.js'
import { leafLabel, leafPathLabel } from '../parse/value-node.js'
import type { CatalogEntry, CatalogFormat, LanguageCode, Leaf, Substitution } from '../types.js'
import type { Rule } from './rule.js'

/** One leaf held to a source string. */
interface Comparison {
  /** The string it was held to. */
  reference: string
  /** What `%arg` reads in `reference`, when the leaf is a substitution's branch. */
  argument?: string | undefined
  /** The substitutions `reference` names, which say where its `%#@name@` reads. */
  substitutions?: SubstitutionTable | undefined
  mismatches: FormatMismatch[]
  /** What the leaf was held to, for the summary. */
  detail: string
}

/**
 * The highest-value check in the tool.
 *
 * A missing translation shows the wrong language. A specifier mismatch between
 * `"You have %lld items"` and `"Sie haben %@ Artikel"` reads a 64-bit integer
 * as an object pointer and crashes at runtime.
 */
export const formatSpecifierRule: Rule = {
  name: 'format-specifiers',
  classes: ['formatSpecifier'],

  run({ assessment, report }) {
    const { format } = assessment.catalog
    for (const { entry, source, pairs } of assessment.entries) {
      // A substitution whose type the build never learns shows no number in
      // the language that left it out, source or translation, and the
      // comparison has no type to hold either side to. That is so of one
      // language on its own, so it needs no source: a table with no source
      // file, or a key only the translation has, shows "(null)" the same.
      const untyped = (language: LanguageCode, leaves: Leaf[], table: Substitutions): void => {
        const isSource = language === assessment.sourceLanguage
        for (const { name, substitution, blank } of untypedSubstitutions(format, leaves, table, isSource)) {
          report({
            class: 'formatSpecifier',
            key: entry.key,
            language,
            loc: substitution.loc,
            message: `${language} [${name}]: ${untypedMessage(format, blank)}`,
            fingerprint: JSON.stringify([name, 'valueType']),
          })
        }
      }
      if (source.explicit) untyped(assessment.sourceLanguage, source.leaves, source.substitutions)
      for (const pair of pairs) {
        untyped(pair.language, pair.leaves, entry.localizations[pair.language]?.substitutions)
      }

      // A position written out that the substitution's own argNum
      // contradicts. Nothing compares it with the source when the source has
      // no argNum, or where the source is wrong the same way, so it is read
      // in each language on its own, the source and a table with no source
      // included. One whose argNum or position is not the source's is
      // reported as that, once.
      if (format === 'xcstrings') {
        const sourceReads = substitutionPositions(
          source.leaves.filter((leaf) => leaf.substitution === undefined),
          source.substitutions,
        )
        const contradicted = (
          language: LanguageCode,
          leaves: Leaf[],
          table: Substitutions,
          translates: ReadonlyMap<string, string> = new Map(),
        ): void => {
          for (const written of writtenAgainstArgNum(leaves, table)) {
            const { name, raw, position, argNum, substitution } = written
            const from = translates.get(name) ?? name
            if ((source.substitutions?.[from]?.argNum ?? argNum) !== argNum) continue
            if (!(sourceReads.get(from)?.includes(position) ?? true)) continue
            report({
              class: 'formatSpecifier',
              key: entry.key,
              language,
              loc: substitution.loc,
              message:
                `${language} [${name}]: ${raw} picks its form from argument ${position}, ` +
                `but its branches show argument ${argNum}`,
              detail: `argNum ${argNum}`,
              fingerprint: JSON.stringify([name, position, 'writtenArgNum']),
            })
          }
        }
        if (source.explicit) {
          contradicted(assessment.sourceLanguage, source.leaves, source.substitutions)
        }
        for (const pair of pairs) {
          const table = entry.localizations[pair.language]?.substitutions
          contradicted(pair.language, pair.leaves, table, pair.substitutionSources)
        }
      }

      // Without a source string there is nothing to compare against, and
      // guessing one invents a mismatch for every key that is an identifier
      // rather than a sentence.
      if (!source.reliable) continue

      // Every branch is formatted with the entry's arguments, even one that
      // names none of them, so whether a `%` is prose is decided per entry:
      // `100 % sicher` in a plural `one` branch still reads an argument.
      const formatted = source.leaves.some((leaf) => isFormatString(leaf.unit.value))
      // An empty source string is the source's own problem, reported as such
      // by the state rule. Compared against it, a correct German string read
      // as "found %lld, which the source does not have".
      const references = source.leaves.filter((leaf) => leaf.unit.value !== '')

      // A `%#@name@` in the source language's own format string with no
      // substitution behind it shows as typed to the people using the app in
      // that language, and xcstringstool refuses the catalog. Only a
      // translation that copied it was reported. Reported once, under the
      // source: a translation that copied it is still reported for its own
      // gap, which fixing the source does not fill.
      if (source.explicit) {
        const root = source.leaves.filter((leaf) => leaf.substitution === undefined)
        for (const { name, reference, leaf } of undefinedSubstitutions(root, source.substitutions)) {
          const label = leafLabel(leaf)
          const where = label === '' ? '' : ` [${label}]`
          report({
            class: 'formatSpecifier',
            key: entry.key,
            language: assessment.sourceLanguage,
            loc: leaf.loc,
            message: `${assessment.sourceLanguage}${where}: %#@${reference}@ names no substitution`,
            detail: `source: ${leaf.unit.value}`,
            fingerprint: JSON.stringify([name, 'undefinedSubstitution']),
          })
        }
      }

      // The source language's own strings, held to the key where the key is
      // the argument list the code passes. Comparing translations with them
      // alone took an English `%@ messages` for the contract: English, which
      // crashes, went unreported, a correct German `%lld` was blamed, and a
      // German copy of the English mistake passed.
      const broken = new Set<Leaf>()
      if (keyIsTheContract(assessment.catalog.format, entry, source.explicit)) {
        const keySpecifiers = parseFormatSpecifiers(entry.key)
        for (const leaf of references) {
          if (leaf.substitution !== undefined) continue
          // A plural branch may say the count in words, and an unused last
          // argument reads nothing wrong; everything else is a break. So is an
          // argument left unread because another is read twice.
          const mismatches = compareFormatSpecifiers(entry.key, leaf.unit.value, {
            targetSubstitutions: source.substitutions,
            formatted: true,
          }).flatMap((mismatch) => {
            if (mismatch.kind !== 'missing') return [mismatch]
            const expected = keySpecifiers.find(
              (specifier) => specifier.position === mismatch.position,
            )
            const reread = rereadIn(leaf.unit.value, source.substitutions, expected?.typeClass)
            if (reread === undefined) return []
            return [{ ...mismatch, message: `${mismatch.message}; ${reread}` }]
          })
          if (mismatches.some((mismatch) => mismatch.kind !== 'width')) broken.add(leaf)

          const label = leafLabel(leaf)
          const where = label === '' ? '' : ` [${label}]`
          for (const mismatch of mismatches) {
            report({
              class: 'formatSpecifier',
              key: entry.key,
              language: assessment.sourceLanguage,
              loc: leaf.loc,
              message: `${assessment.sourceLanguage}${where}: ${mismatch.message}`,
              detail: `key: ${entry.key}`,
              fingerprint: JSON.stringify([label, mismatch.position, mismatch.kind]),
              ...(mismatch.severity === 'warn' ? { forceWarn: true } : {}),
            })
          }
        }
      }

      for (const pair of pairs) {
        const substitutions = entry.localizations[pair.language]?.substitutions

        const compare = (leaf: Leaf): Comparison | undefined => {
          if (leaf.substitution === undefined) {
            const reference = specifierReferenceFor(references, leaf)
            if (!reference) return undefined
            // Held to the key instead of a source string that breaks it.
            if (broken.has(reference)) {
              const mismatches = compareFormatSpecifiers(entry.key, leaf.unit.value, {
                targetSubstitutions: substitutions,
                formatted: true,
              })
              return { reference: entry.key, mismatches, detail: `key: ${entry.key}` }
            }
            const mismatches = compareFormatSpecifiers(reference.unit.value, leaf.unit.value, {
              sourceSubstitutions: source.substitutions,
              targetSubstitutions: substitutions,
              formatted,
              substitutionSources: pair.substitutionSources,
            })
            return {
              reference: reference.unit.value,
              substitutions: source.substitutions,
              mismatches,
              detail: `source: ${reference.unit.value}`,
            }
          }

          // A branch reads its substitution's own argument as `%arg` (or, in
          // a stringsdict, as a bare `%d`), so it is held to the source
          // substitution it translates -- branch against branch, each `%arg`
          // read as its own substitution declares.
          const declared = substitutions?.[leaf.substitution]?.formatSpecifier
          const counterpart = pair.substitutionSources.get(leaf.substitution)
          const reference =
            counterpart === undefined
              ? undefined
              : specifierReferenceFor(references, leaf, counterpart)
          if (reference && counterpart !== undefined) {
            const argument = source.substitutions?.[counterpart]?.formatSpecifier
            const mismatches = compareFormatSpecifiers(reference.unit.value, leaf.unit.value, {
              sourceSubstitutions: source.substitutions,
              targetSubstitutions: substitutions,
              formatted: true,
              sourceArgument: argument,
              targetArgument: declared,
            })
            return {
              reference: reference.unit.value,
              argument,
              mismatches,
              detail: `source: ${reference.unit.value}`,
            }
          }

          // No source branches to go by -- the key is the source string, or
          // only the translation has this substitution -- but the
          // substitution says what its argument is, and the format string is
          // held to the source through it. A branch may leave the argument
          // out, but must not read it as something else.
          //
          // One declared with no formatSpecifier is typed by xcstringstool
          // from the key's argument it reads, whatever the source language
          // says, and its branches kept as written: `%@ Dateien` under the
          // key `%lld files` crashed with nothing to compare it with.
          const keyType =
            declared === undefined && format === 'xcstrings'
              ? keyArgument(entry.key, leaf.substitution, pair.leaves, substitutions)
              : undefined
          const argument = declared ?? keyType
          if (argument === undefined) return undefined
          const mismatches = compareFormatSpecifiers('%arg', leaf.unit.value, {
            formatted: true,
            sourceArgument: argument,
            targetArgument: declared,
          }).filter((m) => m.kind !== 'missing' && m.kind !== 'extra')
          const from = keyType === undefined ? '' : ', as the key does'
          return {
            reference: '%arg',
            argument,
            mismatches,
            detail: `${leaf.substitution} reads %${argument}${from}`,
          }
        }

        // xcstringstool compiles `%arg` to `%<argNum>$...`, so a substitution
        // that names another argument than the source's reads the wrong one:
        // "Anna hat -50681411 Fotos hochgeladen". Nothing in the strings
        // themselves shows it.
        for (const [name, from] of pair.substitutionSources) {
          const translation = substitutions?.[name]
          const expected = source.substitutions?.[from]?.argNum
          if (translation?.argNum === undefined || expected === undefined) continue
          if (translation.argNum === expected) continue
          report({
            class: 'formatSpecifier',
            key: entry.key,
            language: pair.language,
            loc: translation.loc,
            message:
              `${pair.language} [${name}]: the substitution reads argument ` +
              `${translation.argNum}, but the source's reads argument ${expected}`,
            detail: `argNum ${translation.argNum}; source argNum ${expected}`,
            fingerprint: JSON.stringify([name, expected, 'argNum']),
          })
        }

        for (const leaf of pair.leaves) {
          if (leaf.unit.value === '') continue
          const comparison = compare(leaf)
          if (!comparison) continue

          const label = leafLabel(leaf)
          const where = label === '' ? '' : ` [${label}]`
          const mismatches = withoutWordedCounts(comparison, leaf, pair.leaves, pair.language)
          for (const mismatch of mismatches) {
            report({
              class: 'formatSpecifier',
              key: entry.key,
              language: pair.language,
              loc: leaf.loc,
              message: `${pair.language}${where}: ${mismatch.message}`,
              detail: comparison.detail,
              // Which branch, which argument, what kind of break -- so a crash
              // on plural.other is not mistaken for the width warning already
              // on plural.one. The spelling found is left out on purpose: `%@`
              // becoming `%s` at the same argument is the same break.
              fingerprint: JSON.stringify([label, mismatch.position, mismatch.kind]),
              // A width change is a bug but not a crash, so it never escalates
              // past a warning even when formatSpecifiers is set to error.
              ...(mismatch.severity === 'warn' ? { forceWarn: true } : {}),
            })
          }
        }
      }
    }
  },
}

/**
 * A plural branch's mismatches, less a count it says in words.
 *
 * Every branch is held to the source's `other`, which shows the count. A
 * branch whose category is only ever one number may leave it out -- German
 * `one` is "Eine Nachricht", Arabic `two` needs no 2 -- and nothing reads the
 * wrong argument when the last one is unused. One that covers several numbers
 * must show it: a Russian `one` without the %lld reads "Одно сообщение" for 21
 * too. In a language we have no plural rules for, which numbers fall where is
 * a guess, so it is reported but does not block.
 */
function withoutWordedCounts(
  comparison: Comparison,
  leaf: Leaf,
  leaves: Leaf[],
  language: LanguageCode,
): FormatMismatch[] {
  let at = -1
  leaf.path.forEach((step, index) => {
    if (step.kind === 'plural') at = index
  })
  const category = leaf.path[at]?.branch
  if (category === undefined || category === 'other') return comparison.mismatches

  // The group this branch is in: Foundation shows a number whose branch is
  // absent with `other`, and 0 with a `zero` branch when there is one.
  const prefix = leafPathLabel(leaf.path.slice(0, at))
  const branches = new Set<string>()
  for (const other of leaves) {
    const step = other.path[at]
    if (other.substitution !== leaf.substitution || step?.kind !== 'plural') continue
    if (leafPathLabel(other.path.slice(0, at)) === prefix) branches.add(step.branch)
  }
  const shown = integersShownWith(language, category, branches)

  return comparison.mismatches.flatMap((mismatch): FormatMismatch[] => {
    if (mismatch.kind !== 'missing' || !readsTheCount(comparison, mismatch.position)) {
      return [mismatch]
    }
    if (shown === undefined) return [{ ...mismatch, severity: 'warn' }]
    if (shown.length <= 1) return []
    const numbers = `${shown.slice(0, 3).join(', ')}${shown.length > 3 ? ', …' : ''}`
    const message = `${mismatch.message} (${language} uses ${category} for ${numbers})`
    return [{ ...mismatch, message }]
  })
}

/** Whether the reference reads a whole number at that position: the count. */
function readsTheCount(comparison: Comparison, position: number): boolean {
  const { substitutions } = comparison
  return parseFormatSpecifiers(comparison.reference, { substitutions }).some(
    (specifier) =>
      specifier.position === position &&
      (specifier.kind === 'argument'
        ? comparison.argument === undefined ||
          parseFormatSpecifiers(`%${comparison.argument}`)[0]?.typeClass === 'integer'
        : specifier.typeClass === 'integer'),
  )
}

type Substitutions = Record<string, Substitution> | undefined

/**
 * Why an untyped substitution shows no number. A legacy table's
 * substitutions are its stringsdict variables. A type written as "" (or
 * spaces) is the same as none to Foundation: xcstringstool copies a catalog's
 * blank formatSpecifier into NSStringFormatValueTypeKey as it is.
 */
const untypedMessage = (format: CatalogFormat, blank: boolean): string =>
  format === 'xcstrings'
    ? blank
      ? "the substitution's formatSpecifier is empty, so Foundation shows (null)"
      : 'the substitution has no formatSpecifier, so xcstringstool leaves %arg as typed ' +
        'and it shows as a hex number'
    : blank
      ? "the variable's NSStringFormatValueTypeKey is empty, so Foundation shows (null)"
      : 'the variable has no NSStringFormatValueTypeKey, so Foundation shows (null)'

/**
 * The substitutions these strings show whose type the build never learns, by
 * the name each is filed under. `blank` when the type is written but empty.
 *
 * A stringsdict variable with no NSStringFormatValueTypeKey, or an empty one,
 * shows "(null)" for every count, whatever its branches say; so does a
 * catalog substitution whose formatSpecifier is "". One with no
 * formatSpecifier at all is given the source's type, but xcstringstool leaves
 * its `%arg` as typed, which reads as `%a`: "0x1p-1074rg Datei". With the
 * count written out as `%lld` it renders, so only `%arg` is reported there --
 * and never in the source language, whose catalog xcstringstool refuses
 * ("Plural variation requires referencing the number").
 *
 * Shown means reached from a format string: named there, or in the branches
 * of a substitution that is -- `%1$d Dateien in %2$#@folders@` shows
 * `folders`. One nothing reaches is never shown.
 */
function untypedSubstitutions(
  format: CatalogFormat,
  leaves: Leaf[],
  substitutions: Substitutions,
  isSource: boolean,
): Array<{ name: string; substitution: Substitution; blank: boolean }> {
  const table = substitutions ?? {}
  const found: Array<{ name: string; substitution: Substitution; blank: boolean }> = []
  const reached = new Set<string>()
  // Each string to read, with the device or width branch it is under: a
  // stringsdict device branch files its plurals under its own label, and a
  // plural it folds into its own variations keeps only its type there.
  const queue = leaves
    .filter((leaf) => leaf.substitution === undefined)
    .map((leaf) => ({ value: leaf.unit.value, scope: leafPathLabel(leaf.path) }))
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { value, scope } = next
    for (const { kind, substitutionName } of parseFormatSpecifiers(value)) {
      if (kind !== 'substitution' || substitutionName === undefined) continue
      const scoped = `${substitutionName} (${scope})`
      const name = scope !== '' && Object.hasOwn(table, scoped) ? scoped : substitutionName
      const substitution = Object.hasOwn(table, name) ? table[name] : undefined
      if (substitution === undefined || reached.has(name)) continue
      reached.add(name)
      const branches = leaves.filter((leaf) => leaf.substitution === name)
      queue.push(...branches.map((leaf) => ({ value: leaf.unit.value, scope })))

      const declared = substitution.formatSpecifier
      if (declared !== undefined && declared.trim() !== '') continue
      const blank = declared !== undefined
      if (format === 'xcstrings' && !blank) {
        if (isSource) continue
        const readsArg = branches.some((branch) =>
          parseFormatSpecifiers(branch.unit.value).some((s) => s.kind === 'argument'),
        )
        if (!readsArg) continue
      }
      found.push({ name, substitution, blank })
    }
  }
  return found
}

/** The arguments each `%#@name@` in these strings reads, as the format check reads them. */
function substitutionPositions(
  leaves: Leaf[],
  substitutions: Substitutions,
): Map<string, number[]> {
  const reads = new Map<string, number[]>()
  for (const leaf of leaves) {
    for (const specifier of parseFormatSpecifiers(leaf.unit.value, { substitutions })) {
      const { kind, substitutionName: name, position } = specifier
      if (kind !== 'substitution' || name === undefined) continue
      reads.set(name, [...(reads.get(name) ?? []), position])
    }
  }
  return reads
}

interface WrittenArgNum {
  name: string
  /** As written: `%1$#@files@`. */
  raw: string
  position: number
  argNum: number
  substitution: Substitution
}

/**
 * Each `%n$#@name@` in these format strings whose substitution's argNum names
 * another argument than n, where a branch shows it. xcstringstool keeps the
 * written `%1$#@files@`, so argument 1 picks the plural form, and compiles
 * the branches' `%arg` to the argument argNum names: with argNum 2, "5 Datei
 * in 5 Ordnern" for 1 file in 5 folders. Branches that say the count in
 * words show no argument, so argNum changes nothing there. One per
 * substitution and position, however many device branches write it.
 */
function writtenAgainstArgNum(leaves: Leaf[], substitutions: Substitutions): WrittenArgNum[] {
  const table = substitutions ?? {}
  const found = new Map<string, WrittenArgNum>()
  for (const leaf of leaves) {
    if (leaf.substitution !== undefined) continue
    // Without the table, a position is explicit only where it is written.
    for (const specifier of parseFormatSpecifiers(leaf.unit.value)) {
      const { kind, substitutionName: name, position, explicitPosition, raw } = specifier
      if (kind !== 'substitution' || name === undefined || !explicitPosition) continue
      const substitution = Object.hasOwn(table, name) ? table[name] : undefined
      const argNum = substitution?.argNum
      if (substitution === undefined || argNum === undefined || argNum === position) continue
      if (!Number.isInteger(argNum) || argNum < 1) continue
      const shows = leaves.some(
        (branch) =>
          branch.substitution === name &&
          parseFormatSpecifiers(branch.unit.value).some((other) => other.kind === 'argument'),
      )
      const id = `${name}\u0000${position}`
      if (shows && !found.has(id)) found.set(id, { name, raw, position, argNum, substitution })
    }
  }
  return [...found.values()]
}

/**
 * The type xcstringstool gives a catalog substitution declared without one:
 * the key's conversion at the argument the substitution reads -- `lld` for
 * the key `%lld files`, even under an English `%d files`. With no number
 * there it refuses the catalog ("Plural variation requires referencing the
 * number"), so there is nothing to hold the branches to.
 */
function keyArgument(
  key: string,
  name: string,
  leaves: Leaf[],
  substitutions: Substitutions,
): string | undefined {
  if (!isFormatString(key)) return undefined
  const reference = leaves
    .filter((leaf) => leaf.substitution === undefined)
    .flatMap((leaf) => parseFormatSpecifiers(leaf.unit.value, { substitutions }))
    .find((specifier) => specifier.kind === 'substitution' && specifier.substitutionName === name)
  if (reference === undefined) return undefined
  const read = parseFormatSpecifiers(key).find(
    (specifier) => specifier.kind === 'conversion' && specifier.position === reference.position,
  )
  return read?.conversion === undefined ? undefined : `${read.length ?? ''}${read.conversion}`
}

/**
 * What a source string reads twice, when that is why it leaves out an argument
 * of the key: xcstringstool writes an unpositioned `%#@photos@` with argNum 1
 * as `%1$#@photos@` and does not renumber the `%lld` after it, so `%#@photos@
 * and %lld videos` shows "5 photos and 5 videos" for (5, 3), and never reads
 * the 3. Only a re-read of the left-out argument's type counts: `%1$@ invited
 * some people. Thanks, %1$@!` repeats a name on purpose and leaves out the
 * count, which a source may do.
 */
function rereadIn(
  value: string,
  substitutions: SubstitutionTable | undefined,
  expected: TypeClass | undefined,
): string | undefined {
  if (expected === undefined || expected === 'unknown') return undefined
  const specifiers = parseFormatSpecifiers(value, { substitutions })
  const read = new Set<number>()
  for (const specifier of specifiers) {
    const { position } = specifier
    if (!read.has(position)) {
      read.add(position)
      continue
    }
    const colliding = specifiers.filter((other) => other.position === position)
    if (!colliding.some((other) => typeOf(other, substitutions) === expected)) continue
    const placed = colliding.find(
      (other) => other.kind === 'substitution' && !/^%\d+\$/.test(other.raw),
    )
    const why =
      placed === undefined
        ? ''
        : `, as xcstringstool writes ${placed.raw} as %${position}$${placed.raw.slice(1)}`
    return `${specifier.raw} reads argument ${position} again${why}`
  }
  return undefined
}

/** The type a specifier reads; a substitution's is its formatSpecifier's. */
function typeOf(
  specifier: FormatSpecifier,
  substitutions: SubstitutionTable | undefined,
): TypeClass | undefined {
  if (specifier.kind !== 'substitution') return specifier.typeClass
  const name = specifier.substitutionName
  const written = name === undefined ? undefined : substitutions?.[name]?.formatSpecifier
  if (written === undefined) return undefined
  return parseFormatSpecifiers(`%${written}`)[0]?.typeClass
}

/**
 * Whether the key is the list of arguments the code passes: a format string
 * Xcode extracted from code, `Text("\(count) messages")` -> `%lld messages`.
 * A key someone wrote (`manual`), one Xcode took a default value for
 * (`extracted_with_value`), one migrated from a `.strings` table, one no
 * longer in code, and every legacy key are names that say nothing about the
 * arguments.
 */
function keyIsTheContract(format: CatalogFormat, entry: CatalogEntry, explicit: boolean): boolean {
  return (
    explicit &&
    format === 'xcstrings' &&
    entry.extractionState === undefined &&
    isFormatString(entry.key)
  )
}
