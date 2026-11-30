import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { compareIssues, issueIdentity, unifiedLanguages } from '../src/core/compare.js'
import { defaultConfig, parseConfig, type ResolvedConfig } from '../src/core/config.js'
import { assembleLegacyCatalogs } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import { buildReport } from '../src/lint.js'
import { renderComment } from '../src/report/comment.js'
import { carriedIssues, warningIssues } from '../src/report/model.js'
import type { Issue } from '../src/core/types.js'

/**
 * The base-branch comparison. It never changes *what* is checked -- the whole
 * repository, always -- only which of the findings a reviewer is answerable for.
 */

const config = defaultConfig()

type Cell = string | null
const catalog = (entries: Record<string, Record<string, Cell>>): string => {
  const strings: Record<string, unknown> = {}
  for (const [key, langs] of Object.entries(entries)) {
    const localizations: Record<string, unknown> = {}
    for (const [language, value] of Object.entries(langs)) {
      if (value === null) continue
      localizations[language] = { stringUnit: { state: 'translated', value } }
    }
    strings[key] = { extractionState: 'manual', localizations }
  }
  return JSON.stringify({ sourceLanguage: 'en', strings }, null, 2)
}

interface Sides {
  base: Record<string, Record<string, Cell>>
  head: Record<string, Record<string, Cell>>
}

function compare(sides: Sides, resolved: ResolvedConfig = config) {
  return compareText({ base: catalog(sides.base), head: catalog(sides.head) }, resolved)
}

/** Both sides as catalog text, for the shapes a table of cells cannot express. */
function compareText(sides: { base: string; head: string }, resolved: ResolvedConfig = config) {
  const baseCatalogs = [parseXcstrings('App/L.xcstrings', sides.base)]
  const headCatalogs = [parseXcstrings('App/L.xcstrings', sides.head)]
  // As lint() does it: head against both sides' languages, the base its own.
  const languages = unifiedLanguages(headCatalogs, baseCatalogs)
  const head = analyze(headCatalogs, resolved, { languages })
  const base = analyze(baseCatalogs, resolved)
  return {
    head,
    comparison: compareIssues(head, base, { baseLabel: 'origin/main' }),
  }
}

/** Catalog text, with each localization given in its JSON shape. */
const text = (strings: Record<string, Record<string, unknown>>): string =>
  JSON.stringify(
    {
      sourceLanguage: 'en',
      strings: Object.fromEntries(
        Object.entries(strings).map(([key, localizations]) => [
          key,
          { extractionState: 'manual', localizations },
        ]),
      ),
    },
    null,
    2,
  )
const unit = (value: string, state = 'translated') => ({ stringUnit: { state, value } })
const plural = (branches: Record<string, string>) => ({
  variations: {
    plural: Object.fromEntries(
      Object.entries(branches).map(([branch, value]) => [branch, unit(value)]),
    ),
  },
})

const describeIssue = (issue: Issue) =>
  `${issue.severity}:${issue.class}:${issue.key}:${issue.language}`

const keysOf = (issues: Issue[]) => [...new Set(issues.map((i) => i.key))].sort()

