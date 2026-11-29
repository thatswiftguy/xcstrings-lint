import { referenceLeafFor } from '../assess.js'
import { compareFormatSpecifiers, isFormatString } from '../parse/format-specifiers.js'
import { leafPathLabel } from '../parse/value-node.js'
import type { Rule } from './rule.js'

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

      for (const pair of pairs) {
        const substitutions = entry.localizations[pair.language]?.substitutions

        for (const leaf of pair.leaves) {
          if (leaf.unit.value === '') continue
          const reference = referenceLeafFor(references, leaf.path)
          if (!reference) continue

          const mismatches = compareFormatSpecifiers(reference.unit.value, leaf.unit.value, {
            sourceSubstitutions: source.substitutions,
            targetSubstitutions: substitutions,
            formatted,
          })

          const label = leafPathLabel(leaf.path)
          for (const mismatch of mismatches) {
            const where = leaf.path.length > 0 ? ` [${label}]` : ''
            report({
              class: 'formatSpecifier',
              key: entry.key,
              language: pair.language,
              loc: leaf.loc,
              message: `${pair.language}${where}: ${mismatch.message}`,
              detail: `source: ${reference.unit.value}`,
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
