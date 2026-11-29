import { specifierReferenceFor, undefinedSubstitutions } from '../assess.js'
import { integersShownWith } from '../cldr-plurals.js'
import {
  compareFormatSpecifiers,
  isFormatString,
  parseFormatSpecifiers,
  type FormatMismatch,
  type SubstitutionTable,
} from '../parse/format-specifiers.js'
import { leafLabel, leafPathLabel } from '../parse/value-node.js'
import type { CatalogEntry, CatalogFormat, LanguageCode, Leaf } from '../types.js'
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
    for (const { entry, source, pairs } of assessment.entries) {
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
        for (const leaf of references) {
          if (leaf.substitution !== undefined) continue
          // A plural branch may say the count in words, and an unused last
          // argument reads nothing wrong; everything else is a break.
          const mismatches = compareFormatSpecifiers(entry.key, leaf.unit.value, {
            targetSubstitutions: source.substitutions,
            formatted: true,
          }).filter((mismatch) => mismatch.kind !== 'missing')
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

          // No source branches to go by -- the key is the source string --
          // but the substitution says what its argument is, and the format
          // string is held to the source through it. A branch may leave the
          // argument out, but must not read it as something else.
          if (declared === undefined) return undefined
          const mismatches = compareFormatSpecifiers('%arg', leaf.unit.value, {
            formatted: true,
            sourceArgument: declared,
            targetArgument: declared,
          }).filter((m) => m.kind !== 'missing' && m.kind !== 'extra')
          return {
            reference: '%arg',
            argument: declared,
            mismatches,
            detail: `${leaf.substitution} reads %${declared}`,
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