describe('what counts as new', () => {
  it('separates what this change introduced from what was already there', () => {
    const { comparison } = compare({
      base: { old_gap: { en: 'A', de: null }, kept: { en: 'B', de: 'Be' } },
      head: {
        old_gap: { en: 'A', de: null },
        kept: { en: 'B', de: 'Be' },
        fresh_gap: { en: 'C', de: null },
      },
    })
    expect(keysOf(comparison.newIssues)).toEqual(['fresh_gap'])
    expect(keysOf(comparison.preExisting)).toEqual(['old_gap'])
  })

  it('credits what this change fixed', () => {
    // `done` makes German a language the base had, so `a` was a gap there.
    const { comparison } = compare({
      base: { done: { en: 'D', de: 'De' }, a: { en: 'A', de: null } },
      head: { done: { en: 'D', de: 'De' }, a: { en: 'A', de: 'Ah' } },
    })
    expect(keysOf(comparison.fixed)).toEqual(['a'])
    expect(comparison.newIssues).toEqual([])
  })

  it('does not call a state change a fresh regression', () => {
    // `new` and `empty` are two states of the same untranslated string. Moving
    // between them must not read as a newly introduced problem.
    const { comparison } = compareText({
      base: text({ a: { en: unit('A'), de: unit('A', 'new') } }),
      head: text({ a: { en: unit('A'), de: unit('', 'new') } }),
    })
    expect(comparison.newIssues).toEqual([])
    expect(comparison.preExisting.map(describeIssue)).toEqual(['error:empty:a:de'])
  })

  it('gives each structural class its own identity', () => {
    const missing: Issue = {
      class: 'missing',
      severity: 'error',
      catalog: 'a',
      key: 'k',
      language: 'de',
      loc: { file: 'a', line: 1 },
      message: '',
    }
    expect(issueIdentity({ ...missing, class: 'empty' })).toBe(issueIdentity(missing))
    expect(issueIdentity({ ...missing, class: 'new' })).toBe(issueIdentity(missing))
    expect(issueIdentity({ ...missing, class: 'stale' })).toBe(
      issueIdentity({ ...missing, class: 'needsReview' }),
    )
    // A flagged string is translated, so losing it is a different gap.
    expect(issueIdentity({ ...missing, class: 'needsReview' })).not.toBe(issueIdentity(missing))
    expect(issueIdentity({ ...missing, class: 'formatSpecifier' })).not.toBe(issueIdentity(missing))
    expect(issueIdentity({ ...missing, class: 'pluralCoverage' })).not.toBe(
      issueIdentity({ ...missing, class: 'formatSpecifier' }),
    )
  })

  it('tells two issues of one class apart by fingerprint, never by line', () => {
    const issue: Issue = {
      class: 'formatSpecifier',
      severity: 'error',
      catalog: 'a',
      key: 'k',
      language: 'de',
      loc: { file: 'a', line: 1 },
      message: 'line 1',
      fingerprint: 'plural.one',
    }
    expect(issueIdentity({ ...issue, fingerprint: 'plural.other' })).not.toBe(issueIdentity(issue))
    expect(issueIdentity({ ...issue, loc: { file: 'a', line: 9 }, message: 'line 9' })).toBe(
      issueIdentity(issue),
    )
  })

  it('matches a moved catalog under its new path', () => {
    const sides = { base: { done: { en: 'D', de: 'De' }, gap: { en: 'G', de: null } } }
    const base = analyze([parseXcstrings('App/L.xcstrings', catalog(sides.base))], config)
    const head = analyze([parseXcstrings('Core/L.xcstrings', catalog(sides.base))], config)

    const unmapped = compareIssues(head, base, { baseLabel: 'origin/main' })
    expect(unmapped.newIssues.map((i) => i.catalog)).toEqual(['Core/L.xcstrings'])
    expect(unmapped.fixed.map((i) => i.catalog)).toEqual(['App/L.xcstrings'])

    const renames = new Map([['App/L.xcstrings', 'Core/L.xcstrings']])
    const mapped = compareIssues(head, base, { baseLabel: 'origin/main', renames })
    expect(mapped.newIssues).toEqual([])
    expect(mapped.preExisting.map((i) => [i.catalog, i.key])).toEqual([['Core/L.xcstrings', 'gap']])
    expect(mapped.fixed).toEqual([])
  })

  it('assesses head against every language the base had', () => {
    // Deleting the last German string must not make German vanish from head's
    // discovered set and read as "everything fixed".
    const { comparison } = compare({
      base: { a: { en: 'A', de: 'Ah' }, b: { en: 'B', de: 'Be' } },
      head: { a: { en: 'A' }, b: { en: 'B' } },
    })
    expect(keysOf(comparison.newIssues)).toEqual(['a', 'b'])
    expect(comparison.fixed).toEqual([])
  })

  it('counts the gaps of a language this change adds as new', () => {
    // The base never had Italian, so it had no Italian backlog to inherit.
    const untouched = { b: { en: 'B', de: 'Be' }, c: { en: 'C', de: 'Ce' } }
    const { comparison } = compare({
      base: { a: { en: 'A', de: 'Ah' }, ...untouched },
      head: { a: { en: 'A', de: 'Ah', it: 'Ai' }, ...untouched },
    })
    expect(comparison.newIssues.map(describeIssue)).toEqual([
      'error:missing:b:it',
      'error:missing:c:it',
    ])
    expect(comparison.preExisting).toEqual([])
    expect(comparison.fixed).toEqual([])
  })

  it('still calls a language the base had elsewhere pre-existing', () => {
    // Italian was a target already: the keys that lacked it were gaps then.
    const { comparison } = compare({
      base: { a: { en: 'A', it: 'Ai' }, b: { en: 'B' } },
      head: { a: { en: 'A', it: 'Ai' }, b: { en: 'B' }, c: { en: 'C', it: 'Ci' } },
    })
    expect(comparison.newIssues).toEqual([])
    expect(comparison.preExisting.map(describeIssue)).toEqual(['error:missing:b:it'])
  })

  it('holds both sides to the required languages when they are listed', () => {
    // `required` is the team saying Italian is owed everywhere, base included.
    const { comparison } = compare(
      {
        base: { a: { en: 'A', de: 'Ah' }, b: { en: 'B', de: 'Be' } },
        head: { a: { en: 'A', de: 'Ah', it: 'Ai' }, b: { en: 'B', de: 'Be' } },
      },
      parseConfig('required: [de, it]\n'),
    )
    expect(comparison.newIssues).toEqual([])
    expect(comparison.preExisting.map(describeIssue)).toEqual(['error:missing:b:it'])
    expect(comparison.fixed.map(describeIssue)).toEqual(['error:missing:a:it'])
  })
})

