import { referenceLeafFor } from '../assess.js'
import {
  compareFormatSpecifiers,
  isFormatString,
  type FormatMismatch,
} from '../parse/format-specifiers.js'
import { leafLabel } from '../parse/value-node.js'
import type { Leaf } from '../types.js'
import type { Rule } from './rule.js'

/**
 * The highest-value check in the tool.
 *
 * A missing translation shows the wrong language. A specifier mismatch between
 * `"You have %lld items"` and `"Sie haben %@ Artikel"` reads a 64-bit integer
 * as an object pointer and crashes at runtime.
 */
interface Compared {
  mismatches: FormatMismatch[]
  /** What the leaf was held to, for the summary. */
  detail: string
}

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

      for (const pair of pairs) {
        const substitutions = entry.localizations[pair.language]?.substitutions

        const compare = (leaf: Leaf): Compared | undefined => {
          if (leaf.substitution === undefined) {
            const reference = referenceLeafFor(references, leaf)
            if (!reference) return undefined
            const mismatches = compareFormatSpecifiers(reference.unit.value, leaf.unit.value, {
              sourceSubstitutions: source.substitutions,
              targetSubstitutions: substitutions,
              formatted,
            })
            return { mismatches, detail: `source: ${reference.unit.value}` }
          }

          // A branch reads its substitution's own argument as `%arg` (or, in
          // a stringsdict, as a bare `%d`), so it is held to the same branch
          // of the source substitution it translates -- branch against
          // branch, each `%arg` read as its own substitution declares.
          const declared = substitutions?.[leaf.substitution]?.formatSpecifier
          const counterpart = pair.substitutionSources.get(leaf.substitution)
          const reference =
            counterpart === undefined ? undefined : referenceLeafFor(references, leaf, counterpart)
          if (reference && counterpart !== undefined) {
            const mismatches = compareFormatSpecifiers(reference.unit.value, leaf.unit.value, {
              sourceSubstitutions: source.substitutions,
              targetSubstitutions: substitutions,
              formatted: true,
              sourceArgument: source.substitutions?.[counterpart]?.formatSpecifier,
              targetArgument: declared,
            })
            return { mismatches, detail: `source: ${reference.unit.value}` }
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
          return { mismatches, detail: `${leaf.substitution} reads %${declared}` }
        }

        for (const leaf of pair.leaves) {
          if (leaf.unit.value === '') continue
          const label = leafLabel(leaf)
          const where = label === '' ? '' : ` [${label}]`

          const compared = compare(leaf)
          if (!compared) continue
          const { mismatches, detail } = compared
          for (const mismatch of mismatches) {
            report({
              class: 'formatSpecifier',
              key: entry.key,
              language: pair.language,
              loc: leaf.loc,
              message: `${pair.language}${where}: ${mismatch.message}`,
              detail,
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
