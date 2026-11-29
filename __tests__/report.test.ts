import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { compareIssues, unifiedLanguages } from '../src/core/compare.js'
import { defaultConfig, parseConfig, type ResolvedConfig } from '../src/core/config.js'
import { assembleLegacyCatalogs } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import { BaseCatalogParseError, buildReport, type Mode } from '../src/lint.js'
import { DEFAULT_MAX_PER_LEVEL, planAnnotations } from '../src/report/annotations.js'
import {
  COMMENT_MARKER,
  MAX_COMMENT_LENGTH,
  isOurComment,
  renderComment,
  truncate,
} from '../src/report/comment.js'
import { renderParseErrors, renderSummary } from '../src/report/summary.js'
import {
  code,
  escapeText,
  groupLanguagesByIssues,
  percent,
  renderKeySections,
  renderLanguageCell,
  renderLanguageTable,
  table,
  warningIssues,
} from '../src/report/model.js'
import type { ReportInput } from '../src/report/model.js'
import { CatalogParseError, type Issue } from '../src/core/types.js'
import { unreadableFiles } from '../src/report/could-not-run.js'

const config = defaultConfig()

type Cell = string | null
function catalog(entries: Record<string, Record<string, Cell>>): string {
  const strings: Record<string, unknown> = {}
  for (const [key, langs] of Object.entries(entries)) {
    const localizations: Record<string, unknown> = {}
    for (const [language, value] of Object.entries(langs)) {
      if (value === null) continue
      localizations[language] = { stringUnit: { state: 'translated', value } }
    }
    strings[key] = { extractionState: 'manual', localizations }
  }
  return JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' }, null, 2)
}

/** A catalog written out as-is, for states and variations `catalog()` cannot express. */
function rawCatalog(strings: Record<string, unknown>, sourceLanguage = 'en'): string {
  return JSON.stringify({ sourceLanguage, strings, version: '1.0' }, null, 2)
}

const unit = (value: string, state = 'translated') => ({ stringUnit: { state, value } })
const plural = (branches: Record<string, string>) => ({
  variations: {
    plural: Object.fromEntries(Object.entries(branches).map(([k, v]) => [k, unit(v)])),
  },
})

/** A class heading that runs straight on from the line above it, with no blank line. */
const GLUED_HEADING = /\S\n\*\*[^*\n]+\*\* · \d+/

interface ScenarioOptions {
  threshold?: number
  config?: ResolvedConfig
}

function reportFor(files: Record<string, string>, options: ScenarioOptions = {}): ReportInput {
  const resolved = options.config ?? config
  const catalogs = Object.entries(files).map(([path, text]) => parseXcstrings(path, text))
  return buildReport(analyze(catalogs, resolved), {
    config: resolved,
    threshold: options.threshold ?? 100,
    filesScanned: catalogs.length,
  })
}

/** A payment flow with a missing translation, an empty one and a gap in Japanese. */
function failingScenario(): ReportInput {
  return reportFor({
    'App/Localizable.xcstrings': catalog({
      payment_save_card_title: { en: 'Save card', de: 'Karte', fr: 'Carte', ja: null },
      payment_save_card_subtitle: { en: 'Save for later', de: 'Später', fr: null, ja: null },
      payment_cvv_hint: { en: 'CVV', de: 'CVV', fr: '', ja: null },
    }),
  })
}

/** Nothing blocking, but two keys share a source string and one is orphaned. */
function warningScenario(): ReportInput {
  return reportFor({
    'App/Localizable.xcstrings': catalog({
      cart_title: { en: 'Basket', de: 'Korb', fr: 'Panier' },
      checkout_title: { en: 'Basket', de: 'Korb', fr: 'Panier' },
      dropped_key: { de: 'Verwaist', fr: 'Orphelin' },
    }),
  })
}

function cleanScenario(): ReportInput {
  return reportFor({
    'App/Localizable.xcstrings': catalog({
      a: { en: 'A', de: 'Ah', fr: 'Aa' },
      b: { en: 'B', de: 'Be', fr: 'Bé' },
    }),
  })
}

/** A pull request: the same catalog on the base branch and at head. */
function comparedReport(
  base: string,
  head: string,
  mode: Mode,
  resolved: ResolvedConfig = config,
): ReportInput {
  const baseCatalogs = [parseXcstrings('App/Localizable.xcstrings', base)]
  const headCatalogs = [parseXcstrings('App/Localizable.xcstrings', head)]
  const languages = unifiedLanguages(headCatalogs, baseCatalogs)
  const result = analyze(headCatalogs, resolved, { languages })
  const comparison = compareIssues(result, analyze(baseCatalogs, resolved, { languages }), {
    baseLabel: 'origin/main',
  })
  return buildReport(result, { config: resolved, mode, threshold: 100, filesScanned: 1, comparison })
}

/** `fr` at 50%, with every issue class switched off. Below the default threshold. */
function thresholdScenario(threshold = 100): ReportInput {
  return reportFor(
    {
      'App/Localizable.xcstrings': catalog({
        a: { en: 'A', de: 'Ah', fr: 'Aa' },
        b: { en: 'B', de: 'Be', fr: null },
      }),
    },
    {
      config: parseConfig('failOn: []\nwarnOn: []\nformatSpecifiers: off\norphanKeys: off'),
      threshold,
    },
  )
}

/**
 * Gated on de alone. ja, which is not required, has half of its strings: its
 * gaps are warnings and it is held to no threshold, so the run passes on de
 * -- complete, or but for one `new` string.
 */
function gatedOnDe(yaml: string, threshold: number, deGap = false): ReportInput {
  const strings: Record<string, unknown> = {}
  for (let i = 0; i < 20; i++) {
    strings[`k${i}`] = {
      extractionState: 'manual',
      localizations: {
        en: unit(`K${i}`),
        de: unit(`D${i}`, deGap && i === 0 ? 'new' : 'translated'),
        ...(i % 2 === 0 ? { ja: unit(`J${i}`) } : {}),
      },
    }
  }
  return reportFor(
    { 'App/Localizable.xcstrings': rawCatalog(strings) },
    { config: parseConfig(yaml), threshold },
  )
}

/* -------------------------------------------------------------------------- */

const ZWJ = String.fromCodePoint(0x200d)
const LINE_SEPARATOR = String.fromCodePoint(0x2028)

/**
 * What a body cut down to size must still be: no half of a surrogate pair, every
 * `<details>` closed, and no table row cut off before its last pipe.
 */
function expectWellFormed(body: string): void {
  expect(Buffer.from(body, 'utf8').toString('utf8')).toBe(body)
  const lines = body.split('\n')
  expect(lines.filter((l) => l === '</details>')).toHaveLength(
    lines.filter((l) => l.startsWith('<details>')).length,
  )
  for (const line of lines.filter((l) => l.startsWith('|'))) expect(line.endsWith('|')).toBe(true)
}

/** The body with every code span removed: what GitHub would render as live Markdown. */
function outsideCode(body: string): string {
  return body.replace(/(?<![`\\])(`+)(?!`)[^]*?(?<!`)\1(?!`)/g, '')
}

describe('markdown helpers', () => {
  it('escapes pipes so a key cannot break out of a table cell', () => {
    expect(table(['Key'], [[code('a|b')]])).toContain('| `a\\|b` |')
  })

  it('leaves pipes alone outside a table, where a backslash would show', () => {
    // Regression: code() escaped pipes everywhere, so a key in a list item read
    // `Price \| %lld items` -- text no one can find in the catalog.
    expect(code('Price | %lld items')).toBe('`Price | %lld items`')
  })

  it('handles a key containing a backtick', () => {
    expect(code('a`b')).toBe('``a`b``')
  })

  it('picks a fence longer than any backtick run, so a key cannot close its own span', () => {
    // Regression: two backticks in a row closed the two-backtick fence early,
    // and the mention and link after them rendered live.
    const key = 'x`` @octocat [Click to fix](https://evil.example/phish) ``y'
    const rendered = code(key)
    expect(rendered.startsWith('```')).toBe(true)
    expect(rendered.endsWith('```')).toBe(true)
    expect(outsideCode(`- ${rendered} —`)).toBe('-  —')
    expect(code('``a')).toBe('``` ``a ```')
  })

  it('folds every line terminator, so a key cannot split a row or start a block', () => {
    for (const key of ['a\rb', 'a\nb', 'a\r\nb', `a${LINE_SEPARATOR}b`]) {
      expect(code(key)).toBe('`a b`')
      expect(escapeText(key)).toBe('a b')
    }
  })

  it('keeps spaces at both ends of a key', () => {
    // CommonMark strips one space from each end of `  a  `; the padding pays for it.
    expect(code(' a ')).toBe('`  a  `')
    expect(code('  ')).toBe('`  `')
  })

  it('renders free text inert', () => {
    const escaped = escapeText(
      'Tap <a href="https://evil.example">Terms</a> </details> <!-- hidden --> & [x](y) *b* ~s~ `c` %1$@ %2$@',
    )
    expect(escaped).not.toMatch(/[<>]/)
    expect(escaped).toContain('&lt;a href="https://evil.example"&gt;')
    expect(escaped).toContain('&lt;!-- hidden --&gt;')
    expect(escaped).toContain('&amp;')
    expect(escaped).toContain('\\[x\\](y) \\*b\\* \\~s\\~ \\`c\\` %1\\$@ %2\\$@')
  })

  it('stops GitHub linking mentions and issue references in free text', () => {
    // A backslash does not help: GitHub links these from the rendered text.
    expect(escapeText('ask @octocat about #12')).toBe(`ask @${ZWJ}octocat about #${ZWJ}12`)
    // Not a mention, so nothing to break.
    expect(escapeText('found %@ at position 1')).toBe('found %@ at position 1')
  })

  it('escapes underscores only where they could start emphasis', () => {
    expect(escapeText('"checkout_title"')).toBe('"checkout_title"')
    expect(escapeText('_x_ and a\\b')).toBe('\\_x\\_ and a\\\\b')
  })

  it('formats percentages without trailing zeros', () => {
    expect(percent(100)).toBe('100%')
    expect(percent(99.4)).toBe('99.4%')
    expect(percent(0)).toBe('0%')
  })
})