describe('a change that makes an existing problem worse', () => {
  const ratchet = (sides: { base: string; head: string }, resolved: ResolvedConfig = config) => {
    const { head, comparison } = compareText(sides, resolved)
    return buildReport(head, {
      config: resolved,
      mode: 'ratchet',
      threshold: 100,
      filesScanned: 1,
      comparison,
    })
  }

  it.each([
    ['removes', {}, 'missing'],
    ['empties', { de: unit('', 'needs_review') }, 'empty'],
    ['resets to new', { de: unit('Kasse', 'new') }, 'new'],
  ])('blocks a change that %s a needs_review translation', (_, de, expected) => {
    // needs_review still counts as translated: the string the user saw is gone.
    const input = ratchet({
      base: text({
        Checkout: { en: unit('Checkout'), de: unit('Kasse', 'needs_review'), fr: unit('Caisse') },
      }),
      head: text({ Checkout: { en: unit('Checkout'), fr: unit('Caisse'), ...de } }),
    })
    expect(input.blocking.map(describeIssue)).toEqual([`error:${expected}:Checkout:de`])
    expect(input.newIssues.map(describeIssue)).toEqual([`error:${expected}:Checkout:de`])
    expect(input.preExisting).toEqual([])
    // Regression: the needs_review issue it replaced was credited as fixed.
    expect(input.fixed).toEqual([])
    expect(input.passed).toBe(false)
    expect(renderComment(input)).not.toContain('No new localization issues')
    expect(renderComment(input)).not.toContain('fixed by this change')
  })

  it('blocks a change that removes a stale translation', () => {
    const input = ratchet({
      base: text({
        Checkout: { en: unit('Checkout'), de: unit('Kasse', 'stale'), fr: unit('Caisse') },
      }),
      head: text({ Checkout: { en: unit('Checkout'), fr: unit('Caisse') } }),
    })
    expect(input.blocking.map(describeIssue)).toEqual(['error:missing:Checkout:de'])
    expect(input.fixed).toEqual([])
  })

  it('credits a translation that arrives flagged for review', () => {
    const done = { en: unit('Done'), de: unit('Fertig'), fr: unit('Fini') }
    const input = ratchet({
      base: text({ Checkout: { en: unit('Checkout'), fr: unit('Caisse') }, Done: done }),
      head: text({
        Checkout: { en: unit('Checkout'), de: unit('Kasse', 'needs_review'), fr: unit('Caisse') },
        Done: done,
      }),
    })
    expect(input.fixed.map(describeIssue)).toEqual(['error:missing:Checkout:de'])
    expect(input.newIssues.map(describeIssue)).toEqual(['warn:needsReview:Checkout:de'])
    expect(input.blocking).toEqual([])
    expect(input.passed).toBe(true)
  })

  it('blocks a width warning that becomes a crash', () => {
    const input = ratchet({
      base: text({ items: { en: unit('You have %lld items'), de: unit('Sie haben %d Artikel') } }),
      head: text({ items: { en: unit('You have %lld items'), de: unit('Sie haben %@ Artikel') } }),
    })
    expect(input.blocking.map(describeIssue)).toEqual(['error:formatSpecifier:items:de'])
    expect(input.preExisting).toEqual([])
    // Regression: "1 new issue ... 1 issue fixed by this change", the width
    // warning that became the crash.
    expect(input.fixed).toEqual([])
  })

  it('still credits a crash that becomes a width warning', () => {
    const input = ratchet({
      base: text({ items: { en: unit('You have %lld items'), de: unit('Sie haben %@ Artikel') } }),
      head: text({ items: { en: unit('You have %lld items'), de: unit('Sie haben %d Artikel') } }),
    })
    expect(input.fixed.map(describeIssue)).toEqual(['error:formatSpecifier:items:de'])
    expect(input.newIssues.map(describeIssue)).toEqual(['warn:formatSpecifier:items:de'])
  })

  it.each([
    ['removed', {}, 'missing'],
    ['emptied', { de: unit('') }, 'empty'],
  ])('credits nothing in a translation that is %s', (_, de, expected) => {
    // Regression: the width warning in it was "fixed by this change" beside
    // the new gap -- "1 new issue ... 1 issue fixed", with nothing repaired.
    const input = ratchet({
      base: text({ items: { en: unit('%lld items'), de: unit('%d Elemente'), fr: unit('%lld') } }),
      head: text({ items: { en: unit('%lld items'), fr: unit('%lld'), ...de } }),
    })
    expect(input.newIssues.map(describeIssue)).toEqual([`error:${expected}:items:de`])
    expect(input.fixed).toEqual([])
  })

  it('credits nothing in a language the change drops', () => {
    // ru was a plural short of `many`, a warning; it is now missing.
    const files = (ru: boolean) =>
      text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one: '%lld Datei', other: '%lld Dateien' }),
          ...(ru ? { ru: plural({ one: '%lld файл', other: '%lld файла' }) } : {}),
        },
      })
    const input = ratchet({ base: files(true), head: files(false) })
    expect(input.newIssues.map(describeIssue)).toEqual(['error:missing:files:ru'])
    expect(input.fixed).toEqual([])
  })

  it('credits nothing in a crashing translation that is removed', () => {
    // The crash is gone, but nothing was repaired: the string is untranslated.
    const input = ratchet({
      base: text({ items: { en: unit('%lld items'), de: unit('%@ Elemente'), fr: unit('%lld') } }),
      head: text({ items: { en: unit('%lld items'), fr: unit('%lld') } }),
    })
    expect(input.newIssues.map(describeIssue)).toEqual(['error:missing:items:de'])
    expect(input.fixed).toEqual([])
  })

  it('still credits a width fix in a translation now flagged for review', () => {
    const input = ratchet({
      base: text({ items: { en: unit('%lld items'), de: unit('%d Elemente') } }),
      head: text({ items: { en: unit('%lld items'), de: unit('%lld Elemente', 'needs_review') } }),
    })
    expect(input.newIssues.map(describeIssue)).toEqual(['warn:needsReview:items:de'])
    expect(input.fixed.map(describeIssue)).toEqual(['warn:formatSpecifier:items:de'])
  })

  describe('in a translation that was already partly untranslated', () => {
    // Its untranslated issue is the same one at head, so it is not new, and
    // what went with the removed or emptied text was "fixed by this change".
    const branches = (forms: Record<string, ReturnType<typeof unit>>) => ({ variations: { plural: forms } })
    const files = (localizations: Record<string, unknown>) =>
      text({ files: { en: plural({ one: '%lld file', other: '%lld files' }), ...localizations } })
    // A width warning in `one`, and `other` not translated yet, as Xcode leaves it.
    const partial = branches({ one: unit('%d Datei'), other: unit('%lld files', 'new') })

    it.each([
      ['removed', {}],
      ['emptied', { de: branches({ one: unit('', 'new'), other: unit('', 'new') }) }],
    ])('credits nothing in one that is %s', (_, de) => {
      const input = ratchet({ base: files({ de: partial }), head: files(de) })
      expect(input.newIssues).toEqual([])
      expect(input.fixed).toEqual([])
    })

    it('credits nothing in a unit marked new that is removed', () => {
      const input = ratchet({
        base: text({ items: { en: unit('%lld items'), de: unit('%d Elemente', 'new'), fr: unit('%lld') } }),
        head: text({ items: { en: unit('%lld items'), fr: unit('%lld') } }),
      })
      expect(input.newIssues).toEqual([])
      expect(input.fixed).toEqual([])
    })

    it('credits nothing in a language the change drops', () => {
      const input = ratchet({
        base: files({ de: partial, fr: plural({ one: '%lld fichier', other: '%lld fichiers' }) }),
        head: files({ fr: plural({ one: '%lld fichier', other: '%lld fichiers' }) }),
      })
      expect(input.newIssues).toEqual([])
      expect(input.fixed).toEqual([])
    })

    it('credits nothing in a branch it empties beside ones that keep their text', () => {
      const ru = (one: ReturnType<typeof unit>) =>
        branches({
          one,
          few: unit('%lld файла'),
          many: unit('%lld файлов'),
          other: unit('', 'new'),
        })
      const input = ratchet({
        base: files({ ru: ru(unit('%d файл')) }),
        head: files({ ru: ru(unit('', 'new')) }),
      })
      expect(input.newIssues).toEqual([])
      expect(input.fixed).toEqual([])
    })

    it('credits nothing in a branch reset to an untranslated placeholder', () => {
      // A placeholder Xcode wrote is no translation kept.
      const input = ratchet({
        base: files({ de: partial }),
        head: files({ de: branches({ one: unit('%lld file', 'new'), other: unit('%lld files', 'new') }) }),
      })
      expect(input.newIssues).toEqual([])
      expect(input.fixed).toEqual([])
    })

    const copies = parseConfig('identicalToSource: warn\n')

    it('credits no copy of the source in a branch it removes', () => {
      // `one` pasted from English, removed; few and many keep their Russian.
      const ru = (one: Record<string, ReturnType<typeof unit>>) =>
        branches({
          ...one,
          few: unit('%lld файла'),
          many: unit('%lld файлов'),
          other: unit('', 'new'),
        })
      const input = ratchet(
        { base: files({ ru: ru({ one: unit('%lld file') }) }), head: files({ ru: ru({}) }) },
        copies,
      )
      expect(input.fixed).toEqual([])
    })

    it('still credits a copy of the source translated in a branch that keeps its text', () => {
      const de = (one: string) => branches({ one: unit(one), other: unit('%lld files', 'new') })
      const input = ratchet(
        { base: files({ de: de('%lld file') }), head: files({ de: de('%lld Datei') }) },
        copies,
      )
      expect(input.newIssues).toEqual([])
      expect(input.fixed.map((issue) => issue.message)).toEqual([
        'de [plural.one] is identical to the en source string',
      ])
    })

    it('still credits a fix in a branch that keeps its text', () => {
      const input = ratchet({
        base: files({ de: partial }),
        head: files({ de: branches({ one: unit('%lld Datei'), other: unit('%lld files', 'new') }) }),
      })
      expect(input.newIssues).toEqual([])
      expect(input.fixed.map((issue) => issue.message)).toEqual([
        'de [plural.one]: expected %lld at position 1, found %d (same type, different width)',
      ])
    })
  })

  it('credits the branch that was fixed, not the one that was made worse', () => {
    const files = (one: string, other: string) =>
      text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one, other }),
        },
      })
    const input = ratchet({
      base: files('%d Datei', '%d Dateien'),
      head: files('%lld Datei', '%@ Dateien'),
    })
    expect(input.newIssues.map((issue) => issue.message)).toEqual([
      'de [plural.other]: expected %lld at position 1, found %@',
    ])
    expect(input.fixed.map((issue) => issue.message)).toEqual([
      expect.stringContaining('de [plural.one]:'),
    ])
  })

  it('blocks a crash in one plural branch beside a width warning in another', () => {
    const input = ratchet({
      base: text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one: '%d Datei', other: '%lld Dateien' }),
        },
      }),
      head: text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one: '%d Datei', other: '%@ Dateien' }),
        },
      }),
    })
    expect(input.blocking.map((issue) => issue.message)).toEqual([
      'de [plural.other]: expected %lld at position 1, found %@',
    ])
    expect(input.preExisting.map((issue) => issue.severity)).toEqual(['warn'])
  })

  it('blocks a second crash on a key that already had one', () => {
    const input = ratchet({
      base: text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one: '%@ Datei', other: '%lld Dateien' }),
        },
      }),
      head: text({
        files: {
          en: plural({ one: '%lld file', other: '%lld files' }),
          de: plural({ one: '%@ Datei', other: '%@ Dateien' }),
        },
      }),
    })
    expect(input.blocking).toHaveLength(1)
    expect(input.blocking[0]!.message).toContain('plural.other')
    expect(input.preExisting).toHaveLength(1)
  })

  it('tells a newly short plural group from the one that was already short', () => {
    const counted = (files: Record<string, string>, folders: Record<string, string>) => ({
      stringUnit: { state: 'translated', value: '%1$#@files@ in %2$#@folders@' },
      substitutions: {
        files: { argNum: 1, formatSpecifier: 'lld', ...plural(files) },
        folders: { argNum: 2, formatSpecifier: 'lld', ...plural(folders) },
      },
    })
    const en = counted({ one: 'file', other: 'files' }, { one: 'folder', other: 'folders' })
    const complete = { one: 'plik', few: 'pliki', many: 'plików', other: 'pliku' }
    const short = { one: 'plik', few: 'pliki', other: 'pliku' }
    const head = text({ count: { en, pl: counted(short, short) } })
    const { comparison } = compareText({
      base: text({ count: { en, pl: counted(complete, short) } }),
      head,
    })

    // Both say "pl is missing the many plural category"; where they are differs.
    const lineOf = (name: string) =>
      head.slice(0, head.indexOf(`"${name}"`, head.indexOf('"pl"'))).split('\n').length
    const plurals = (issues: Issue[]) =>
      issues.filter((issue) => issue.class === 'pluralCoverage').map((issue) => issue.loc.line)
    expect(plurals(comparison.newIssues)).toEqual([lineOf('files')])
    expect(plurals(comparison.preExisting)).toEqual([lineOf('folders')])
  })

  it('blocks a key declared once more than it already was', () => {
    const declare = (times: number) =>
      '{ "sourceLanguage": "en", "strings": {\n' +
      Array.from({ length: times }, (_, i) => `  "Save": { "comment": "${i}" }`).join(',\n') +
      '\n} }'
    const { comparison } = compareText({ base: declare(2), head: declare(3) })
    expect(comparison.newIssues.map(describeIssue)).toEqual(['error:duplicateKey:Save:undefined'])
    expect(comparison.preExisting).toHaveLength(1)
  })

  it('calls the second name repeated under one key and language new, not the first', () => {
    // de's `value` was already declared twice; this change repeats `state` too,
    // above it. Both are duplicateKey on (Save, de), so without a fingerprint
    // the first one in the file took the base's match and the old one was
    // reported as what this change did.
    const save = (unit: string) =>
      '{ "sourceLanguage": "en", "strings": {\n' +
      '  "Save": { "localizations": {\n' +
      '    "en": { "stringUnit": { "state": "translated", "value": "Save" } },\n' +
      `    "de": { "stringUnit": { ${unit} } }\n` +
      '  } }\n} }'
    const { comparison } = compareText({
      base: save('"state": "translated", "value": "Sichern", "value": "Speichern"'),
      head: save(
        '"state": "translated", "state": "translated", "value": "Sichern", "value": "Speichern"',
      ),
    })
    const duplicates = (issues: Issue[]) =>
      issues.filter((issue) => issue.class === 'duplicateKey').map((issue) => issue.message)
    expect(duplicates(comparison.newIssues)).toEqual([
      expect.stringContaining('(localizations.de.stringUnit.state)'),
    ])
    expect(duplicates(comparison.preExisting)).toEqual([
      expect.stringContaining('(localizations.de.stringUnit.value)'),
    ])
    expect(comparison.fixed).toEqual([])
  })

  it('tells a key repeated in a .strings file from the same key repeated in its .stringsdict', () => {
    // Both are duplicateKey on (n, en) in one table. Only the file differs,
    // and a file is not part of an issue's identity -- a move changes it.
    const rule =
      '<key>n</key><dict><key>NSStringLocalizedFormatKey</key><string>%#@c@</string>' +
      '<key>c</key><dict><key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
      '<key>NSStringFormatValueTypeKey</key><string>d</string>' +
      '<key>one</key><string>%d file</string><key>other</key><string>%d files</string></dict></dict>\n'
    const table = (flat: number) =>
      assembleLegacyCatalogs([
        { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"n" = "%d files";\n'.repeat(flat)) },
        {
          path: 'App/en.lproj/L.stringsdict',
          buffer: Buffer.from(`<?xml version="1.0"?>\n<plist version="1.0"><dict>\n${rule.repeat(2)}</dict></plist>\n`),
        },
      ])
    const comparison = compareIssues(analyze(table(2), config), analyze(table(1), config), {
      baseLabel: 'origin/main',
    })
    const files = (issues: Issue[]) =>
      issues.filter((issue) => issue.class === 'duplicateKey').map((issue) => issue.loc.file)
    expect(files(comparison.newIssues)).toEqual(['App/en.lproj/L.strings'])
    expect(files(comparison.preExisting)).toEqual(['App/en.lproj/L.stringsdict'])
  })

  it('does not call an existing problem new because the lines around it moved', () => {
    const body = (above: string) =>
      `{ "sourceLanguage": "en", "strings": {\n${above}` +
      '  "Save": { "comment": "first" },\n  "Save": { "comment": "second" },\n' +
      '  "items": { "localizations": {\n' +
      '    "en": { "stringUnit": { "state": "translated", "value": "You have %lld items" } },\n' +
      '    "de": { "stringUnit": { "state": "translated", "value": "Sie haben %d Artikel" } }\n' +
      '  } }\n} }'
    const { comparison } = compareText({
      base: body(''),
      head: body('  "Intro": { "shouldTranslate": false },\n\n\n'),
    })
    expect(comparison.newIssues).toEqual([])
    expect(comparison.preExisting.map((issue) => issue.class)).toEqual(
      expect.arrayContaining(['duplicateKey', 'formatSpecifier']),
    )
  })

  it('blocks emptying a string that was only a warning while new', () => {
    // With `warnOn: [new]` a `new` string may ship and an empty one may not.
    const input = ratchet(
      {
        base: text({ a: { en: unit('A'), de: unit('A', 'new') } }),
        head: text({ a: { en: unit('A'), de: unit('', 'new') } }),
      },
      parseConfig('failOn: [missing, empty]\nwarnOn: [new]\n'),
    )
    expect(input.blocking.map(describeIssue)).toEqual(['error:empty:a:de'])
    expect(input.fixed).toEqual([])
  })
})

