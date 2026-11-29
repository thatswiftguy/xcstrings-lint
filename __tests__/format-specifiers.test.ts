import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig } from '../src/core/config.js'
import {
  compareFormatSpecifiers,
  isFormatString,
  parseFormatSpecifiers,
  scanFormatSpecifiers,
  type SubstitutionTable,
} from '../src/core/parse/format-specifiers.js'
import { assembleLegacyCatalogs } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import type { Issue } from '../src/core/types.js'

const raws = (s: string) => parseFormatSpecifiers(s).map((f) => f.raw)
const kinds = (s: string) => parseFormatSpecifiers(s).map((f) => f.kind)

const unit = (value: string) => ({ stringUnit: { state: 'translated', value } })

/** Every formatSpecifier issue the full engine reports for an `en` catalog. */
const formatIssues = (strings: Record<string, unknown>): Issue[] =>
  analyze(
    [parseXcstrings('App/L.xcstrings', JSON.stringify({ sourceLanguage: 'en', strings }))],
    defaultConfig(),
  ).issues.filter((issue) => issue.class === 'formatSpecifier')

describe('tokenising', () => {
  it('finds plain conversions', () => {
    expect(raws('You have %lld items in %@')).toEqual(['%lld', '%@'])
  })

  it('assigns sequential positions when none are explicit', () => {
    expect(parseFormatSpecifiers('%@ %lld %f').map((f) => f.position)).toEqual([1, 2, 3])
  })

  it('honours explicit positions and does not advance the implicit counter', () => {
    const parsed = parseFormatSpecifiers('%2$@ then %1$lld')
    expect(parsed.map((f) => f.position)).toEqual([2, 1])
    expect(parsed.every((f) => f.explicitPosition)).toBe(true)
  })

  it('ignores a literal %%', () => {
    expect(raws('100%% sure, %lld times')).toEqual(['%lld'])
  })

  it('handles flags, width and precision', () => {
    const parsed = parseFormatSpecifiers('%-8.2f and %+05lld and %#x')
    expect(parsed.map((f) => f.raw)).toEqual(['%-8.2f', '%+05lld', '%#x'])
    expect(parsed.map((f) => f.typeClass)).toEqual(['float', 'integer', 'integer'])
  })

  it('classifies width from the length modifier', () => {
    expect(parseFormatSpecifiers('%d').map((f) => f.width)).toEqual(['default'])
    expect(parseFormatSpecifiers('%lld').map((f) => f.width)).toEqual(['longlong'])
    expect(parseFormatSpecifiers('%ld').map((f) => f.width)).toEqual(['long'])
    expect(parseFormatSpecifiers('%zd').map((f) => f.width)).toEqual(['size'])
    expect(parseFormatSpecifiers('%qi').map((f) => f.width)).toEqual(['longlong'])
  })

  it('flags * width as consuming an extra argument', () => {
    expect(parseFormatSpecifiers('%*d')[0]!.consumesExtraArgs).toBe(true)
  })

  it('does not treat a trailing lone %% as a specifier', () => {
    expect(raws('discount %')).toEqual([])
    // It reads nothing, and Foundation drops it.
    expect(scanFormatSpecifiers('discount %').malformed).toEqual([
      { raw: '%', offset: 9, position: 1 },
    ])
  })
})