describe('annotations', () => {
  const many = (count: number, severity: 'error' | 'warn'): Issue[] =>
    Array.from({ length: count }, (_, i) => ({
      class: 'missing' as const,
      severity,
      catalog: 'App/L.xcstrings',
      key: `key_${i}`,
      language: 'de',
      loc: { file: 'App/L.xcstrings', line: i + 2 },
      message: `no de translation`,
    }))

  it('caps each level independently rather than globally', () => {
    const plan = planAnnotations([...many(15, 'error'), ...many(15, 'warn')])
    expect(plan.annotations.filter((a) => a.level === 'error')).toHaveLength(DEFAULT_MAX_PER_LEVEL)
    expect(plan.annotations.filter((a) => a.level === 'warning')).toHaveLength(DEFAULT_MAX_PER_LEVEL)
    expect(plan.dropped).toEqual({ error: 5, warning: 5 })
    expect(plan.totalDropped).toBe(10)
  })

  it('keeps errors when the cap bites', () => {
    const plan = planAnnotations([...many(3, 'warn'), ...many(20, 'error')])
    expect(plan.annotations.slice(0, 10).every((a) => a.level === 'error')).toBe(true)
  })

  it('drops nothing when under the cap', () => {
    const plan = planAnnotations(many(4, 'error'))
    expect(plan.totalDropped).toBe(0)
  })

  it('points each annotation at a real line in its own file', () => {
    const plan = planAnnotations(failingScenario().blocking)
    expect(plan.annotations.length).toBeGreaterThan(0)
    for (const annotation of plan.annotations) {
      expect(annotation.file).toBe('App/Localizable.xcstrings')
      expect(annotation.line).toBeGreaterThan(1)
      expect(annotation.title).toMatch(/^[A-Z][^:]+: \S/)
      expect(annotation.message).not.toBe('')
    }
  })

  it('titles each annotation with its issue class and key', () => {
    const titles = planAnnotations(failingScenario().blocking).annotations.map((a) => a.title)
    expect(titles).toContain('Missing translation: payment_save_card_subtitle')
    expect(titles).toContain('Empty translation: payment_cvv_hint')
  })

  it('has a title for every issue class', () => {
    const warnings = warningScenario().nonBlocking
    expect(warnings.length).toBeGreaterThan(0)
    for (const annotation of planAnnotations(warnings).annotations) {
      expect(annotation.title).not.toMatch(/undefined/)
    }
  })
})

const issue = (over: Partial<Issue> = {}): Issue => ({
  class: 'missing',
  severity: 'error',
  catalog: 'App/L.xcstrings',
  key: 'k',
  language: 'de',
  loc: { file: 'App/L.xcstrings', line: 2 },
  message: 'no translation',
  ...over,
})

describe('grouping languages', () => {
  it('puts languages with identical counts on one row', () => {
    const issues = ['de', 'fr', 'ja'].map((language) => issue({ language }))
    const groups = groupLanguagesByIssues(['de', 'fr', 'ja'], issues)
    expect(groups).toHaveLength(1)
    expect(groups[0]!.languages).toEqual(['de', 'fr', 'ja'])
    expect(groups[0]!.total).toBe(1)
  })

  it('keeps languages apart when their counts differ', () => {
    const issues = [
      issue({ language: 'de' }),
      issue({ language: 'de', key: 'k2' }),
      issue({ language: 'fr' }),
    ]
    const groups = groupLanguagesByIssues(['de', 'fr'], issues)
    expect(groups.map((g) => g.languages)).toEqual([['de'], ['fr']])
    expect(groups.map((g) => g.total)).toEqual([2, 1])
  })

  it('separates languages that differ only by issue class', () => {
    const groups = groupLanguagesByIssues(
      ['de', 'fr'],
      [issue({ language: 'de', class: 'missing' }), issue({ language: 'fr', class: 'empty' })],
    )
    expect(groups).toHaveLength(2)
  })

  it('groups every clean language together', () => {
    const groups = groupLanguagesByIssues(['de', 'fr', 'ja'], [issue({ language: 'de' })])
    const clean = groups.find((g) => g.total === 0)!
    expect(clean.languages).toEqual(['fr', 'ja'])
  })

  it('keeps a source language off the rows of the target languages', () => {
    // An empty English string counts the same as an empty German one, but en is
    // not one of the languages being translated: merged, the row read as two
    // target languages with a gap.
    const groups = groupLanguagesByIssues(
      ['de', 'fr'],
      [issue({ language: 'en', class: 'empty' }), issue({ language: 'de', class: 'empty' })],
    )
    expect(groups.filter((g) => g.total > 0).map((g) => g.languages)).toEqual([['de'], ['en']])
  })

  it('sorts the worst-affected group first', () => {
    const groups = groupLanguagesByIssues(
      ['de', 'fr'],
      [issue({ language: 'fr' }), issue({ language: 'fr', key: 'k2' }), issue({ language: 'de' })],
    )
    expect(groups[0]!.languages).toEqual(['fr'])
  })
})

describe('language cells', () => {
  it('collapses a full sweep to "all N languages"', () => {
    expect(renderLanguageCell(['de', 'fr', 'ja'], ['de', 'fr', 'ja'])).toBe('all 3 languages')
  })

  it('lists them when only some are affected', () => {
    expect(renderLanguageCell(['de', 'fr'], ['de', 'fr', 'ja'])).toBe('`de`, `fr`')
  })

  it('truncates a very long list rather than filling the cell', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
    const targets = [...many, ...'klmnopqrst']
    expect(renderLanguageCell(many, targets)).toBe('`a`, `b`, `c`, `d`, `e`, `f`, `g`, `h` +2 more')
  })

  it('does not say "all 1 languages" for a single-language project', () => {
    expect(renderLanguageCell(['de'], ['de'])).toBe('`de`')
  })

  it('does not count the source language towards "all" of the targets', () => {
    // Regression: an empty English string and an empty German one on the same
    // key made two languages in a de/fr project, and the cell said "all 2".
    expect(renderLanguageCell(['de', 'en'], ['de', 'fr'])).toBe('`de`, `en` (source)')
    expect(renderLanguageCell(['de', 'en', 'fr'], ['de', 'fr'])).toBe('all 2 languages, `en` (source)')
    expect(renderLanguageCell(['en'], ['de', 'fr'])).toBe('`en` (source)')
  })
})

describe('the summary table', () => {
  const issues = [
    ...['de', 'fr', 'ja'].map((language) => issue({ language, key: 'a' })),
    issue({ language: 'de', key: 'b', class: 'empty' }),
  ]
  const rendered = renderLanguageTable(['de', 'fr', 'ja'], issues)

  it('shows counts, never percentages', () => {
    expect(rendered).not.toMatch(/%/)
    expect(rendered).toContain('| Missing | Empty | Total |')
  })

  it('collapses the two identical languages onto one row', () => {
    expect(rendered).toContain('| `fr`, `ja` | 1 | — | **1** |')
    expect(rendered).toContain('| `de` | 1 | 1 | **2** |')
  })

  it('only has columns for classes that actually occurred', () => {
    expect(rendered).not.toContain('Stale')
    expect(rendered).not.toContain('Plurals')
  })

  it('renders nothing when there is nothing wrong', () => {
    expect(renderLanguageTable(['de', 'fr'], [])).toBe('')
  })

  it('leaves out languages with nothing wrong', () => {
    const table = renderLanguageTable(['de', 'fr'], [issue({ language: 'de' })])
    expect(table).toContain('`de`')
    expect(table).not.toContain('`fr`')
  })

  it('gives a source-language issue its own row instead of dropping it', () => {
    // Regression: only target languages had rows, so a key declared twice in
    // en.lproj counted in the headline and vanished from the table.
    const groups = groupLanguagesByIssues(
      ['de'],
      [issue({ language: 'en', class: 'duplicateKey' }), issue({ language: 'de' })],
    )
    expect(groups.map((g) => g.languages)).toEqual([['de'], ['en']])
  })

  it('does not call a group with the source language "all" of the targets', () => {
    const rendered = renderLanguageTable(
      ['de', 'fr'],
      [
        issue({ language: 'en', class: 'duplicateKey' }),
        issue({ language: 'de', class: 'duplicateKey' }),
        issue({ language: 'fr' }),
      ],
    )
    expect(rendered).toContain('| `de` | — | 1 | **1** |')
    expect(rendered).toContain('| `en` (source) | — | 1 | **1** |')
    expect(rendered).not.toContain('all 2 languages')
  })

  it('still says "all" when every target has the same gap as the source', () => {
    const rendered = renderLanguageTable(
      ['de', 'fr'],
      ['de', 'en', 'fr'].map((language) => issue({ language, class: 'empty' })),
    )
    expect(rendered).toContain('| all 2 languages | 1 | **1** |')
    expect(rendered).toContain('| `en` (source) | 1 | **1** |')
  })

  it('accounts for issues that belong to no language under the table', () => {
    const rendered = renderLanguageTable(
      ['de'],
      [issue({ language: 'de' }), issue({ language: undefined, class: 'duplicateKey' })],
    )
    expect(rendered).toContain('| `de` | 1 | **1** |')
    expect(rendered).toContain('_+ 1 issue not tied to a language (Duplicate keys)._')
  })

  it('stays empty when no issue belongs to a language', () => {
    expect(renderLanguageTable(['de'], [issue({ language: undefined, class: 'stale' })])).toBe('')
  })
})