describe('what blocks', () => {
  // `done` carries the German translation that makes `de` a language this
  // catalog has at all; without it there is no target to be missing from.
  const sides: Sides = {
    base: { done: { en: 'D', de: 'De' }, old_gap: { en: 'A', de: null } },
    head: {
      done: { en: 'D', de: 'De' },
      old_gap: { en: 'A', de: null },
      fresh_gap: { en: 'C', de: null },
    },
  }

  const report = (mode: 'full' | 'ratchet') => {
    const { head, comparison } = compare(sides)
    return buildReport(head, { config, mode, threshold: 100, filesScanned: 1, comparison })
  }

  it('full mode blocks on everything, however old', () => {
    const input = report('full')
    expect(keysOf(input.blocking)).toEqual(['fresh_gap', 'old_gap'])
    expect(input.passed).toBe(false)
  })

  it('ratchet mode blocks only on what this change introduced', () => {
    const input = report('ratchet')
    expect(keysOf(input.blocking)).toEqual(['fresh_gap'])
    expect(keysOf(input.preExisting)).toEqual(['old_gap'])
  })

  it('ratchet mode passes a change that adds nothing new', () => {
    const { head, comparison } = compare({ base: sides.base, head: sides.base })
    const input = buildReport(head, {
      config,
      mode: 'ratchet',
      threshold: 100,
      filesScanned: 1,
      comparison,
    })
    expect(input.blocking).toEqual([])
    expect(input.passed).toBe(true)
    // The backlog is still reported -- it is just not this change's verdict.
    expect(input.preExisting.length).toBeGreaterThan(0)
  })

  it('ratchet mode does not apply the coverage threshold', () => {
    // Adding ten translated strings and one untranslated one moves the
    // percentage up while shipping an untranslated string.
    const { head, comparison } = compare({ base: sides.base, head: sides.base })
    const input = buildReport(head, {
      config,
      mode: 'ratchet',
      threshold: 100,
      filesScanned: 1,
      comparison,
    })
    expect(input.shortfalls).toEqual([])
    expect(input.result.coverage.de!.percent).toBe(50)
  })

  it('never files a pre-existing error under warnings', () => {
    const input = report('ratchet')
    expect(warningIssues(input).every((issue) => issue.severity === 'warn')).toBe(true)
    expect(keysOf(input.preExisting)).toEqual(['old_gap'])
  })

  it('counts non-blocking issues honestly when they are all pre-existing', () => {
    // Regression: `warnings` used to mean "non-blocking AND not pre-existing",
    // so a pull request that touched no catalogs reported zero warnings while
    // six real ones sat in the report. CI caught it; the unit suite did not,
    // because every fixture here had at least one brand new warning.
    const unchanged = {
      done: { en: 'D', de: 'De' },
      // Only a German entry: an orphan key, which is a warning, not an error.
      orphan: { en: null, de: 'Weg' },
    }
    const { head, comparison } = compare({ base: unchanged, head: unchanged })
    const input = buildReport(head, {
      config,
      mode: 'full',
      threshold: 100,
      filesScanned: 1,
      comparison,
    })

    expect(keysOf(input.nonBlocking)).toEqual(['orphan'])
    expect(keysOf(input.preExisting)).toEqual(['orphan'])
    // The same issue is in both partitions, and neither count hides it.
    expect(input.nonBlocking).toHaveLength(1)
    // It renders under "pre-existing", not "warnings" -- a display choice that
    // must not leak back into the counts.
    expect(keysOf(carriedIssues(input))).toEqual(['orphan'])
    expect(warningIssues(input)).toEqual([])
  })

  it('counts the backlog honestly in both modes', () => {
    // Full mode blocks on the old gap, but the base branch still had it. A
    // pre-existing count of zero there would simply be untrue.
    expect(keysOf(report('full').preExisting)).toEqual(['old_gap'])
    expect(keysOf(report('ratchet').preExisting)).toEqual(['old_gap'])
  })

  it('lists the backlog separately only when it is not already blocking', () => {
    // Printing an old problem again under "not introduced by this change" when
    // the run just failed on it reads as an excuse.
    expect(carriedIssues(report('full'))).toEqual([])
    expect(keysOf(carriedIssues(report('ratchet')))).toEqual(['old_gap'])
  })
})