describe('String Catalog extensions', () => {
  it('reads %#@name@ as a substitution, not as an object', () => {
    const parsed = parseFormatSpecifiers('%1$#@files@ in %2$#@folders@')
    expect(parsed.map((f) => f.kind)).toEqual(['substitution', 'substitution'])
    expect(parsed.map((f) => f.substitutionName)).toEqual(['files', 'folders'])
    expect(parsed.map((f) => f.position)).toEqual([1, 2])
    // The naive reading would have been "%1$@", i.e. an object.
    expect(parsed.every((f) => f.typeClass === undefined)).toBe(true)
  })

  it('reads a non-positional %#@name@', () => {
    const parsed = parseFormatSpecifiers('%#@count@')
    expect(parsed[0]!.substitutionName).toBe('count')
    expect(parsed[0]!.explicitPosition).toBe(false)
  })

  it('reads an unpositioned %#@name@ at the argument its substitution declares', () => {
    // xcstringstool writes `%#@photos@ von %@` with argNum 2 as
    // `%2$#@photos@ von %@`: positioned, so the %@ still reads argument 1.
    const at = (value: string, argNum?: number) =>
      parseFormatSpecifiers(value, { substitutions: { photos: { argNum } } }).map((f) => [
        f.raw,
        f.position,
        f.explicitPosition,
      ])
    expect(at('%#@photos@ von %@', 2)).toEqual([
      ['%#@photos@', 2, true],
      ['%@', 1, false],
    ])
    expect(at('%#@photos@ von %@', 1)).toEqual([
      ['%#@photos@', 1, true],
      ['%@', 1, false],
    ])
    // With no argNum -- and in a stringsdict, which has none -- it reads the
    // next argument, and a position written out wins over argNum.
    expect(at('%#@photos@ von %@')).toEqual([
      ['%#@photos@', 1, false],
      ['%@', 2, false],
    ])
    expect(at('%1$#@photos@ by %@', 2)).toEqual([
      ['%1$#@photos@', 1, true],
      ['%@', 1, false],
    ])
  })

  it('compares an unpositioned %#@name@ at the argument it reads', () => {
    const photos = (argNum: number) => ({ photos: { argNum, formatSpecifier: 'lld' } })
    const compare = (source: string, target: string, argNum: number) =>
      compareFormatSpecifiers(source, target, {
        sourceSubstitutions: photos(argNum),
        targetSubstitutions: photos(argNum),
      })
    // Compiled, de reads "%2$#@photos@ von %@": "5 Fotos von Anna".
    expect(compare('%@ has %#@photos@', '%#@photos@ von %@', 2)).toEqual([])
    expect(compare('%@ has %#@photos@', '%#@photos@枚の写真（%@）', 2)).toEqual([])
    // Compiled, de reads "%1$#@photos@ von %@", and its %@ reads the Int.
    expect(compare('%1$#@photos@ by %2$@', '%#@photos@ von %@', 1)).toEqual([
      expect.objectContaining({ kind: 'type', position: 1, expected: '%1$#@photos@', found: '%@' }),
      expect.objectContaining({ kind: 'missing', position: 2, expected: '%2$@' }),
    ])
  })

  it('reports two substitutions of one type that swap arguments', () => {
    // A stringsdict "In %#@folders@: %#@files@" reads folders from the files
    // count: "In 1 Ordner: 5 Dateien" for 1 file in 5 folders.
    const d = { files: { formatSpecifier: 'd' }, folders: { formatSpecifier: 'd' } }
    const compare = (target: string, options = {}) =>
      compareFormatSpecifiers('%#@files@ in %#@folders@', target, {
        sourceSubstitutions: d,
        targetSubstitutions: d,
        ...options,
      })
    expect(compare('In %#@folders@: %#@files@')).toEqual([
      expect.objectContaining({
        kind: 'substitution',
        severity: 'error',
        position: 1,
        message: 'expected %#@files@ at position 1, found %#@folders@',
      }),
      expect.objectContaining({ kind: 'substitution', position: 2, found: '%#@files@' }),
    ])
    expect(compare('In %2$#@folders@: %1$#@files@')).toEqual([])
    // Undeclared types do not hide it.
    expect(compareFormatSpecifiers('%#@a@ %#@b@', '%#@b@ %#@a@').map((m) => m.kind)).toEqual([
      'substitution',
      'substitution',
    ])
    // A variable the translator renamed is held to the one it translates.
    const renamed = new Map([
      ['ordner', 'folders'],
      ['dateien', 'files'],
    ])
    expect(compare('In %#@ordner@: %#@dateien@', { substitutionSources: renamed })).toHaveLength(2)
    expect(compare('In %2$#@ordner@: %1$#@dateien@', { substitutionSources: renamed })).toEqual([])
  })

  it('leaves a substitution whose argNum differs to the argNum check', () => {
    // xcstringstool compiles each to its argNum, which the rule compares.
    expect(
      compareFormatSpecifiers('%#@files@ in %#@folders@', 'In %#@folders@: %#@files@', {
        sourceSubstitutions: { files: { argNum: 1 }, folders: { argNum: 2 } },
        targetSubstitutions: { files: { argNum: 2 }, folders: { argNum: 1 } },
      }),
    ).toEqual([])
  })

  it('reads %arg as the substituted argument, not as %a followed by "rg"', () => {
    expect(kinds('%arg files')).toEqual(['argument'])
    expect(raws('%arg files')).toEqual(['%arg'])
  })

  it('still reads %a as a hex float when it is not %arg', () => {
    expect(parseFormatSpecifiers('%a')[0]!.typeClass).toBe('float')
    expect(parseFormatSpecifiers('%args')[0]!.typeClass).toBe('float')
  })
})