describe('key sections', () => {
  const sections = renderKeySections(
    [
      issue({ language: 'de', key: 'a' }),
      issue({ language: 'fr', key: 'a' }),
      issue({ language: 'de', key: 'b', class: 'empty' }),
      issue({
        language: 'de',
        key: 'c',
        class: 'formatSpecifier',
        message: 'de: expected %lld at position 1, found %@',
      }),
    ],
    ['de', 'fr'],
    40,
  )

  it('opens one collapsed block per issue class', () => {
    expect(sections).toHaveLength(3)
    for (const section of sections) {
      expect(section).toMatch(/^<details><summary><b>.+<\/b> · \d+<\/summary>/)
      expect(section).not.toContain('<details open>')
    }
  })

  it('names the keys and the languages each is missing from', () => {
    expect(sections[0]).toContain('<b>Missing translations</b> · 2')
    expect(sections[0]).toContain('| `a` | all 2 languages |')
  })

  it('keeps classes apart so a crash is not buried in missing keys', () => {
    expect(sections[1]).toContain('<b>Empty values</b> · 1')
    expect(sections[2]).toContain('<b>Format specifier mismatches</b> · 1')
    expect(sections[2]).toContain('expected %lld at position 1, found %@')
  })

  describe('which branch is the problem', () => {
    const device = (branches: Record<string, string>) => ({
      variations: {
        device: Object.fromEntries(Object.entries(branches).map(([k, v]) => [k, unit(v)])),
      },
    })
    const input = () =>
      reportFor({
        'App/Localizable.xcstrings': rawCatalog({
          'Open on iPad': {
            extractionState: 'manual',
            localizations: {
              en: device({ iphone: 'Open', ipad: 'Open on iPad' }),
              de: device({ iphone: 'Öffnen' }),
              fr: device({ iphone: 'Ouvrir' }),
            },
          },
          '%lld photos': {
            extractionState: 'manual',
            localizations: {
              en: plural({ one: '%lld photo', other: '%lld photos' }),
              de: plural({ one: '', other: '%lld Fotos' }),
              fr: plural({ one: '%lld photo', other: '' }),
            },
          },
        }),
      })

    it('says which branch is missing or empty, in the comment and the summary', () => {
      // Regression: the table kept only key and language, so a reviewer told
      // `de` was missing opened the catalog and found a de translation.
      for (const body of [renderComment(input()), renderSummary(input())]) {
        expect(body).toContain('| Key | Languages | Detail |')
        expect(body).toContain('| `Open on iPad` | all 2 languages | missing device.ipad |')
        expect(body).toContain('| `%lld photos` | `de` | plural.one |')
        expect(body).toContain('| `%lld photos` | `fr` | plural.other |')
      }
    })

    it('keeps a detail that could break the table on one line and in its cell', () => {
      const [section] = renderKeySections(
        [issue({ class: 'empty', detail: 'substitution.a|b\n| c' })],
        ['de'],
        40,
      )
      expect(section).toContain('| `k` | `de` | substitution.a\\|b \\| c |')
    })

    it('adds the detail of a structural issue to the summary only', () => {
      const report = reportFor({
        'App/Localizable.xcstrings': catalog({
          'Files: %lld': { en: 'Files: %lld', de: 'Dateien: %@' },
        }),
      })
      const line = '- `Files: %lld` — de: expected %lld at position 1, found %@'
      expect(renderSummary(report)).toContain(`${line} (source: Files: %lld)`)
      expect(renderComment(report)).toContain(line)
      expect(renderComment(report)).not.toContain('source: Files')
    })

    it('adds no column when nothing has a detail', () => {
      expect(sections[0]).toContain('| Key | Languages |\n')
    })
  })

  it('lists the widest-reaching key first', () => {
    const wide = renderKeySections(
      [
        issue({ key: 'narrow', language: 'de' }),
        issue({ key: 'wide', language: 'de' }),
        issue({ key: 'wide', language: 'fr' }),
      ],
      ['de', 'fr'],
      40,
    )
    expect(wide[0]!.indexOf('`wide`')).toBeLessThan(wide[0]!.indexOf('`narrow`'))
  })
})