describe('the report tells you which are yours', () => {
  const sides: Sides = {
    base: { done: { en: 'D', de: 'De' }, old_gap: { en: 'A', de: null } },
    head: {
      done: { en: 'D', de: 'De' },
      old_gap: { en: 'A', de: null },
      fresh_gap: { en: 'C', de: null },
    },
  }

  it('names the base branch and keeps the backlog collapsed', () => {
    const { head, comparison } = compare(sides)
    const body = renderComment(
      buildReport(head, { config, mode: 'ratchet', threshold: 100, filesScanned: 1, comparison }),
    )
    expect(body).toContain('**1 new issue** vs `origin/main`')
    expect(body).toContain('<b>Pre-existing issues</b> · 1 — not introduced by this change')
    expect(body).toContain('gate: new issues only')
  })

  it('still shows the split in full mode, where everything blocks', () => {
    const { head, comparison } = compare(sides)
    const input = buildReport(head, {
      config,
      mode: 'full',
      threshold: 100,
      filesScanned: 1,
      comparison,
    })
    expect(input.comparedToBase).toBe(true)
    expect(keysOf(input.newIssues)).toEqual(['fresh_gap'])
    expect(renderComment(input)).toContain('**2 issues**')
  })

  it('says nothing about a base branch when there was none', () => {
    const { head } = compare(sides)
    const input = buildReport(head, { config, mode: 'full', threshold: 100, filesScanned: 1 })
    expect(input.comparedToBase).toBe(false)
    expect(input.newIssues).toEqual([])
    expect(input.preExisting).toEqual([])
    expect(renderComment(input)).not.toContain('Pre-existing')
  })
})