describe('comparison', () => {
  it('accepts an exact match', () => {
    expect(compareFormatSpecifiers('You have %lld items', 'Sie haben %lld Artikel')).toEqual([])
  })

  it('reports an object-for-integer swap as an error with specifics', () => {
    const [mismatch] = compareFormatSpecifiers('You have %lld items', 'Sie haben %@ Artikel')
    expect(mismatch).toMatchObject({ kind: 'type', severity: 'error', position: 1 })
    expect(mismatch!.message).toBe('expected %lld at position 1, found %@')
  })

  it('accepts a legitimate reordering via positional specifiers', () => {
    expect(compareFormatSpecifiers('%1$@ sent %2$lld files', '%2$lld Dateien von %1$@')).toEqual([])
  })

  it('catches a positional swap that changes the type at a position', () => {
    const mismatches = compareFormatSpecifiers('%1$@ sent %2$lld', '%1$lld von %2$@')
    expect(mismatches).toHaveLength(2)
    expect(mismatches.map((m) => m.kind)).toEqual(['type', 'type'])
    expect(mismatches[0]!.message).toBe('expected %1$@ at position 1, found %1$lld')
  })

  it('reports a dropped specifier', () => {
    const [mismatch] = compareFormatSpecifiers('%@ has %lld items', 'Hat Artikel')
    expect(mismatch).toMatchObject({ kind: 'missing', severity: 'error', position: 1 })
    expect(mismatch!.message).toMatch(/found nothing/)
  })

  it('reports an invented specifier', () => {
    const mismatches = compareFormatSpecifiers('Hello', 'Hallo %@')
    expect(mismatches).toHaveLength(1)
    expect(mismatches[0]).toMatchObject({ kind: 'extra', severity: 'error', position: 1 })
  })

  it('warns rather than errors on a width-only difference', () => {
    const [mismatch] = compareFormatSpecifiers('%lld items', '%d Artikel')
    expect(mismatch).toMatchObject({ kind: 'width', severity: 'warn' })
    expect(mismatch!.message).toMatch(/same type, different width/)
  })

  it('treats %d and %i as the same', () => {
    expect(compareFormatSpecifiers('%d', '%i')).toEqual([])
  })

  it('ignores literal percents on both sides', () => {
    expect(compareFormatSpecifiers('%lld%% done', '%lld%% erledigt')).toEqual([])
  })

  it('resolves substitutions to their declared specifier', () => {
    const mismatches = compareFormatSpecifiers('%#@files@', '%lld Dateien', {
      sourceSubstitutions: { files: { formatSpecifier: 'lld' } },
    })
    expect(mismatches).toEqual([])
  })

  it('catches a substitution declared as an integer rendered as an object', () => {
    const [mismatch] = compareFormatSpecifiers('%#@files@', '%@ Dateien', {
      sourceSubstitutions: { files: { formatSpecifier: 'lld' } },
    })
    expect(mismatch).toMatchObject({ kind: 'type', severity: 'error' })
  })

  it('stays silent when a substitution type cannot be resolved', () => {
    expect(compareFormatSpecifiers('%#@files@', '%@ Dateien')).toEqual([])
  })

  it('reads %arg as the specifier its substitution declares, when told', () => {
    expect(compareFormatSpecifiers('%arg files', '%@ Dateien')).toEqual([])
    const [mismatch] = compareFormatSpecifiers('%arg files', '%@ Dateien', {
      sourceArgument: 'lld',
      targetArgument: 'lld',
    })
    expect(mismatch).toMatchObject({ kind: 'type', expected: '%arg', found: '%@' })
    expect(
      compareFormatSpecifiers('%arg files', '%lld Dateien', { sourceArgument: 'lld' }),
    ).toEqual([])
  })

  it('names the declared types when the two tokens read the same', () => {
    const files = (formatSpecifier: string) => ({ files: { formatSpecifier } })
    expect(
      compareFormatSpecifiers('%#@files@', '%#@files@', {
        sourceSubstitutions: files('lld'),
        targetSubstitutions: files('@'),
      }),
    ).toEqual([
      expect.objectContaining({
        kind: 'type',
        message: 'expected %#@files@ (%lld) at position 1, found %#@files@ (%@)',
      }),
    ])
    expect(
      compareFormatSpecifiers('%arg files', '%arg Dateien', {
        sourceArgument: 'lld',
        targetArgument: 'd',
      }),
    ).toEqual([
      expect.objectContaining({
        kind: 'width',
        message: 'expected %arg (%lld) at position 1, found %arg (%d) (same type, different width)',
      }),
    ])
    // Different tokens say it already.
    expect(
      compareFormatSpecifiers('%#@files@', '%@ Dateien', { sourceSubstitutions: files('lld') })[0]!
        .message,
    ).toBe('expected %#@files@ at position 1, found %@')
  })

  it('names the declared types when two references differ only harmlessly', () => {
    // A position written out, or a renamed variable, is legal on its own; the
    // message has to name the types, or it points only at that difference.
    const message = (
      source: string,
      target: string,
      sourceSubstitutions: SubstitutionTable,
      targetSubstitutions: SubstitutionTable,
    ): string[] =>
      compareFormatSpecifiers(source, target, { sourceSubstitutions, targetSubstitutions }).map(
        (m) => m.message,
      )
    expect(
      message('%1$#@folders@', '%#@folders@', { folders: { formatSpecifier: 'd' } }, {
        folders: { formatSpecifier: '@' },
      }),
    ).toEqual(['expected %1$#@folders@ (%d) at position 1, found %#@folders@ (%@)'])
    expect(
      message('%#@folders@', '%#@ordner@', { folders: { formatSpecifier: 'd' } }, {
        ordner: { formatSpecifier: '@' },
      }),
    ).toEqual(['expected %#@folders@ (%d) at position 1, found %#@ordner@ (%@)'])
    // The same differences with one type are no problem at all.
    expect(
      message('%1$#@folders@', '%#@folders@', { folders: { formatSpecifier: 'd' } }, {
        folders: { formatSpecifier: 'd' },
      }),
    ).toEqual([])
    expect(
      message('%#@folders@', '%#@ordner@', { folders: { formatSpecifier: 'd' } }, {
        ordner: { formatSpecifier: 'd' },
      }),
    ).toEqual([])
  })

  it('says nothing about strings with no specifiers', () => {
    expect(compareFormatSpecifiers('Hello', 'Hallo')).toEqual([])
  })

  it('tolerates a position repeated on one side', () => {
    expect(compareFormatSpecifiers('%1$@ and %1$@', '%1$@')).toEqual([])
  })
})