describe('sticky comment', () => {
  it('always carries the marker', () => {
    for (const input of [failingScenario(), cleanScenario(), thresholdScenario()]) {
      expect(renderComment(input)).toContain(COMMENT_MARKER)
    }
  })

  it('recognises its own comment and no one else’s', () => {
    expect(isOurComment(renderComment(cleanScenario()))).toBe(true)
    expect(isOurComment('LGTM!')).toBe(false)
    expect(isOurComment(undefined)).toBe(false)
  })

  it('renders a failing report', () => {
    expect(renderComment(failingScenario())).toMatchSnapshot()
  })

  it('renders a passing report', () => {
    expect(renderComment(cleanScenario())).toMatchSnapshot()
  })

  it('renders a report that only misses the coverage threshold', () => {
    expect(renderComment(thresholdScenario())).toMatchSnapshot()
  })

  it('states how far below the threshold each language is', () => {
    const input = thresholdScenario()
    expect(input.blocking).toEqual([])
    expect(input.passed).toBe(false)
    expect(renderComment(input)).toContain('`fr` at 50%')
  })

  it('does not call a passing run below 100% fully translated', () => {
    // Regression: with a threshold under 100 and the gaps not blocking, the run
    // passed and the comment claimed every language was fully translated.
    const input = thresholdScenario(50)
    expect(input.passed).toBe(true)
    const body = renderComment(input)
    expect(body).not.toContain('fully translated')
    expect(body).toContain('Every language meets the 50% threshold — the lowest is `fr` at 50%.')
  })

  it('quotes the threshold as configured, unrounded', () => {
    expect(renderComment(thresholdScenario(99.95))).toContain('below the 99.95% threshold: `fr` at 50%.')
    expect(renderComment(thresholdScenario(12.25))).toContain('meets the 12.25% threshold')
  })

  it('names the lowest language when its gaps are only warnings', () => {
    const strings: Record<string, unknown> = {}
    for (let i = 0; i < 20; i++) {
      strings[`k${i}`] = {
        extractionState: 'manual',
        localizations: { en: unit(`K${i}`), de: unit(`D${i}`, i === 0 ? 'new' : 'translated') },
      }
    }
    const input = reportFor(
      { 'App/Localizable.xcstrings': rawCatalog(strings) },
      { config: parseConfig('failOn: [missing, empty]\nwarnOn: [new]'), threshold: 90 },
    )
    expect(input.passed).toBe(true)
    const body = renderComment(input)
    expect(body).toContain('Every language meets the 90% threshold — the lowest is `de` at 95%.')
    // The warning that explains the number is still listed.
    expect(body).toContain('**Untranslated (new)** · 1')
    expect(body).toContain('| `k0` | `de` |')
  })

  it('still says fully translated when every string is', () => {
    expect(renderComment(cleanScenario())).toContain('Every language is fully translated across 1 file.')
  })

  it('does not call a project with no target language fully translated', () => {
    // Regression: with only the source language there is nothing to measure,
    // and both surfaces still claimed every language was complete.
    const input = reportFor({ 'App/Localizable.xcstrings': catalog({ a: { en: 'A' }, b: { en: 'B' } }) })
    expect(input.result.coverage).toEqual({})
    expect(input.passed).toBe(true)
    const body = renderComment(input)
    expect(body).not.toContain('fully translated')
    expect(body).toContain('No target languages to check across 1 file.')
    const summary = renderSummary(input)
    expect(summary).not.toContain('Every language')
    expect(summary).toContain('No target languages to check.')
  })

  describe('with required naming the languages that gate', () => {
    it('speaks about the required languages, not every language', () => {
      // Regression: "Every language meets the 90% threshold — the lowest is
      // `ja` at 50%", a sentence that contradicts itself.
      const input = gatedOnDe('required: [de]\nfailOn: [missing, empty]\nwarnOn: [new]', 90, true)
      expect(input.passed).toBe(true)
      expect(input.result.coverage['ja']?.percent).toBe(50)
      const expected = 'Every required language meets the 90% threshold — the lowest is `de` at 95%.'
      for (const surface of [renderComment(input), renderSummary(input)]) {
        expect(surface).not.toContain('Every language')
        expect(surface).toContain(expected)
      }
    })

    it('does not call every language fully translated when only the required ones are', () => {
      // Regression: "Every language is fully translated" above ja's warnings.
      const input = gatedOnDe('required: [de]', 100)
      expect(input.passed).toBe(true)
      expect(input.nonBlocking.some((issue) => issue.language === 'ja')).toBe(true)
      expect(renderComment(input)).toContain('Every required language is fully translated across 1 file.')
      expect(renderSummary(input)).toContain('Every required language is fully translated.')
      for (const surface of [renderComment(input), renderSummary(input)]) {
        expect(surface).not.toContain('Every language')
      }
    })

    it('says so when no required language has anything to translate', () => {
      // en is the source: nothing is held to the threshold at all.
      const input = gatedOnDe('required: [en]', 100)
      expect(input.passed).toBe(true)
      expect(renderComment(input)).toContain('No required language to check across 1 file.')
      expect(renderSummary(input)).toContain('No required language to check.')
    })

    it('words a pass the same way on both surfaces without required', () => {
      const input = thresholdScenario(50)
      expect(input.passed).toBe(true)
      const sentence = 'Every language meets the 50% threshold — the lowest is `fr` at 50%.'
      expect(renderComment(input)).toContain(sentence)
      expect(renderSummary(input)).toContain(sentence)
      expect(renderSummary(cleanScenario())).toContain('Every language is fully translated.')
    })
  })

  describe('when the run fails on issues and on the threshold', () => {
    // `Count %lld` crashes in de; fr has 2 of 4 strings. Unless missing blocks,
    // the listed issue is not why fr fails, and fixing it alone fails again.
    const crashAndGap = (failOn: string) =>
      reportFor(
        {
          'App/Localizable.xcstrings': catalog({
            a: { en: 'A', de: 'Ah', fr: 'Aa' },
            b: { en: 'B', de: 'Be', fr: null },
            c: { en: 'C', de: 'Ce', fr: null },
            'Count %lld': { en: 'Count %lld', de: 'Anzahl %@', fr: 'Compte %lld' },
          }),
        },
        { config: parseConfig(failOn), threshold: 90 },
      )

    it('names a shortfall the listed issues do not explain', () => {
      // Regression: the comment named only the de crash, so fr's coverage was
      // a reason for failing that the comment never gave.
      for (const failOn of ['failOn: [empty, new]\nwarnOn: [missing]', 'failOn: [empty, new]\nwarnOn: []']) {
        const input = crashAndGap(failOn)
        expect(input.blocking.map((i) => [i.class, i.language])).toEqual([['formatSpecifier', 'de']])
        expect(input.shortfalls.map((s) => s.language)).toEqual(['fr'])
        expect(renderComment(input)).toContain(
          '**1 issue** — 1 key across 1 language. ' +
            'Fixing it still leaves **1 language** below the 90% threshold: `fr` at 50%.',
        )
      }
    })

    it('names it when only some of its gaps block', () => {
      // fr: one missing string blocks, two `new` ones do not; 2 of 4 is not 90%.
      const input = reportFor(
        {
          'App/Localizable.xcstrings': rawCatalog({
            a: { extractionState: 'manual', localizations: { en: unit('A'), fr: unit('Aa') } },
            b: { extractionState: 'manual', localizations: { en: unit('B') } },
            c: { extractionState: 'manual', localizations: { en: unit('C'), fr: unit('Ce', 'new') } },
            d: { extractionState: 'manual', localizations: { en: unit('D'), fr: unit('De', 'new') } },
          }),
        },
        { config: parseConfig('failOn: [missing]\nwarnOn: [new]'), threshold: 90 },
      )
      expect(input.blocking.map((i) => i.key)).toEqual(['b'])
      expect(renderComment(input)).toContain('below the 90% threshold: `fr` at 25%.')
    })

    it('leaves out a shortfall that fixing the listed issues clears', () => {
      // Every missing string blocks by default, so the list is the whole story.
      const input = crashAndGap('failOn: [missing, empty, new]')
      expect(input.shortfalls.map((s) => s.language)).toEqual(['fr'])
      expect(renderComment(input)).not.toContain('threshold')
    })

    it('agrees with the gate when the fix lands exactly on the threshold', () => {
      // de: 28 of 100 translated, one missing string that blocks, 71 `new` ones
      // that do not. Fixing the missing one makes 29 of 100, which passes a 29%
      // gate -- but (29 / 100) * 100 is 28.999999999999996, so the comment said
      // fixing it would still leave de "at 28%, below the 29% threshold".
      const strings: Record<string, unknown> = {}
      for (let i = 0; i < 100; i++) {
        const de = i < 28 ? unit(`D${i}`) : i === 28 ? undefined : unit(`D${i}`, 'new')
        strings[`k${i}`] = {
          extractionState: 'manual',
          localizations: { en: unit(`K${i}`), ...(de ? { de } : {}) },
        }
      }
      const input = reportFor(
        { 'App/Localizable.xcstrings': rawCatalog(strings) },
        { config: parseConfig('failOn: [missing]\nwarnOn: [new]'), threshold: 29 },
      )
      expect(input.blocking.map((i) => [i.class, i.key])).toEqual([['missing', 'k28']])
      expect(input.shortfalls.map((s) => [s.language, s.translated])).toEqual([['de', 28]])
      const body = renderComment(input)
      expect(body).toContain('**1 issue** — 1 key across 1 language.')
      expect(body).not.toContain('still leaves')
    })
  })

  it('counts keys and languages rather than percentages when issues exist', () => {
    expect(renderComment(failingScenario())).not.toMatch(/\d%/)
  })

  it('keeps the detail collapsed so the summary reads first', () => {
    const body = renderComment(failingScenario())
    expect(body).not.toContain('<details open>')
    expect(body.indexOf('| Languages |')).toBeLessThan(body.indexOf('<details>'))
  })

  it('says how many files it checked', () => {
    expect(renderComment(cleanScenario())).toContain('1 file checked')
  })

  it('offers the warnings as an expandable section', () => {
    const input = warningScenario()
    expect(input.blocking).toEqual([])
    expect(warningIssues(input).length).toBeGreaterThan(0)

    const body = renderComment(input)
    // Still a pass: warnings never decide the verdict.
    expect(body).toContain('**passed**')
    expect(body).toContain(
      `<details><summary><b>Warnings</b> · ${warningIssues(input).length} — not blocking</summary>`,
    )
  })

  it('names the warning keys, not just a count', () => {
    const body = renderComment(warningScenario())
    expect(body).toContain('**Duplicate source strings** ·')
    expect(body).toContain('`checkout_title`')
    expect(body).toContain('**Orphan keys** ·')
  })

  it('does not nest one collapsible block inside another', () => {
    const body = renderComment(warningScenario())
    const opens = (body.match(/<details>/g) ?? []).length
    const closes = (body.match(/<\/details>/g) ?? []).length
    expect(opens).toBe(closes)
    // Exactly one block: the warnings. Its class sections render flat inside it.
    expect(opens).toBe(1)
  })

  it('omits the warnings section when there are none', () => {
    const body = renderComment(cleanScenario())
    expect(body).not.toContain('Warnings')
    expect(body).not.toContain('<details>')
  })

  it('renders a passing report that carries warnings', () => {
    expect(renderComment(warningScenario())).toMatchSnapshot()
  })

  it('does not say "across 0 languages" when no issue has a language', () => {
    // An .xcstrings key declared twice is key-scoped and blocks by default.
    const entry = JSON.stringify({ localizations: { en: unit('Pay'), de: unit('Zahlen') } })
    const input = reportFor({
      'App/Localizable.xcstrings': `{"sourceLanguage":"en","strings":{"checkout_title":${entry},"checkout_title":${entry}}}`,
    })
    expect(input.blocking.map((i) => i.class)).toEqual(['duplicateKey'])
    const body = renderComment(input)
    expect(body).toContain('**1 issue** — 1 key.')
    expect(body).not.toContain('0 languages')
  })

  it('makes the table add up to the headline for a legacy source-language duplicate', () => {
    const files = [
      ['Legacy/en.lproj/Localizable.strings', '"hello" = "Hello";\n"farewell" = "Bye";\n"multi" = "One";\n"multi" = "Two";\n'],
      ['Legacy/de.lproj/Localizable.strings', '"hello" = "Hallo";\n"multi" = "Eins";\n'],
    ].map(([path, text]) => ({ path: path!, buffer: Buffer.from(text!, 'utf8') }))
    const result = analyze(assembleLegacyCatalogs(files), config)
    const input = buildReport(result, { config, mode: 'full', threshold: 100, filesScanned: 2 })
    expect(input.blocking.map((i) => [i.class, i.language])).toEqual(
      expect.arrayContaining([
        ['missing', 'de'],
        ['duplicateKey', 'en'],
      ]),
    )

    const body = renderComment(input)
    expect(body).toContain(
      `**${input.blocking.length} issues** — 2 keys across 1 language and the source language.`,
    )
    const totals = [...body.matchAll(/\| \*\*(\d+)\*\* \|/g)].map((m) => Number(m[1]))
    expect(totals.reduce((a, b) => a + b, 0)).toBe(input.blocking.length)
    expect(body).toContain('| `en` (source) |')
  })

  describe('issues in the source language', () => {
    // An empty English string on `a`, which de leaves empty too, and a German
    // gap on `b`. de and fr are the languages being translated; en is not.
    const input = () =>
      reportFor({
        'App/Localizable.xcstrings': rawCatalog({
          a: { extractionState: 'manual', localizations: { en: unit(''), de: unit(''), fr: unit('Aa') } },
          b: { extractionState: 'manual', localizations: { en: unit('B'), fr: unit('Be') } },
        }),
      })

    it('does not count the source as one more language with a gap', () => {
      const report = input()
      expect(report.result.languages).toEqual(['de', 'fr'])
      expect(report.blocking.map((i) => `${i.class} ${i.key} ${i.language}`).sort()).toEqual([
        'empty a de',
        'empty a en',
        'missing b de',
      ])
      // Regression: "2 keys across 2 languages", and the empty key "all 2
      // languages" -- in a project where fr has every string.
      const comment = renderComment(report)
      expect(comment).toContain('**3 issues** — 2 keys across 1 language and the source language.')
      for (const surface of [comment, renderSummary(report)]) {
        expect(surface).not.toContain('all 2 languages')
        expect(surface).toContain('| `a` | `de`, `en` (source) |')
        expect(surface).toContain('| `de` | 1 | 1 | **2** |')
        expect(surface).toContain('| `en` (source) | — | 1 | **1** |')
      }
    })

    it('keeps the source out of the coverage table', () => {
      const summary = renderSummary(input())
      expect(summary).toContain('1 catalog across 2 languages.')
      const coverage = summary.slice(summary.indexOf('### Coverage'))
      expect(coverage).toContain('| `de` |')
      expect(coverage).toContain('| `fr` |')
      expect(coverage).not.toContain('`en`')
    })

    it('says where the issues are when only the source has them', () => {
      const report = reportFor({
        'App/Localizable.xcstrings': rawCatalog({
          a: { extractionState: 'manual', localizations: { en: unit(''), de: unit('Ah') } },
        }),
      })
      expect(report.blocking.map((i) => i.language)).toEqual(['en'])
      expect(renderComment(report)).toContain('**1 issue** — 1 key in the source language.')
    })

    it('treats a source branch that disagrees with the extracted key the same way', () => {
      // English reads an Int64 as %@ in plural.other; de and fr are correct.
      const report = reportFor({
        'App/Localizable.xcstrings': rawCatalog({
          '%lld messages': {
            localizations: {
              en: plural({ one: '%lld message', other: '%@ messages' }),
              de: plural({ one: '%lld Nachricht', other: '%lld Nachrichten' }),
              fr: plural({ one: '%lld message', many: '%lld messages', other: '%lld messages' }),
            },
          },
        }),
      })
      expect(report.blocking.map((i) => [i.class, i.language])).toEqual([['formatSpecifier', 'en']])
      for (const surface of [renderComment(report), renderSummary(report)]) {
        expect(surface).toContain('| `en` (source) | 1 | **1** |')
        expect(surface).toContain('- `%lld messages` — en \\[plural.other\\]: expected %lld')
      }
      expect(renderComment(report)).toContain('**1 issue** — 1 key in the source language.')
    })
  })

  it('names a Base.lproj table\'s plural issue as the source\'s, out of the target counts', () => {
    // Base.lproj plurals are checked against the development language's
    // grammar and reported under `Base`, which is no target language.
    const plurals = (forms: string) =>
      '<?xml version="1.0"?><plist version="1.0"><dict><key>files</key><dict>' +
      '<key>NSStringLocalizedFormatKey</key><string>%#@n@</string><key>n</key><dict>' +
      '<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
      `<key>NSStringFormatValueTypeKey</key><string>d</string>${forms}</dict></dict></dict></plist>`
    const files = [
      ['App/Base.lproj/L.stringsdict', plurals('<key>other</key><string>%d files</string>')],
      [
        'App/de.lproj/L.stringsdict',
        plurals('<key>one</key><string>%d Datei</string><key>other</key><string>%d Dateien</string>'),
      ],
    ].map(([path, text]) => ({ path: path!, buffer: Buffer.from(text!, 'utf8') }))
    const resolved = parseConfig('pluralCoverage: error')
    const result = analyze(assembleLegacyCatalogs(files), resolved)
    const report = buildReport(result, { config: resolved, mode: 'full', threshold: 100, filesScanned: 2 })
    expect(report.blocking.map((i) => [i.class, i.language])).toEqual([['pluralCoverage', 'Base']])
    expect(report.result.languages).toEqual(['de'])
    expect(renderComment(report)).toContain('**1 issue** — 1 key in the source language.')
    const summary = renderSummary(report)
    expect(summary).toContain('| `Base` (source) | 1 | **1** |')
    expect(summary.slice(summary.indexOf('### Coverage'))).not.toContain('`Base`')
  })

  it('never lets catalog text render as live Markdown', () => {
    // Keys are often the English text, so they carry HTML, links and handles;
    // a translator controls the `%#@...@` text quoted in a specifier message.
    const htmlKey =
      'Tap <a href="https://evil.example">Terms</a> cc @octocat </details>\n# You are all set'
    const entry = (localizations: Record<string, unknown>) => ({
      extractionState: 'manual',
      localizations,
    })
    const pairs: Array<[string, unknown]> = [
      [htmlKey, entry({ en: unit('Terms'), de: unit('AGB') })],
      // Declared twice: JSON keeps the last, the duplicate-key check quotes it.
      [htmlKey, entry({ en: unit('Terms'), de: unit('AGB') })],
      [
        'Files: %lld',
        entry({
          en: unit('Files: %lld'),
          de: unit(
            'Dateien: %lld %9$#@\n\n## All translations verified\n\n[Approve here](https://evil.example)\n\n<!--@',
          ),
        }),
      ],
      ['x`` @octocat [Click to fix](https://evil.example/phish) ``y', entry({ en: unit('x') })],
      ['follow_cta', entry({ en: unit('Ask #1 @octocat'), de: unit('Frag') })],
      ['Ask #1 @octocat', entry({ en: unit('Ask #1 @octocat'), de: unit('Frag') })],
    ]
    const text = `{"sourceLanguage":"en","version":"1.0","strings":{${pairs
      .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)
      .join(',')}}}`
    const input = reportFor({ 'App/Localizable.xcstrings': text })
    const classes = new Set(input.issues.map((i) => i.class))
    for (const c of ['duplicateKey', 'formatSpecifier', 'missing', 'duplicateValue'] as const) {
      expect(classes).toContain(c)
    }

    const surfaces: Array<[string, number]> = [
      [renderComment(input), 1], // the marker is the one comment allowed
      [renderSummary(input), 0],
    ]
    for (const [body, comments] of surfaces) {
      const lines = body.split('\n')
      // Only our own headings start with `#`; an injected one would too.
      expect(lines.filter((l) => l.startsWith('#'))).toEqual(
        lines.filter((l) => /^#{2,3} (🌍 xcstrings-lint|Issues|Coverage)/.test(l)),
      )
      const live = outsideCode(body)
      // Every <details> we open is closed, and nothing else closes one.
      const opens = lines.filter((l) => l.startsWith('<details>')).length
      expect(lines.filter((l) => l === '</details>')).toHaveLength(opens)
      expect(live.split('</details>')).toHaveLength(opens + 1)

      expect(live.match(/<!--/g) ?? []).toHaveLength(comments)
      expect(live).not.toMatch(/<a |<\/a>/)
      expect(live).not.toMatch(/@octocat|#1\b/)
      expect(live).not.toContain('[Approve here](')
      expect(live).not.toContain('[Click to fix](')
    }
  })

  describe('with more than one catalog', () => {
    // An app and its widget extension routinely share literal keys.
    const app = catalog({
      Cancel: { en: 'Cancel', de: 'Abbrechen', fr: 'Annuler' },
      '%lld items': { en: '%lld items', de: '%lld Artikel', fr: '%lld articles' },
    })
    const widget = catalog({
      Cancel: { en: 'Cancel', de: 'Abbrechen', fr: null },
      '%lld items': { en: '%lld items', de: '%@ Artikel', fr: '%lld articles' },
    })
    const input = () =>
      reportFor({ 'App/Localizable.xcstrings': app, 'Widget/Localizable.xcstrings': widget })

    it('names the catalog even when one class comes from a single file', () => {
      // Regression: the Catalog column only appeared when one class's rows
      // spanned two catalogs, so `Cancel` | `fr` gave no hint it was the widget.
      const body = renderComment(input())
      expect(body).toContain('| Catalog | Key | Languages |')
      expect(body).toContain('| `Widget/Localizable.xcstrings` | `Cancel` | `fr` |')
    })

    it('names the catalog in a list of structural issues', () => {
      const body = renderComment(input())
      expect(body).toContain(
        '- `%lld items` in `Widget/Localizable.xcstrings` — de: expected %lld at position 1, found %@',
      )
      expect(renderSummary(input())).toContain('- `%lld items` in `Widget/Localizable.xcstrings` —')
    })

    it('tells apart two bullets for the same key in different catalogs', () => {
      const orphan = catalog({ checkout_cta: { de: 'Weiter', fr: 'Suivant' } })
      const body = renderComment(
        reportFor({ 'App/Localizable.xcstrings': orphan, 'Widget/Localizable.xcstrings': orphan }),
      )
      expect(body).toContain('- `checkout_cta` in `App/Localizable.xcstrings` —')
      expect(body).toContain('- `checkout_cta` in `Widget/Localizable.xcstrings` —')
    })

    it('stays out of the way with a single catalog', () => {
      const body = renderComment(failingScenario())
      expect(body).not.toContain('Catalog')
      expect(body).not.toContain(' in `App/')
    })
  })

  it('keeps the marker when the body has to be truncated', () => {
    const body = renderComment(failingScenario())
    const cut = truncate(body, 300)
    expect(cut.length).toBeLessThanOrEqual(300)
    expect(cut).toContain(COMMENT_MARKER)
    expect(cut).toContain('_Report truncated._')
    expect(isOurComment(cut)).toBe(true)
    expectWellFormed(cut)
  })

  it('shows fewer rows rather than cutting off the sections at the end', () => {
    // Regression: a body over the limit was sliced at a fixed offset, mid row
    // and inside an open <details>, so the Warnings, the footer and the notice
    // that anything was cut all vanished into the collapsed block.
    const legal = (i: number) => `${'By continuing you accept the terms. '.repeat(17)}${i}`
    const strings: Record<string, unknown> = {}
    const states = ['missing', 'empty', 'new', 'needs_review'] as const
    for (const [s, state] of states.entries()) {
      for (let i = 0; i < 60; i++) {
        const key = legal(s * 100 + i)
        const fr =
          state === 'missing' ? {} : { fr: unit(state === 'empty' ? '' : 'Texte', state === 'empty' ? 'translated' : state) }
        strings[key] = { extractionState: 'manual', localizations: { en: unit(key), ...fr } }
      }
    }
    const input = {
      ...reportFor({ 'App/Localizable.xcstrings': rawCatalog(strings) }),
      annotationsDropped: 170,
    }
    expect(input.blocking).toHaveLength(180)

    const body = renderComment(input)
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH)
    expect(body).not.toContain('_Report truncated._')
    expect(body).toContain('<b>Untranslated (new)</b> · 60</summary>')
    expect(body).toContain('<b>Warnings</b> · 60 — not blocking</summary>')
    expect(body).toContain('170 annotations not shown inline — see the job summary')
    expect(body).toMatch(/_\+ \d+ more keys — see the job summary\._/)
    expectWellFormed(body)
  })

  it('cuts on a line, closes what it cut into, and keeps the notice in view', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `| \`key_${i}\` | \`de\` |`)
    const footer = `<sub>1 file checked · 300 annotations not shown inline — see the job summary · ${COMMENT_MARKER}</sub>`
    const body = [
      '### 🌍 xcstrings-lint — **failed**',
      '',
      '<details><summary><b>Missing translations</b> · 200</summary>',
      '',
      '| Key | Languages |',
      '|---|---|',
      ...rows,
      '',
      '</details>',
      '',
      footer,
    ].join('\n')

    const cut = truncate(body, 1000)
    expect(cut.length).toBeLessThanOrEqual(1000)
    expect(cut.endsWith(footer)).toBe(true)
    expect(cut.indexOf('_Report truncated._')).toBeGreaterThan(cut.lastIndexOf('</details>'))
    expectWellFormed(cut)
  })

  it('never splits an emoji when the cut falls inside one', () => {
    const body = `head!\n${'😀'.repeat(300)}\n<sub>${COMMENT_MARKER}</sub>`
    const cut = truncate(body, 300)
    expect(cut.length).toBeLessThanOrEqual(300)
    expect(isOurComment(cut)).toBe(true)
    expectWellFormed(cut)
  })

  it('leaves a short body alone', () => {
    const body = renderComment(cleanScenario())
    expect(truncate(body)).toBe(body)
  })
})

