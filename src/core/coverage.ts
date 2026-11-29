import type { CatalogAssessment } from './assess.js'
import { BASE } from './language.js'
import type { LanguageCode, LanguageCoverage } from './types.js'

/**
 * Translated share per language, and the gate that compares it to a threshold.
 *
 * Two rules run this file, and both exist because of the same failure: a
 * percentage that says 100 when the catalog is not complete.
 *
 * 1. The percentage rounds *down*. 2999 of 3000 strings is 99.9666...%, and
 *    rounding that to the nearest tenth gives 100.0 -- a number no reader can
 *    distinguish from a finished translation.
 * 2. The gate never looks at the percentage at all. It compares the counts, so
 *    `threshold: 100` means "every string", not "a figure that rounds to 100".
 */

export function computeCoverage(
  assessments: CatalogAssessment[],
): Record<LanguageCode, LanguageCoverage> {
  const tally = new Map<LanguageCode, { translatable: number; translated: number }>()

  for (const assessment of assessments) {
    for (const language of assessment.targets) {
      if (!tally.has(language)) tally.set(language, { translatable: 0, translated: 0 })
    }
    for (const { pairs } of assessment.entries) {
      for (const pair of pairs) {
        const counts = tally.get(pair.language)
        if (!counts) continue
        counts.translatable++
        if (pair.complete) counts.translated++
      }
    }
  }

  const coverage: Record<LanguageCode, LanguageCoverage> = {}
  for (const [language, counts] of tally) {
    coverage[language] = {
      language,
      translatable: counts.translatable,
      translated: counts.translated,
      percent: percentOf(counts.translated, counts.translatable),
    }
  }
  return coverage
}

/** 0-100 to one decimal, rounded down. 100 only when nothing is outstanding. */
export function percentOf(translated: number, translatable: number): number {
  if (translatable === 0) return 100
  if (translated >= translatable) return 100
  return Math.floor((translated / translatable) * 1000) / 10
}

export interface ThresholdShortfall {
  language: string
  percent: number
  threshold: number
  translatable: number
  translated: number
}

export interface ThresholdOptions {
  /**
   * Languages held to the threshold. Undefined means "every language we
   * assessed"; the others are still assessed, just not gated.
   */
  required?: string[] | undefined
  /**
   * Every language that is a source language somewhere. A required language
   * that is only ever a source language has nothing to translate into, so
   * gating it would fail the run at 0% forever.
   */
  sourceLanguages?: Iterable<string>
}

/**
 * Whether `translated` of `translatable` strings reaches `threshold` percent.
 *
 * Multiplied out rather than divided: `29 / 100 * 100` is 28.999999999999996,
 * so a language exactly at the threshold failed it, and the report said "`de`
 * at 29%, below the 29% threshold". The threshold may be fractional ("57.5"),
 * which leaves float error in `threshold * translatable` too, so the
 * comparison allows a tolerance far below one string's worth (100 units here)
 * and far above that error. `threshold: 100` still means every string: 2999 of
 * 3000 is short by 100 units.
 */
export function meetsThreshold(translated: number, translatable: number, threshold: number): boolean {
  if (translatable === 0) return true
  return translated * 100 + 1e-9 * translatable >= threshold * translatable
}

/** Languages that do not reach the threshold. */
export function belowThreshold(
  coverage: Record<string, LanguageCoverage>,
  threshold: number,
  options: ThresholdOptions = {},
): ThresholdShortfall[] {
  const sourceLanguages = new Set(options.sourceLanguages ?? [])
  const languages = options.required ?? Object.keys(coverage)
  const shortfalls: ThresholdShortfall[] = []

  for (const language of languages) {
    const entry = coverage[language]

    if (!entry) {
      // Never assessed. Either it is the source language -- in which case there
      // is nothing to translate and nothing to report; Base.lproj, which only
      // ever holds the source, included -- or the user named a language no
      // catalog has, which is worth saying out loud.
      if (sourceLanguages.has(language) || language === BASE) continue
      shortfalls.push({ language, percent: 0, threshold, translatable: 0, translated: 0 })
      continue
    }

    // Counts, not the rounded percentage. See the note at the top of the file.
    if (meetsThreshold(entry.translated, entry.translatable, threshold)) continue

    shortfalls.push({
      language,
      percent: entry.percent,
      threshold,
      translatable: entry.translatable,
      translated: entry.translated,
    })
  }

  return shortfalls.sort((a, b) => a.percent - b.percent || a.language.localeCompare(b.language))
}