describe('a % that is not a format specifier', () => {
  // String(format:) prints an unrecognised conversion as text and reads no
  // argument for it, so every later specifier reads the one before its own.
  // `%lId` -- capital I for l -- is a look-alike typo that crashes.
  it('reads no argument for it, so later specifiers keep their real positions', () => {
    const { specifiers, malformed } = scanFormatSpecifiers('%lId|%@')
    expect(specifiers.map((f) => [f.raw, f.position])).toEqual([['%@', 1]])
    expect(malformed).toEqual([expect.objectContaining({ raw: '%lI', offset: 0, position: 1 })])
    expect(raws('%lId|%@')).toEqual(['%@'])
  })

  it('catches the typo that shifts an object onto an integer', () => {
    expect(compareFormatSpecifiers('%lld items in %@', '%lId Artikel in %@')).toEqual([
      expect.objectContaining({
        kind: 'malformed',
        severity: 'error',
        found: '%lI',
        message: 'found %lI, which is not a format specifier: Foundation drops the % and reads no argument',
      }),
      expect.objectContaining({ kind: 'type', position: 1, expected: '%lld', found: '%@' }),
      expect.objectContaining({ kind: 'missing', position: 2 }),
    ])
  })

  it('catches it wherever it is and whatever the letter', () => {
    const errorsFor = (source: string, target: string) =>
      compareFormatSpecifiers(source, target).filter((m) => m.severity === 'error')
    expect(errorsFor('%lld of %lld', '%lId von %lld').length).toBeGreaterThan(0)
    expect(errorsFor('%@ and %lld', '%I@ und %lld').length).toBeGreaterThan(0)
    expect(
      errorsFor('%1$@ sent %2$lld files', '%1 $@ hat %2 $lld Dateien gesendet').length,
    ).toBeGreaterThan(0)
  })

  it('reports a positional typo as the argument it fails to read', () => {
    expect(compareFormatSpecifiers('%1$lld in %2$@', '%1$lId in %2$@')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%1$lI', position: 1 }),
      expect.objectContaining({ kind: 'missing', position: 1 }),
    ])
  })

  it('reports the same slip once', () => {
    const malformed = compareFormatSpecifiers('%lld', '%lld %k %k').filter(
      (m) => m.kind === 'malformed',
    )
    expect(malformed).toHaveLength(1)
  })

  it('accepts flags and length in any order, as Foundation does', () => {
    // `%ll d` and `%ll-5d` both format an Int64 correctly at runtime.
    expect(parseFormatSpecifiers('%ll d')[0]).toMatchObject({ typeClass: 'integer', width: 'longlong' })
    expect(compareFormatSpecifiers('%lld items', '%ll d Artikel')).toEqual([])
    expect(compareFormatSpecifiers('%lld', '%ll-5d')).toEqual([])
    expect(compareFormatSpecifiers('%lld', '%l l d')).toEqual([])
  })

  it('reports a % at the end of a formatted string, which Foundation drops', () => {
    // "Akku bei %lld%" shows "Akku bei 42", the same loss as `%)` mid-string.
    expect(compareFormatSpecifiers('Battery at %lld%%', 'Akku bei %lld%')).toEqual([
      expect.objectContaining({
        kind: 'malformed',
        severity: 'error',
        found: '%',
        message: 'found %, which is not a format specifier: Foundation drops the % and reads no argument',
      }),
    ])
    expect(compareFormatSpecifiers('Battery at %lld%%', 'Batterie à %lld %')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%', position: 2 }),
    ])
    // So does one that runs out of string before its conversion.
    expect(compareFormatSpecifiers('%lld%% done.', '%lld%.')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%.' }),
    ])
    expect(compareFormatSpecifiers('%lld%%', '%lld %5')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%5' }),
    ])
    expect(compareFormatSpecifiers('%lld%% done.', '%lld%.')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%.' }),
    ])
    expect(compareFormatSpecifiers('%lld', '%lld %1$')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%1$', position: 1 }),
    ])
    // A string nothing formats shows it, and a slip the source makes is its own.
    expect(compareFormatSpecifiers('Up to 50% off', 'Bis zu 50%')).toEqual([])
    expect(compareFormatSpecifiers('Battery at %lld%', 'Akku bei %lld%')).toEqual([])
  })

  it('does not report a slip the source makes too', () => {
    expect(compareFormatSpecifiers('%lld: 100% Bio', '%lld: 100% Bio')).toEqual([])
  })

  it('leaves a stray % alone in a string with no arguments', () => {
    // Nothing formats a string that has no specifiers, so the % shows as is.
    expect(compareFormatSpecifiers('Discount', '50 % Rabatt')).toEqual([])
    expect(compareFormatSpecifiers('Sale', 'Soldes : 50 % maintenant')).toEqual([])
  })

  it('counts %P as reading an argument, as Foundation does', () => {
    expect(parseFormatSpecifiers('%P %@').map((f) => f.position)).toEqual([1, 2])
  })

  it("reads no argument for a ' flag or a Z length, which Foundation does not know", () => {
    // String(format: "%'d|%lld", n, n) prints "'d|1234567", and "%Zd|%lld"
    // prints "Zd|1234567": both are glibc's, and Foundation shows them as
    // text. So the %@ after `%'lld` reads the Int and crashes.
    expect(compareFormatSpecifiers('%lld steps by %@', "%'lld Schritte von %@")).toEqual([
      expect.objectContaining({ kind: 'malformed', found: "%'" }),
      expect.objectContaining({ kind: 'type', position: 1, expected: '%lld', found: '%@' }),
      expect.objectContaining({ kind: 'missing', position: 2 }),
    ])
    expect(compareFormatSpecifiers('%lld steps by %@', '%Zd Schritte von %@')).toEqual([
      expect.objectContaining({ kind: 'malformed', found: '%Z' }),
      expect.objectContaining({ kind: 'type', position: 1, expected: '%lld', found: '%@' }),
      expect.objectContaining({ kind: 'missing', position: 2 }),
    ])
    expect(scanFormatSpecifiers("%10'd|%1$'d|%-'d").malformed.map((m) => m.raw)).toEqual([
      "%10'",
      "%1$'",
      "%-'",
    ])
  })
})