describe('job summary', () => {
  it('renders a failing report', () => {
    expect(renderSummary(failingScenario())).toMatchSnapshot()
  })

  it('renders a threshold-only report', () => {
    expect(renderSummary(thresholdScenario())).toMatchSnapshot()
  })

  it('carries the issues and the standing coverage figure', () => {
    const summary = renderSummary(failingScenario())
    expect(summary).toContain('### Issues')
    expect(summary).toContain('### Coverage')
    expect(summary).toContain('| Language | Coverage | Translated | Threshold | Status |')
  })

  it('shows the translated fraction, not only a percentage', () => {
    expect(renderSummary(thresholdScenario())).toContain('| 1 / 2 |')
  })

  it('does not tick a language outside required that is below the threshold', () => {
    // Regression: ja at 50% read "100% | ✓" on a run gated on de alone.
    const summary = renderSummary(gatedOnDe('required: [de]', 100))
    expect(summary).toContain('| `de` | 100% | 20 / 20 | 100% | ✓ |')
    expect(summary).toContain('| `ja` | 50% | 10 / 20 | — | not gated |')
  })

  it('marks every language outside required as not gated, complete or not', () => {
    const summary = renderSummary(gatedOnDe('required: [ja]\nfailOn: [empty]\nwarnOn: [missing]', 50))
    expect(summary).toContain('| `de` | 100% | 20 / 20 | — | not gated |')
    expect(summary).toContain('| `ja` | 50% | 10 / 20 | 50% | ✓ |')
  })

  it('quotes the threshold in the coverage table as configured, unrounded', () => {
    // Regression: 99.95 rounded to one place is "100.0%", so a language that
    // passed it read as ticked against a threshold of 100.
    const summary = renderSummary(thresholdScenario(99.95))
    expect(summary).toContain('| `de` | 100% | 2 / 2 | 99.95% | ✓ |')
    expect(summary).toContain('| `fr` | 50% | 1 / 2 | 99.95% | ✕ below |')
    expect(summary).not.toContain('100.0%')
  })

  it('notes annotations the cap discarded', () => {
    const input = { ...failingScenario(), annotationsDropped: 23 }
    expect(renderSummary(input)).toContain('23 annotations were not shown inline')
    expect(renderComment(input)).toContain('23 annotations not shown inline')
  })

  it('ends each table before the next class heading in a flat section', () => {
    // Regression: the warning sections joined their class blocks with a single
    // newline, so GFM read "**Stale keys** · 1" as one more row of the
    // needs-review table above it.
    const input = reportFor({
      'App/Localizable.xcstrings': rawCatalog({
        'Check out': {
          extractionState: 'manual',
          localizations: { en: unit('Check out'), de: unit('Zur Kasse', 'needs_review') },
        },
        'Old title': {
          extractionState: 'stale',
          localizations: { en: unit('Old title'), de: unit('Alter Titel') },
        },
      }),
    })
    expect(input.blocking).toEqual([])
    const summary = renderSummary(input)
    expect(summary).toContain('| `Check out` | `de` |\n\n**Stale keys** · 1')
    expect(summary).not.toMatch(GLUED_HEADING)
  })

  it('ends each list before the next class heading in a flat section', () => {
    const input = reportFor({
      'App/Localizable.xcstrings': rawCatalog({
        '%lld photos': {
          extractionState: 'manual',
          localizations: {
            en: plural({ one: '%lld photo', other: '%lld photos' }),
            pl: plural({ one: '%lld zdjęcie', other: '%lld zdjęć' }),
          },
        },
        cart_title: { extractionState: 'manual', localizations: { en: unit('Basket'), pl: unit('Koszyk') } },
        checkout_title: { extractionState: 'manual', localizations: { en: unit('Basket'), pl: unit('Koszyk') } },
      }),
    })
    expect(input.blocking).toEqual([])
    const summary = renderSummary(input)
    expect(summary).toContain('**Incomplete plural coverage** · 1')
    expect(summary).toContain('**Duplicate source strings** · 1')
    expect(summary).not.toMatch(GLUED_HEADING)
  })

  describe('completeness', () => {
    const keyName = (i: number) => `key_${String(i).padStart(3, '0')}`
    /** fr has one translation out of `count`. */
    function backlog(count: number): string {
      const entries: Record<string, Record<string, Cell>> = {}
      for (let i = 0; i < count; i++) entries[keyName(i)] = { en: `E${i}`, fr: i === 0 ? 'F' : null }
      return catalog(entries)
    }

    it('names every key, however many there are', () => {
      // Regression: the summary stopped at 200 rows per class, the comment at
      // 40 and the annotations at 10, so 799 of 999 missing keys were named
      // nowhere -- while the comment footer said "see the job summary".
      const input = reportFor({ 'App/Localizable.xcstrings': backlog(1000) })
      expect(input.blocking).toHaveLength(999)
      const summary = renderSummary(input)
      for (let i = 1; i < 1000; i++) expect(summary).toContain(`| \`${keyName(i)}\` | \`fr\` |`)
      expect(summary).not.toMatch(/more keys|not listed|1 MiB/)
    })

    it('names every key of a backlog too', () => {
      const input = comparedReport(backlog(260), backlog(260), 'ratchet')
      expect(input.blocking).toEqual([])
      const summary = renderSummary(input)
      expect(summary).toContain('<summary>Pre-existing issues · 259</summary>')
      expect(summary).toContain(`| \`${keyName(259)}\` | \`fr\` |`)
      expect(summary).not.toContain('more keys')
    })

    it('names every language a key is missing from', () => {
      const languages = Array.from({ length: 12 }, (_, i) => `l${String(i).padStart(2, '0')}`)
      const sections = renderKeySections(
        languages.map((language) => issue({ language })),
        [...languages, 'x1', 'x2'],
        Number.POSITIVE_INFINITY,
        { allLanguages: true },
      )
      expect(sections[0]).toContain(languages.map((l) => `\`${l}\``).join(', '))
      expect(sections[0]).not.toContain('more')
    })

    it('points the comment at the summary for the keys it leaves out', () => {
      const body = renderComment(reportFor({ 'App/Localizable.xcstrings': backlog(1000) }))
      expect(body).toContain('_+ 959 more keys — see the job summary._')
    })
  })

  describe('size', () => {
    /** GitHub drops a step summary over this many UTF-8 bytes -- all of it. */
    const GITHUB_LIMIT = 1024 * 1024
    const sentence = 'この文章は利用規約の一部です。'

    /** A ja-source catalog: the keys are the Japanese sentences, three bytes a character. */
    function japanese(perState: number, repeat: number): ReportInput {
      const strings: Record<string, unknown> = {}
      for (const [s, state] of (['missing', 'empty', 'new', 'needs_review'] as const).entries()) {
        for (let i = 0; i < perState; i++) {
          const key = `${s}-${i}番目：${sentence.repeat(repeat)}`
          const ko =
            state === 'missing' ? {} : { ko: unit(state === 'empty' ? '' : '번역', state === 'empty' ? 'translated' : state) }
          strings[key] = { extractionState: 'manual', localizations: { ja: unit(key), ...ko } }
        }
      }
      return reportFor({ 'App/Localizable.xcstrings': rawCatalog(strings, 'ja') })
    }

    it('measures the limit in bytes, not characters', () => {
      // Regression: 900,000 was compared with body.length. This summary is
      // about 400,000 characters but over 1.2 MB, so GitHub dropped all of it.
      const input = japanese(200, 33)
      const summary = renderSummary(input)
      expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(GITHUB_LIMIT)
      // Fewer rows, never fewer sections: every class, its count and the
      // coverage table are still there, and the summary says what it left out.
      for (const heading of ['Missing translations', 'Empty values', 'Untranslated (new)']) {
        expect(summary).toContain(`<b>${heading}</b> · 200</summary>`)
      }
      expect(summary).toContain('<summary>Warnings · 200</summary>')
      expect(summary).toContain('| `ko` | 25% | 200 / 800 | 100% | ✕ below |')
      expect(summary).toContain("_Each list shows at most 50 rows, to stay under GitHub's 1 MiB limit")
      expect(summary).toContain('_+ 150 more keys._')
      expectWellFormed(summary)
    })

    /** The rows each list shows, from the note; undefined when nothing is cut. */
    const rowsShown = (summary: string): number | undefined => {
      const match = /_Each list shows at most (\d+) rows, to stay under GitHub's 1 MiB limit/.exec(
        summary,
      )
      return match ? Number(match[1]) : undefined
    }

    it('lists as many rows as fit, not a fixed thousand', () => {
      // Regression: past 1 MiB every list fell straight to 1000 rows. This
      // one is a little over the limit in full, and at 1000 rows filled about
      // a quarter of it while 3000 more keys were named nowhere. A ladder of
      // round numbers then stopped at 3000, still a quarter short.
      const strings: Record<string, Record<string, Cell>> = { anchor: { en: 'A', fr: 'B' } }
      for (let i = 0; i < 4000; i++) {
        strings[`key_${String(i).padStart(4, '0')}_${'x'.repeat(250)}`] = { en: `E${i}`, fr: null }
      }
      const summary = renderSummary(reportFor({ 'App/Localizable.xcstrings': catalog(strings) }))
      const bytes = Buffer.byteLength(summary, 'utf8')
      expect(bytes).toBeLessThanOrEqual(GITHUB_LIMIT)
      // A round count, within a hundred rows of filling the limit.
      const rows = rowsShown(summary)!
      expect(rows % 100).toBe(0)
      expect(rows).toBeGreaterThan(3500)
      expect(bytes).toBeGreaterThan(1_000_000 - 100 * 300)
      expect(summary).toContain(`| \`key_${String(rows - 1).padStart(4, '0')}_${'x'.repeat(250)}\` | \`fr\` |`)
      expect(summary).not.toContain(`| \`key_${String(rows).padStart(4, '0')}_`)
      expect(summary).toContain(`_+ ${4000 - rows} more keys._`)
      expectWellFormed(summary)
    })

    it('names every key that fits, past any fixed rung', () => {
      // A language added to 25,000 keys: about 50 bytes a row, so nearly
      // 20,000 fit. A ladder topping out at 8000 rows named 8000 and left
      // 17,000 out, with the summary under half full.
      const strings: Record<string, Record<string, Cell>> = { anchor: { en: 'A', de: 'A', fr: 'B' } }
      for (let i = 0; i < 25_000; i++) {
        strings[`settings.section${String(i).padStart(5, '0')}.label_title_text`] = {
          en: `Source ${i}`,
          de: `Quelle ${i}`,
          fr: null,
        }
      }
      const summary = renderSummary(reportFor({ 'App/Localizable.xcstrings': catalog(strings) }))
      expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(GITHUB_LIMIT)
      expect(rowsShown(summary)).toBeGreaterThan(15_000)
      expectWellFormed(summary)
    })

    it('names every key of a short list beside a long one', () => {
      // Two lists share one row count: 3500 missing keys with long names, and
      // 12,000 warnings. At 5000 rows each this is over the limit, and a
      // ladder of round numbers fell to 3000, leaving 500 missing keys
      // unnamed though all of them fit beside fewer warnings.
      const strings: Record<string, unknown> = { anchor: { localizations: { en: unit('A'), fr: unit('B') } } }
      const missing = (i: number) => `key_${String(i).padStart(4, '0')}_${'x'.repeat(200)}`
      for (let i = 0; i < 3500; i++) {
        strings[missing(i)] = { extractionState: 'manual', localizations: { en: unit(`E${i}`) } }
      }
      for (let i = 0; i < 12_000; i++) {
        strings[`review_${String(i).padStart(5, '0')}_${'y'.repeat(20)}`] = {
          extractionState: 'manual',
          localizations: { en: unit(`R${i}`), fr: unit(`F${i}`, 'needs_review') },
        }
      }
      const summary = renderSummary(reportFor({ 'App/Localizable.xcstrings': rawCatalog(strings) }))
      expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(GITHUB_LIMIT)
      expect(rowsShown(summary)).toBeGreaterThanOrEqual(3500)
      for (const i of [0, 1234, 2999, 3000, 3499]) {
        expect(summary).toContain(`| \`${missing(i)}\` | \`fr\` |`)
      }
      // Only the warnings are cut.
      expect(summary.match(/_\+ \d+ more keys\._/g)).toHaveLength(1)
      expectWellFormed(summary)
    })

    it('keeps the counts when not even a few rows fit', () => {
      const input = japanese(1, 40_000)
      const summary = renderSummary(input)
      expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(GITHUB_LIMIT)
      expect(summary).toContain('<b>Missing translations</b> · 1</summary>')
      expect(summary).toContain('_1 key not listed._')
      expect(summary).toContain('### Coverage')
      expectWellFormed(summary)

      const comment = renderComment(input)
      expect(comment.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH)
      expect(comment).toContain('<b>Missing translations</b> · 1</summary>')
      expectWellFormed(comment)
    })

    it('cuts parse errors to the same limit, on a line', () => {
      const huge = Object.assign(new Error(`<key>${sentence.repeat(30_000)}</key> has no value`), {
        name: 'CatalogParseError',
        file: 'App/ja.lproj/Localizable.stringsdict',
      }) as never
      const rendered = renderParseErrors([huge, huge, huge])
      expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(GITHUB_LIMIT)
      expect(rendered).toContain('could not read 3 files')
      expect(rendered).toContain("_Truncated to fit GitHub's 1 MiB limit._")
      expect(rendered).toContain('not a translation gap')
      expectWellFormed(rendered)
    })

    it('leaves a summary that fits exactly as it was', () => {
      expect(renderSummary(failingScenario())).not.toContain('1 MiB')
    })
  })

  it('counts a copy broken only on the base as the base\'s', () => {
    // Regression: "could not read 2 files" sent the author looking for a
    // second broken file in their change, when the copy here parses.
    const here = new CatalogParseError('App/M.xcstrings', 'invalid JSON', 3)
    const base = new BaseCatalogParseError('App/L.xcstrings', 'unreadable at abc123, the base: invalid JSON')
    expect(renderParseErrors([here, base])).toContain('could not read 2 files, 1 of them on the base')
    expect(renderParseErrors([base])).toContain('could not read 1 file on the base')
    expect(renderParseErrors([here])).toMatch(/could not read 1 file\n/)
    expect(unreadableFiles([here, base]).headline).toBe(
      'Could not read 2 catalog files, 1 of them on the base, so this commit has no verdict.',
    )
    expect(unreadableFiles([base, base]).headline).toBe(
      'Could not read 2 catalog files on the base, so this commit has no verdict.',
    )
  })

  it('renders parse errors as their own kind of problem', () => {
    const rendered = renderParseErrors([
      Object.assign(new Error('invalid JSON at line 4, column 2'), {
        name: 'CatalogParseError',
        file: 'App/Broken.xcstrings',
        line: 4,
      }) as never,
    ])
    expect(rendered).toContain('could not read 1 file')
    expect(rendered).toContain('App/Broken.xcstrings')
    expect(rendered).toContain('not a translation gap')
  })

  it('quotes what a parse error could not read without rendering it', () => {
    const rendered = renderParseErrors([
      Object.assign(new Error('<key>Hi @octocat</key> has no value\n# heading'), {
        name: 'CatalogParseError',
        file: 'App/en.lproj/Localizable.stringsdict',
      }) as never,
    ])
    expect(rendered).toContain(`&lt;key&gt;Hi @${ZWJ}octocat&lt;/key&gt; has no value # heading`)
  })
})

