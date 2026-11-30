import { leafLabel } from '../parse/value-node.js'
import { STATE_ISSUE_CLASSES, type LanguageCode, type StateIssueClass } from '../types.js'
import type { Rule } from './rule.js'

/**
 * The five mutually exclusive translation states, plus Xcode's own verdict that
 * a key is no longer referenced in source.
 *
 * All the work happened in the assessment; this rule only turns it into
 * messages. That is deliberate -- the coverage percentage is derived from the
 * same assessment, so the number and the list can never disagree.
 */
export const stateRule: Rule = {
  name: 'state',
  classes: STATE_ISSUE_CLASSES,

  run({ assessment, config, report }) {
    for (const { entry, pairs, sourceEmpty } of assessment.entries) {
      // Xcode telling us the key is gone from source is a fact about the key,
      // not about any one language. Fanning it out across 30 locales would bury
      // everything else in the report.
      if (entry.extractionState === 'stale') {
        report({
          class: 'stale',
          key: entry.key,
          loc: entry.loc,
          message: `"${entry.key}" is no longer referenced in source (extractionState: stale)`,
        })
      }

      // An empty source string ships as "" too -- to the people using the
      // app in the source language -- and with a semantic key nothing else
      // stands in for it. Only emptiness: a source unit marked `new` is how
      // Xcode writes every extracted_with_value key, and its value ships fine.
      if (sourceEmpty && entry.extractionState !== 'stale') {
        const where = leafLabel(sourceEmpty) || undefined
        report({
          class: 'empty',
          key: entry.key,
          language: assessment.sourceLanguage,
          loc: sourceEmpty.loc,
          message: `${assessment.sourceLanguage} source string is empty${where ? ` (${where})` : ''}`,
          ...(where === undefined ? {} : { detail: where }),
        })
      }

      for (const pair of pairs) {
        // Still one issue per pair, but the most severe class the config has
        // switched on, and the most important of those: with `empty` off, a
        // {new, ""} string is `new`. Severity before precedence, because with
        // `empty` only a warning that same string is still the `new` the user
        // fails on -- taking the first class switched on let it pass where
        // {new, "x"} failed.
        const shown =
          pair.stateCandidates.find((candidate) => config.severity[candidate.class] === 'error') ??
          pair.stateCandidates.find((candidate) => config.severity[candidate.class] === 'warn')
        if (!shown) continue
        report({
          class: shown.class,
          key: entry.key,
          language: pair.language,
          loc: shown.loc,
          message: stateMessage(shown.class, pair.language, shown.detail),
          ...(shown.detail === undefined ? {} : { detail: shown.detail }),
        })
      }
    }
  },
}

function stateMessage(
  stateClass: StateIssueClass,
  language: LanguageCode,
  detail?: string,
): string {
  const where = detail ? ` (${detail})` : ''
  switch (stateClass) {
    case 'missing':
      return `no ${language} translation${where}`
    case 'empty':
      return `${language} translation is empty${where}`
    case 'new':
      return `${language} is marked new -- extracted but not translated${where}`
    case 'needsReview':
      return `${language} is marked needs_review${where}`
    case 'stale':
      return `${language} is marked stale${where}`
  }
}