describe('a literal percent sign in a string nothing formats', () => {
  // Xcode keeps `Up to 50% off` unescaped when it has no interpolation, and
  // nothing formats it, so `% o` there is prose -- not an octal integer with
  // the space flag. Translations of it display exactly as typed.
  it('does not read `50% off` as a specifier', () => {
    for (const value of [
      'Up to 50% off',
      '100% complete',
      'Save 50% today',
      "Économisez 50 % aujourd'hui",
      'Save 50%, today',
      '(50%)',
    ]) {
      expect(parseFormatSpecifiers(value, { literalPercents: true }), value).toEqual([])
    }
    // The skip starts just after the `%`, so a real specifier behind it counts.
    expect(raws('Up to 50% off').length).toBe(1)
    expect(
      parseFormatSpecifiers('%1$@ is 50% off', { literalPercents: true }).map((f) => f.raw),
    ).toEqual(['%1$@'])
  })

  it('tells a string that gets formatted from one that does not', () => {
    expect(isFormatString('Up to 50% off')).toBe(false)
    expect(isFormatString('discount %')).toBe(false)
    expect(isFormatString('Hello')).toBe(false)
    expect(isFormatString('%lld%% complete')).toBe(true)
    expect(isFormatString('100%% sure')).toBe(true)
    expect(isFormatString('Hello %@')).toBe(true)
    expect(isFormatString('%1$ d')).toBe(true)
  })

  it('accepts translations that move or drop the percent sign', () => {
    expect(compareFormatSpecifiers('Up to 50% off', 'Скидка до 50%')).toEqual([])
    expect(compareFormatSpecifiers('Save 50% today', 'Heute 50% sparen')).toEqual([])
    expect(compareFormatSpecifiers('Save 50% today', "Économisez 50 % aujourd'hui")).toEqual([])
    expect(compareFormatSpecifiers('100% complete', 'Zu 100 % abgeschlossen')).toEqual([])
    expect(compareFormatSpecifiers('Save 50%, today only', 'Только сегодня скидка 50%')).toEqual(
      [],
    )
  })

  it('accepts Turkish, which joins a suffix to the number with an apostrophe', () => {
    // Shown exactly as written: nothing formats these strings.
    expect(compareFormatSpecifiers('More than 10% faster', "%10'dan daha hızlı")).toEqual([])
    expect(compareFormatSpecifiers('A 50% discount', "%50'lik indirim")).toEqual([])
    expect(compareFormatSpecifiers('Up to 70% off', "%70'e varan indirim")).toEqual([])
    expect(compareFormatSpecifiers('Half (50%) of it', "Bunun %50'si")).toEqual([])
  })

  it('accepts German, which runs the % into a suffix', () => {
    // Duden spells it `50%ig`; nothing formats the string, so it shows as is.
    expect(compareFormatSpecifiers('Up to 50% off', 'Bis zu 50%iger Rabatt')).toEqual([])
    expect(compareFormatSpecifiers('100% secure', '100%ige Sicherheit')).toEqual([])
    expect(compareFormatSpecifiers('Fully secure', '100%ig sicher')).toEqual([])
    expect(compareFormatSpecifiers('Up to 50% off', 'Hasta 50%de descuento')).toEqual([])
    // The hyphenated spelling scans as `%-i`; Foundation shows it as typed too.
    expect(compareFormatSpecifiers('100% secure', '100%-ig sicher')).toEqual([])
    expect(compareFormatSpecifiers('Up to 50% off', 'Bis zu 50%-iger Rabatt')).toEqual([])
  })

  it('still reports a real specifier a translation invents', () => {
    expect(compareFormatSpecifiers('Up to 50% off', 'Bis zu %@ Rabatt')).toEqual([
      expect.objectContaining({ kind: 'extra', position: 1, found: '%@' }),
    ])
    // A placeholder, not a suffix: it has a length, a position, or no word after it.
    for (const [target, found] of [
      ['%@s Rabatt', '%@'],
      ['%lldx Rabatt', '%lld'],
      ['%1$dx Rabatt', '%1$d'],
      ['%d Rabatt', '%d'],
      ['Rabatt: %d', '%d'],
      ['%-5dx Rabatt', '%-5d'],
    ]) {
      expect(compareFormatSpecifiers('Discount', target!), target).toEqual([
        expect.objectContaining({ kind: 'extra', position: 1, found }),
      ])
    }
    // Chinese, Japanese, Korean and Russian run a placeholder straight into
    // the next word, and Foundation shows these with the raw `%d`.
    for (const [source, target, found] of [
      ['Files', '%d个文件', '%d'],
      ['Items', '%d件のアイテム', '%d'],
      ['Items', '%d개 항목', '%d'],
      ['Items', '%dшт.', '%d'],
      ['Shared', '%s的共享', '%s'],
    ]) {
      expect(compareFormatSpecifiers(source!, target!), target).toEqual([
        expect.objectContaining({ kind: 'extra', position: 1, found }),
      ])
    }
  })

  it('still reads a % run into a word as an argument in a string that is formatted', () => {
    expect(compareFormatSpecifiers('%lld%% off', '%lld %ige Ermäßigung')).toEqual([
      expect.objectContaining({ kind: 'extra', position: 2, found: '%i' }),
    ])
    // And whether the source is formatted is still read strictly: `%dh %dm`
    // is a duration with two arguments, not prose.
    expect(isFormatString('%dh %dm')).toBe(true)
  })

  it('still reads `% d` as an argument in a string that is formatted', () => {
    // String(format: "%lld % de descuento", 50) reads an argument nobody passed.
    expect(compareFormatSpecifiers('%lld%% off', '%lld % de descuento')).toEqual([
      expect.objectContaining({ kind: 'extra', position: 2, found: '% d' }),
    ])
    expect(compareFormatSpecifiers('%lld%% off', '%lld %% de descuento')).toEqual([])
    expect(compareFormatSpecifiers('100%% sure', '100 % sicher')).toEqual([
      expect.objectContaining({ kind: 'extra', position: 1, found: '% s' }),
    ])
  })

  it('lets the caller say the string is formatted when the source cannot', () => {
    // A plural `one` branch that names no argument is still formatted.
    expect(compareFormatSpecifiers('One file', 'Eine Datei, 100 % sicher')).toEqual([])
    expect(
      compareFormatSpecifiers('One file', 'Eine Datei, 100 % sicher', { formatted: true }),
    ).toEqual([expect.objectContaining({ kind: 'extra', position: 1, found: '% s' })])
  })
})