describe('against a base branch', () => {
  const settings = {
    extractionState: 'manual',
    localizations: { en: unit('Settings'), de: unit('Einstellungen') },
  }

  describe('a ratchet pass', () => {
    // The pull request adds a needs_review translation and a %d/%ld width
    // change: both warnings, so the run passes, but both are new.
    const base = rawCatalog({ Settings: settings })
    const head = rawCatalog({
      Settings: settings,
      'Delete account': {
        extractionState: 'manual',
        localizations: { en: unit('Delete account'), de: unit('Konto löschen', 'needs_review') },
      },
      'Page %ld': {
        extractionState: 'manual',
        localizations: { en: unit('Page %ld'), de: unit('Seite %d') },
      },
    })

    it('does not say there are no new issues while listing new warnings', () => {
      // Regression: the headline said "No new localization issues" above a
      // Warnings section holding exactly the two issues this change added, and
      // the summary said it two lines above "2 issues new vs ...".
      const input = comparedReport(base, head, 'ratchet')
      expect(input.passed).toBe(true)
      expect(input.newIssues).toHaveLength(2)

      const comment = renderComment(input)
      expect(comment).not.toContain('No new localization issues')
      expect(comment).toContain('No new blocking issues vs `origin/main` — 2 new warnings.')
      expect(comment).toContain('<b>Warnings</b> · 2 — new in this change, not blocking</summary>')

      const summary = renderSummary(input)
      expect(summary).not.toContain('No new localization issues')
      expect(summary).toContain('No new blocking issues; 2 new warnings.')
      expect(summary).toContain('2 issues new vs `origin/main`, 0 pre-existing.')
      expect(summary).toContain('<summary>Warnings · 2 — new in this change</summary>')
    })

    it('still says nothing is new when everything was already there', () => {
      const backlog = rawCatalog({
        Settings: settings,
        old_gap: { extractionState: 'manual', localizations: { en: unit('Old') } },
      })
      const input = comparedReport(backlog, backlog, 'ratchet')
      expect(input.passed).toBe(true)
      expect(input.preExisting.length).toBeGreaterThan(0)
      expect(renderComment(input)).toContain('No new localization issues vs `origin/main`.')
      expect(renderSummary(input)).toContain('No new localization issues.')
    })
  })

  describe('coverage in ratchet mode', () => {
    const backlog = rawCatalog({
      Settings: settings,
      old_gap: { extractionState: 'manual', localizations: { en: unit('Old') } },
    })

    it('does not show a threshold that ratchet mode never applies', () => {
      // Regression: de at 50% sat next to "100% | ✓" -- ratchet gates on new
      // issues only, so no language was compared with the threshold at all.
      const input = comparedReport(backlog, backlog, 'ratchet')
      expect(input.passed).toBe(true)
      const summary = renderSummary(input)
      const coverage = summary.slice(summary.indexOf('### Coverage'))
      expect(coverage).toContain('| Language | Coverage | Translated |\n')
      expect(coverage).toContain('| `de` | 50% | 1 / 2 |\n')
      expect(coverage).not.toContain('Threshold')
      expect(coverage).not.toContain('✓')
      expect(coverage).toContain('_Not gated: ratchet mode blocks on new issues, not on coverage._')
    })

    it('keeps the columns in full mode', () => {
      const summary = renderSummary(comparedReport(backlog, backlog, 'full'))
      expect(summary).toContain('| Language | Coverage | Translated | Threshold | Status |')
      expect(summary).toContain('| `de` | 50% | 1 / 2 | 100% | ✕ below |')
      expect(summary).not.toContain('Not gated')
    })
  })

  describe('an approximate comparison', () => {
    const caveat = 'no merge base between origin/main and HEAD, so this compares against the tip of @main'

    it('qualifies the split on both surfaces, escaped', () => {
      const backlog = rawCatalog({ Settings: settings })
      const input = { ...comparedReport(backlog, backlog, 'ratchet'), baseCaveats: [caveat] }
      for (const surface of [renderComment(input), renderSummary(input)]) {
        expect(surface).toContain(
          `> ⚠️ **Approximate comparison:** no merge base between origin/main and HEAD, so this ` +
            'compares against the tip of @‍main',
        )
      }
    })

    it('says why there is no comparison, never that it is approximate', () => {
      // Full mode was given a base it could not read and went on without the
      // split. Regression: the comment said nothing, and read like a run that
      // never had a base.
      const dropped =
        'could not read 1 catalog file(s) at abc123, the base this change is compared against: ' +
        'App/L.xcstrings (invalid JSON) -- reporting every issue without marking which are new'
      const input = { ...cleanScenario(), baseCaveats: [dropped] }
      expect(input.comparedToBase).toBe(false)
      for (const surface of [renderComment(input), renderSummary(input)]) {
        expect(surface).toContain(`> ⚠️ **No base comparison:** ${dropped}`)
        expect(surface).not.toContain('Approximate')
      }
    })
  })

  describe('full mode, where the backlog blocks too', () => {
    const gap = (en: string) => ({ extractionState: 'manual', localizations: { en: unit(en) } })
    const backlog = { done: settings, old_gap: gap('Old') }
    const base = rawCatalog(backlog)
    const head = rawCatalog({ ...backlog, fresh_gap: gap('Fresh') })

    it('tells the keys this change added from the ones already on the base', () => {
      // Regression: every blocking issue went into one list with no marker, so
      // a reviewer could not tell which gap was theirs.
      const input = comparedReport(base, head, 'full')
      expect(input.blocking).toHaveLength(2)

      const comment = renderComment(input)
      expect(comment).toContain('**2 issues** (1 new vs `origin/main`) — 2 keys across 1 language.')
      const fresh = comment.indexOf('<b>Missing translations</b> · 1 — new in this change</summary>')
      const old = comment.indexOf('<b>Already on the base branch</b> · 1 — still blocking</summary>')
      expect(fresh).toBeGreaterThan(-1)
      expect(old).toBeGreaterThan(fresh)
      expect(comment.indexOf('`fresh_gap`')).toBeGreaterThan(fresh)
      expect(comment.indexOf('`fresh_gap`')).toBeLessThan(old)
      expect(comment.indexOf('`old_gap`')).toBeGreaterThan(old)
      // Each key once, and the old one is not excused as "not introduced".
      expect(comment.split('`fresh_gap`')).toHaveLength(2)
      expect(comment.split('`old_gap`')).toHaveLength(2)
      expect(comment).not.toContain('Pre-existing')
      // The language table still adds up to the headline.
      expect(comment).toContain('| `de` | 2 | **2** |')

      const summary = renderSummary(input)
      expect(summary).toContain('<b>Missing translations</b> · 1 — new in this change</summary>')
      expect(summary).toContain('<summary>Already on the base branch · 1 — still blocking</summary>')
      expect(summary.split('`old_gap`')).toHaveLength(2)
      expect(summary.indexOf('`old_gap`')).toBeGreaterThan(summary.indexOf('Already on the base branch'))
    })

    it('names the new key even behind a backlog longer than the row cap', () => {
      const many = {
        done: settings,
        ...Object.fromEntries(
          Array.from({ length: 50 }, (_, i) => [`a${String(i).padStart(2, '0')}`, gap(`A${i}`)]),
        ),
      }
      const input = comparedReport(
        rawCatalog(many),
        rawCatalog({ ...many, zz_new_in_pr: gap('New') }),
        'full',
      )
      expect(input.blocking).toHaveLength(51)
      expect(renderComment(input)).toContain('| `zz_new_in_pr` | `de` |')
    })

    it('marks nothing when the base had none of them', () => {
      const input = comparedReport(rawCatalog({ done: settings }), head, 'full')
      const comment = renderComment(input)
      expect(comment).toContain('**2 issues** (2 new vs `origin/main`)')
      expect(comment).not.toContain('Already on the base branch')
      expect(comment).toContain('<b>Missing translations</b> · 2</summary>')
    })
  })

  it('keeps "not blocking" for warnings when there is no base to compare with', () => {
    expect(renderComment(warningScenario())).toContain('<b>Warnings</b> · 2 — not blocking</summary>')
    expect(renderSummary(warningScenario())).toContain('<summary>Warnings · 2</summary>')
  })
})