describe('* width and precision', () => {
  // A `*` reads its own int argument before the value, so `%*d` takes two.
  // Dropping it shifts every later argument by one, which is a crash when the
  // next one is `%@`.
  it('gives each * its own position, ahead of the value it pads', () => {
    const parsed = parseFormatSpecifiers('%*d %@')
    expect(parsed.map((f) => f.position)).toEqual([2, 3])
    expect(parsed[0]!.stars).toEqual([{ role: 'width', position: 1 }])
  })

  it('reads width, then precision, then the value', () => {
    const [spec] = parseFormatSpecifiers('%*.*f')
    expect(spec).toMatchObject({
      position: 3,
      typeClass: 'float',
      stars: [
        { role: 'width', position: 1 },
        { role: 'precision', position: 2 },
      ],
    })
  })

  it('reads a positional * as an argument, not as an unknown conversion', () => {
    expect(parseFormatSpecifiers('[%1$*2$d]')).toEqual([
      expect.objectContaining({
        raw: '%1$*2$d',
        position: 1,
        conversion: 'd',
        typeClass: 'integer',
        stars: [{ role: 'width', position: 2 }],
      }),
    ])
    expect(parseFormatSpecifiers('%1$.*2$f')[0]).toMatchObject({
      raw: '%1$.*2$f',
      typeClass: 'float',
      stars: [{ role: 'precision', position: 2 }],
    })
  })

  it('catches a translation that drops the *', () => {
    expect(compareFormatSpecifiers('%*d|%@', '%d|%@')).toEqual([
      expect.objectContaining({ kind: 'type', position: 2, expected: '%*d', found: '%@' }),
      expect.objectContaining({ kind: 'missing', position: 3 }),
    ])
    expect(compareFormatSpecifiers('%.*f km, %@', '%f km, %@').length).toBeGreaterThan(0)
  })

  it('catches a positional * whose value changes type', () => {
    expect(compareFormatSpecifiers('[%1$*2$d]', '[%1$*2$@]')).toEqual([
      expect.objectContaining({ kind: 'type', position: 1 }),
    ])
    expect(compareFormatSpecifiers('[%1$*2$d]', '[%1$@]')).toEqual([
      expect.objectContaining({ kind: 'type', position: 1 }),
      expect.objectContaining({ kind: 'missing', position: 2 }),
    ])
  })

  it('names the * when it is the argument in question', () => {
    const [mismatch] = compareFormatSpecifiers('%*d', '%@ %d')
    expect(mismatch!.message).toBe('expected the * width of %*d at position 1, found %@')
  })

  it('accepts the same layout however it is spelled', () => {
    expect(compareFormatSpecifiers('%*d', '%*d')).toEqual([])
    expect(compareFormatSpecifiers('%*.*f', '%*.*f')).toEqual([])
    expect(compareFormatSpecifiers('%1$*2$d', '%1$*2$d')).toEqual([])
    // Writing the width out as its own argument reads the same arguments.
    expect(compareFormatSpecifiers('%*d', '%d %d')).toEqual([])
    // Both arguments are ints, so swapping which is the width is not a crash.
    expect(compareFormatSpecifiers('%1$*2$d', '%2$*1$d')).toEqual([])
  })
})

describe('a position used more than once', () => {
  // String(format:) crashes whichever occurrence has the wrong type, so the
  // check must not depend on where in the sentence the translator put it.
  it('catches a wrong type on an earlier occurrence, not just the last', () => {
    const mismatches = compareFormatSpecifiers(
      '%1$lld files (%1$lld total)',
      '%1$@ Dateien (%1$lld insgesamt)',
    )
    expect(mismatches).toHaveLength(1)
    expect(mismatches[0]).toMatchObject({
      kind: 'type',
      severity: 'error',
      position: 1,
      expected: '%1$lld',
      found: '%1$@',
    })
  })

  it('catches it whichever order the occurrences are in', () => {
    const mismatches = compareFormatSpecifiers(
      '%1$lld files (%1$lld total)',
      '%1$lld Dateien (%1$@ insgesamt)',
    )
    expect(mismatches).toHaveLength(1)
    expect(mismatches[0]).toMatchObject({ kind: 'type', position: 1, found: '%1$@' })
  })

  it('catches a repeat that only the translation adds', () => {
    expect(compareFormatSpecifiers('%lld files', '%1$@ Dateien (%1$lld insgesamt)')).toEqual([
      expect.objectContaining({ kind: 'type', position: 1, found: '%1$@' }),
    ])
    expect(compareFormatSpecifiers('%lld files', '%1$lld Dateien (%1$@ insgesamt)')).toEqual([
      expect.objectContaining({ kind: 'type', position: 1, found: '%1$@' }),
    ])
  })

  it('warns on a width change in any occurrence', () => {
    expect(compareFormatSpecifiers('%1$lld x %1$lld', '%1$d x %1$lld')).toEqual([
      expect.objectContaining({ kind: 'width', severity: 'warn', found: '%1$d' }),
    ])
    expect(compareFormatSpecifiers('%1$lld x', '%1$lld y %1$ld')).toEqual([
      expect.objectContaining({ kind: 'width', severity: 'warn', found: '%1$ld' }),
    ])
  })

  it('reports a type error rather than a width warning when a position has both', () => {
    const mismatches = compareFormatSpecifiers('%1$lld', '%1$d und %1$@')
    expect(mismatches).toEqual([expect.objectContaining({ kind: 'type', found: '%1$@' })])
  })

  it('reports the same wrong specifier once, however often it repeats', () => {
    expect(compareFormatSpecifiers('%1$lld a %1$lld', '%1$@ a %1$@')).toHaveLength(1)
  })

  it('does not blame the translation for a source that conflicts with itself', () => {
    // A source using two types for one position is a bug in the source; this
    // rule runs once per language and would report it N times.
    expect(compareFormatSpecifiers('%1$@ and %1$lld', '%1$@ and %1$lld')).toEqual([])
    expect(compareFormatSpecifiers('%1$@ and %1$lld', '%1$@')).toEqual([])
  })

  it('catches a substitution position that a translation repeats as an object', () => {
    const mismatches = compareFormatSpecifiers('%1$#@files@', '%1$#@files@ (%1$@)', {
      sourceSubstitutions: { files: { formatSpecifier: 'lld' } },
      targetSubstitutions: { files: { formatSpecifier: 'lld' } },
    })
    expect(mismatches).toEqual([expect.objectContaining({ kind: 'type', found: '%1$@' })])
  })
})

describe('width on floating conversions', () => {
  // Swift extracts an interpolated Double as `%lf`, and C makes `l` a no-op on
  // a/e/f/g -- `%lf` and `%.2f` read the same double and print the same text.
  it('does not warn when a translation writes %lf as %f or %.2f', () => {
    expect(compareFormatSpecifiers('Total: %lf', 'Gesamt: %.2f')).toEqual([])
    expect(compareFormatSpecifiers('%lf', '%f')).toEqual([])
    expect(compareFormatSpecifiers('%le', '%E')).toEqual([])
    expect(compareFormatSpecifiers('%lg', '%g')).toEqual([])
    expect(compareFormatSpecifiers('%la', '%a')).toEqual([])
    expect(compareFormatSpecifiers('%f', '%lg')).toEqual([])
    expect(compareFormatSpecifiers('%1$lf and %2$lld', '%2$lld und %1$.1f')).toEqual([])
  })

  it('treats a substitution declared as lf like any other %lf', () => {
    const mismatches = compareFormatSpecifiers('%#@d@', '%.1f km', {
      sourceSubstitutions: { d: { formatSpecifier: 'lf' } },
    })
    expect(mismatches).toEqual([])
  })

  it('keeps the raw text and length so messages still quote %lf', () => {
    expect(parseFormatSpecifiers('%lf')[0]).toMatchObject({
      raw: '%lf',
      length: 'l',
      width: 'default',
    })
  })

  it('still warns on widths that do change the argument', () => {
    // long double, wide string and 64-bit integer are all real size changes.
    for (const [source, target] of [
      ['%Lf', '%f'],
      ['%ls', '%s'],
      ['%lld', '%d'],
      ['%ld', '%d'],
    ] as const) {
      const mismatches = compareFormatSpecifiers(source, target)
      expect(mismatches, `${source} vs ${target}`).toHaveLength(1)
      expect(mismatches[0]).toMatchObject({ kind: 'width', severity: 'warn' })
    }
  })

  it('still errors when a double becomes an integer', () => {
    expect(compareFormatSpecifiers('%lf', '%lld')[0]).toMatchObject({
      kind: 'type',
      severity: 'error',
    })
  })
})

describe('through the whole check', () => {
  it('blocks a repeated position whose first occurrence has the wrong type', () => {
    // Xcode writes `%lld files` with no `en` localization; the key is the source.
    const issues = formatIssues({
      '%lld files': { localizations: { de: unit('%1$@ Dateien (%1$lld insgesamt)') } },
    })
    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'error',
        key: '%lld files',
        language: 'de',
        message: 'de: expected %lld at position 1, found %1$@',
      }),
    ])
  })

  it('blocks a look-alike typo in a conversion', () => {
    const issues = formatIssues({
      '%lld items in %@': { localizations: { de: unit('%lId Artikel in %@') } },
    })
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.every((issue) => issue.severity === 'error')).toBe(true)
    expect(issues[0]!.message).toBe(
      'de: found %lI, which is not a format specifier: Foundation drops the % and reads no argument',
    )
  })

  it("blocks a ' that Foundation shows as text, and passes Turkish prose that has one", () => {
    const issues = formatIssues({
      '%lld steps by %@': { localizations: { de: unit("%'lld Schritte von %@") } },
      'More than 10% faster': { localizations: { tr: unit("%10'dan daha hızlı") } },
      'A 50% discount': { localizations: { tr: unit("%50'lik indirim") } },
    })
    expect(issues.map((issue) => [issue.key, issue.severity, issue.message])).toEqual([
      ['%lld steps by %@', 'error', expect.stringMatching(/^de: found %', which is not a format specifier/)],
      ['%lld steps by %@', 'error', 'de: expected %lld at position 1, found %@'],
      ['%lld steps by %@', 'error', 'de: expected %@ at position 2, found nothing'],
    ])
  })

  it('blocks a %% written back as a lone % at the end, which Foundation drops', () => {
    const issues = formatIssues({
      'Battery at %lld%%': {
        localizations: {
          de: unit('Akku bei %lld%'),
          fr: unit('Batterie à %lld %'),
          es: unit('Batería al %lld%)'),
          it: unit('Batteria al %lld%%'),
        },
      },
    })
    expect(issues.map((issue) => `${issue.severity} ${issue.message}`)).toEqual([
      'error de: found %, which is not a format specifier: Foundation drops the % and reads no argument',
      'error es: found %), which is not a format specifier: Foundation drops the % and reads no argument',
      'error fr: found %, which is not a format specifier: Foundation drops the % and reads no argument',
    ])
  })

  it('passes translations of a string with a literal percent sign', () => {
    const issues = formatIssues({
      // Xcode writes the key unescaped and adds no `en` localization.
      'Up to 50% off': {
        localizations: { de: unit('Bis zu 50 % Rabatt'), ru: unit('Скидка до 50%') },
      },
      'Save 50% now': { localizations: { de: unit('Jetzt 50%ige Ersparnis') } },
      'Fully secure': { localizations: { de: unit('100%ig sicher') } },
      sale_banner: {
        localizations: {
          en: unit('Save 50% today'),
          fr: unit("Économisez 50 % aujourd'hui"),
          de: unit('Heute 50% sparen'),
        },
      },
    })
    expect(issues).toEqual([])
  })

  it('passes them in a legacy .strings table too', () => {
    const catalogs = assembleLegacyCatalogs([
      {
        path: 'App/en.lproj/Localizable.strings',
        buffer: Buffer.from('"promo" = "Save 50% today";\n"Up to 50% off" = "Up to 50% off";\n'),
      },
      {
        path: 'App/de.lproj/Localizable.strings',
        buffer: Buffer.from('"promo" = "Heute 50% sparen";\n"Up to 50% off" = "Bis zu 50%";\n'),
      },
    ])
    const { issues } = analyze(catalogs, defaultConfig())
    expect(issues.filter((issue) => issue.class === 'formatSpecifier')).toEqual([])
  })

  it('still reads `% s` in a plural branch of a formatted string as an argument', () => {
    // `one` names no argument, but it is formatted with the count all the same.
    const plural = (one: string, other: string) => ({
      variations: { plural: { one: unit(one), other: unit(other) } },
    })
    const issues = formatIssues({
      files: {
        localizations: {
          en: plural('One file', '%lld files'),
          de: plural('Eine Datei, 100 % sicher', '%lld Dateien'),
        },
      },
    })
    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'error',
        message: expect.stringMatching(/^de \[plural\.one\]: .*% s/),
      }),
    ])
  })

  describe('fingerprint', () => {
    // The ratchet compares issues of one class on one key and language by
    // this, so it has to tell them apart and must not move with the JSON.
    const plural = (one: string, other: string) => ({
      variations: { plural: { one: unit(one), other: unit(other) } },
    })
    const strings = (de: unknown) => ({
      files: { localizations: { en: plural('%lld file', '%lld files'), de } },
    })
    const fingerprints = (de: unknown, indent?: number) =>
      analyze(
        [
          parseXcstrings(
            'App/L.xcstrings',
            JSON.stringify({ sourceLanguage: 'en', strings: strings(de) }, null, indent),
          ),
        ],
        defaultConfig(),
      )
        .issues.filter((issue) => issue.class === 'formatSpecifier')
        .map((issue) => issue.fingerprint)

    it('tells apart the branch, the argument and the kind of break', () => {
      const prints = fingerprints(plural('%d Datei', '%@ Dateien %@'))
      expect([...prints].sort()).toEqual([
        JSON.stringify(['plural.one', 1, 'width']),
        JSON.stringify(['plural.other', 1, 'type']),
        JSON.stringify(['plural.other', 2, 'extra']),
      ])
    })

    it('stays the same when the entry moves to other lines', () => {
      const de = plural('%d Datei', '%@ Dateien')
      expect(fingerprints(de, 2)).toEqual(fingerprints(de))
    })

    it('stays the same when the wrong spelling at an argument changes', () => {
      expect(fingerprints(plural('%lld Datei', '%s Dateien'))).toEqual(
        fingerprints(plural('%lld Datei', '%@ Dateien')),
      )
    })

    it('names the root of a plain string with an empty label', () => {
      const issues = formatIssues({ k: { localizations: { en: unit('%lld'), de: unit('%@') } } })
      expect(issues.map((issue) => issue.fingerprint)).toEqual([JSON.stringify(['', 1, 'type'])])
    })
  })

  it('blocks a translation that drops a * width', () => {
    const issues = formatIssues({
      padded: { localizations: { en: unit('%*d|%@'), de: unit('%d|%@') } },
    })
    expect(issues.map((issue) => [issue.severity, issue.message])).toEqual([
      ['error', 'de: expected %*d at position 2, found %@'],
      ['error', 'de: expected %@ at position 3, found nothing'],
    ])
  })
})
