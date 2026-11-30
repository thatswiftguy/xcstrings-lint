import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig, parseConfig } from '../src/core/config.js'
import {
  assembleLegacyCatalogs,
  decodeTextFile,
  legacyFileInfo,
  parseStringsFile,
  parseStringsdictFile,
} from '../src/core/parse/strings.js'
import { collectLeaves, leafShape } from '../src/core/parse/value-node.js'
import { CatalogParseError } from '../src/core/types.js'
import { fixturePath } from './helpers.js'

const read = (...parts: string[]) => readFileSync(fixturePath(...parts))

const legacyFile = (...parts: string[]) => ({
  path: `App/${parts.join('/')}`,
  buffer: read('legacy', ...parts),
})

describe('encoding detection', () => {
  it('reads UTF-16LE with a BOM', () => {
    const text = decodeTextFile(read('legacy', 'de.lproj', 'Localizable.strings'))
    expect(text).toContain('"greeting" = "Hallo";')
    // A UTF-8 read of this file would leave interleaved NULs behind.
    expect(text).not.toContain(String.fromCharCode(0))
  })

  it('reads UTF-16BE with no BOM', () => {
    expect(decodeTextFile(read('legacy', 'de.lproj', 'NoBom.strings'))).toContain('"Hallo"')
  })

  it('reads plain UTF-8', () => {
    expect(decodeTextFile(read('legacy', 'en.lproj', 'Localizable.strings'))).toContain('"Hello"')
  })

  it('strips a UTF-8 BOM', () => {
    expect(decodeTextFile(Buffer.from('\ufeff"a" = "b";', 'utf8'))).toBe('"a" = "b";')
  })

  it('does not mistake a short ASCII file for UTF-16', () => {
    expect(decodeTextFile(Buffer.from('"a" = "b";', 'utf8'))).toBe('"a" = "b";')
  })
})

describe('.strings parsing', () => {
  const entries = parseStringsFile(
    'App/en.lproj/Localizable.strings',
    read('legacy', 'en.lproj', 'Localizable.strings'),
  )
  const byKey = (key: string) => entries.find((e) => e.key === key)

  it('reads every entry', () => {
    expect(entries.map((e) => e.key)).toEqual([
      'greeting',
      'farewell',
      'quoted',
      'escaped',
      'unicode',
      'count',
      'self_valued',
      'bare_key',
    ])
  })

  it('unescapes quotes, tabs, newlines and \\U escapes', () => {
    expect(byKey('quoted')!.value).toBe('She said "hi"')
    expect(byKey('escaped')!.value).toBe('Tab\there and a newline\nhere')
    expect(byKey('unicode')!.value).toBe('Café')
  })

  it('treats "key"; as key-equals-value', () => {
    expect(byKey('self_valued')!.value).toBe('self_valued')
  })

  it('accepts a bare identifier key', () => {
    expect(byKey('bare_key')!.value).toBe('Bare identifier key')
  })

  it('attaches the preceding comment in either style', () => {
    expect(byKey('greeting')!.comment).toBe('Greeting on the home screen')
    expect(byKey('farewell')!.comment).toBe('Shown when leaving')
    expect(byKey('quoted')!.comment).toBeUndefined()
  })

  it('gives each key its own line', () => {
    expect(byKey('greeting')!.loc.line).toBe(2)
    expect(byKey('farewell')!.loc.line).toBe(5)
    expect(byKey('greeting')!.loc.file).toBe('App/en.lproj/Localizable.strings')
  })

  it('reports a missing semicolon with a line, not a stack trace', () => {
    let thrown: unknown
    try {
      parseStringsFile('App/en.lproj/Broken.strings', read('legacy', 'en.lproj', 'Broken.strings'))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CatalogParseError)
    expect((thrown as CatalogParseError).message).toMatch(
      /expected ";" after the value for "broken"/,
    )
    expect((thrown as CatalogParseError).line).toBe(3)
  })
})

describe('the ";" terminator', () => {
  const strings = (text: string) => parseStringsFile('App/de.lproj/L.strings', Buffer.from(text))
  const thrown = (text: string): CatalogParseError => {
    try {
      strings(text)
    } catch (error) {
      return error as CatalogParseError
    }
    throw new Error('expected a parse error')
  }

  // CoreFoundation rejects the whole table when any entry lacks its `;`, the
  // last one included, so every key in that language falls back at runtime.
  it('is required on the last entry too', () => {
    const error = thrown('"a" = "Eins";\n"b" = "Zwei"\n')
    expect(error).toBeInstanceOf(CatalogParseError)
    expect(error.message).toMatch(/expected ";" after the value for "b"/)
    // On the entry that is missing it, not past the end of the file.
    expect(error.line).toBe(2)
  })

  it('is required at end of file with no trailing newline', () => {
    expect(thrown('"a" = "Eins";\n"b" = "Zwei"').line).toBe(2)
  })

  it('is required after the "key" shorthand and a bare word', () => {
    expect(thrown('"a" = "Eins";\n"b"\n').message).toMatch(/after the value for "b"/)
    expect(thrown('a = b').message).toMatch(/after the value for "a"/)
  })

  it('is not satisfied by a trailing comment', () => {
    expect(thrown('"a" = "Eins" // note\n').line).toBe(1)
  })

  it('still accepts empty and comment-only files and a comment after the last entry', () => {
    expect(strings('')).toEqual([])
    expect(strings('/* only a comment */\n')).toEqual([])
    expect(strings('"a" = "Eins"; // c\n/* end */\n').map((e) => e.value)).toEqual(['Eins'])
  })
})

describe('CoreFoundation grammar', () => {
  // Every expected value here is what `plutil -convert json` prints for the
  // same input: the linter has to read what the device reads.
  const one = (text: string) => {
    const entries = parseStringsFile('App/de.lproj/L.strings', Buffer.from(text))
    expect(entries).toHaveLength(1)
    return entries[0]!
  }
  const rejects = (text: string) =>
    expect(() => parseStringsFile('App/de.lproj/L.strings', Buffer.from(text))).toThrow(
      CatalogParseError,
    )
  const bs = '\\'

  it('reads up to three octal digits as one character', () => {
    expect(one(String.raw`"k" = "\045d \012 \0 x \01 \12345 \0451";`).value).toBe(
      '%d \n \0 x \x01 S45 %1',
    )
  })

  it('decodes octal bytes above 0x7F as NeXTSTEP, the way CF does', () => {
    expect(one(String.raw`"k" = "\351\200\274";`).value).toBe('Ø …')
    // CF keeps only the low byte of an overflowing escape.
    expect(one(String.raw`"k" = "\400\600";`).value).toBe('\0 ')
    // Unassigned in NeXTSTEP: CF refuses the whole file.
    rejects(String.raw`"k" = "\376";`)
    rejects(String.raw`"k" = "\377";`)
  })

  it('reads one to four hex digits after \\U and rejects none', () => {
    expect(one(String.raw`"k" = "\U41 \U00e9a \U1F600";`).value).toBe('A éa ὠ0')
    rejects(String.raw`"k" = "\Uxyz";`)
  })

  it('has no lowercase \\u escape', () => {
    expect(one(`"k" = "${bs}u0041";`).value).toBe('u0041')
  })

  it('maps \\a \\b \\f \\v to control characters and anything else to itself', () => {
    expect(one(String.raw`"k" = "\a\b\f\v\e\q";`).value).toBe('\x07\b\f\veq')
    expect(one(`"k" = "a${bs}\nb";`).value).toBe('a\nb')
  })

  it('accepts single-quoted strings', () => {
    expect(one(`"k" = 'single "q"';`).value).toBe('single "q"')
  })

  it('reads bare words with CF character set', () => {
    expect(one('url = http://x.y/z;')).toMatchObject({ key: 'url', value: 'http://x.y/z' })
    expect(one('a:b = "x";').key).toBe('a:b')
    expect(one('k = a//b;').value).toBe('a//b')
    expect(one('k$ = a-b.c_d;').value).toBe('a-b.c_d')
    rejects('a@b = "x";')
    rejects('k = a+b;')
  })

  it('reads a table written as an old-style dictionary in braces', () => {
    // NSDictionary's description and OpenStep tools write this. `plutil -lint`
    // says OK, Bundle.localizedString returns "Hallo", and Xcode's
    // copyStrings --validate builds it; it used to stop every run with exit 2.
    const entries = parseStringsFile(
      'App/de.lproj/L.strings',
      Buffer.from('{\n    "greeting" = "Hallo";\n    "bye" = "Tschüss";\n}\n'),
    )
    expect(entries.map((e) => [e.key, e.value, e.loc.line])).toEqual([
      ['greeting', 'Hallo', 2],
      ['bye', 'Tschüss', 3],
    ])
    // Each of these is what `plutil -convert json` prints for the same input.
    const values = (text: string) =>
      parseStringsFile('App/de.lproj/L.strings', Buffer.from(text)).map((e) => [e.key, e.value])
    expect(values('{ "greeting" = "Hallo"; "bye" = "Tschüss"; }')).toEqual([
      ['greeting', 'Hallo'],
      ['bye', 'Tschüss'],
    ])
    expect(values('{ "a"; }')).toEqual([['a', 'a']])
    expect(values('/* c */ { a = b; } // c')).toEqual([['a', 'b']])
    expect(values('// c\n{ /* note */ "a" = "}"; // x\n }\n/* end */\n')).toEqual([['a', '}']])
    expect(values('{ "{" = b; c = "d"; }')).toEqual([
      ['{', 'b'],
      ['c', 'd'],
    ])
    expect(values('{}')).toEqual([])
    expect(values('{ /* nothing yet */ }')).toEqual([])
    expect(values('﻿{ "a" = "b"; }')).toEqual([['a', 'b']])
  })

  it('still refuses what CoreFoundation refuses around the braces', () => {
    // plutil: "Unexpected character { at line 1" for each of these: the ";"
    // is required inside braces too, and nothing but comments may follow.
    for (const text of [
      '{ "a" = "b" }',
      '{ "a" = "b"; } junk',
      '{ "a" = "b"; };',
      '{ "a" = "b"; } { "c" = "d"; }',
      '{ "a" = "b"; } }',
      '{ "a" = "b";',
      '{ "a" = "b"; @ }',
    ]) {
      rejects(text)
    }
    // plutil: "No XML content found"
    rejects('{')
    expect(() =>
      parseStringsFile('App/de.lproj/L.strings', Buffer.from('{ "a" = "b";\n"c" = "d";\n')),
    ).toThrow(/the "\{" that opens the table is never closed at line 1, column 1/)
    expect(() =>
      parseStringsFile('App/de.lproj/L.strings', Buffer.from('{ "a" = "b"; }\njunk\n')),
    ).toThrow(/unexpected text after the closing "\}" at line 2, column 1/)
  })

  it('checks a table in braces like any other', () => {
    const tables = (de: string) =>
      analyze(
        assembleLegacyCatalogs([
          { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"a" = "A";\n"b" = "%@ B";\n') },
          { path: 'App/de.lproj/L.strings', buffer: Buffer.from(de) },
        ]),
        defaultConfig(),
      )
    expect(tables('{ "a" = "Ah"; "b" = "%@ Bh"; }').issues).toEqual([])
    expect(tables('{ "a" = "Ah"; }').issues.map((i) => [i.class, i.key, i.language])).toEqual([
      ['missing', 'b', 'de'],
    ])
  })

  it('sees the specifier the device sees', () => {
    const tables = (de: string) =>
      assembleLegacyCatalogs([
        { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"files" = "%@ files";\n') },
        { path: 'App/de.lproj/L.strings', buffer: Buffer.from(`"files" = "${de}";\n`) },
      ])
    const specifierIssues = (de: string) =>
      analyze(tables(de), defaultConfig()).issues.filter((i) => i.class === 'formatSpecifier')

    // `\045@` is `%@` on the device: no mismatch.
    expect(specifierIssues(String.raw`\045@ Dateien`)).toEqual([])
    // A lowercase-u escape is not an escape: the device shows `u0025@`.
    expect(specifierIssues(`${bs}u0025@ Dateien`).map((i) => i.message)).toEqual([
      'de: expected %@ at position 1, found nothing',
    ])
  })
})

describe('.stringsdict parsing', () => {
  const entries = parseStringsdictFile(
    'App/en.lproj/Localizable.stringsdict',
    read('legacy', 'en.lproj', 'Localizable.stringsdict'),
  )

  it('reads each top-level key', () => {
    expect(entries.map((e) => e.key)).toEqual(['file_count', 'entity_escapes'])
  })

  it('maps a substitution onto the same shape a String Catalog uses', () => {
    const files = entries[0]!.localization.substitutions!.files!
    expect(entries[0]!.localization.unit!.value).toBe('%#@files@')
    expect(files.formatSpecifier).toBe('lld')
    expect(collectLeaves(files).map((l) => l.unit.value)).toEqual(['%lld file', '%lld files'])
  })

  it('decodes XML entities', () => {
    const n = entries[1]!.localization.substitutions!.n!
    expect(collectLeaves(n)[0]!.unit.value).toBe('%lld & more <here>')
  })

  it('gives each key a real line', () => {
    expect(entries[0]!.loc.line).toBe(5)
    expect(entries[1]!.loc.line).toBeGreaterThan(entries[0]!.loc.line)
  })
})

/** A stringsdict with Apple's own header around `body`. */
const plist = (body: string) =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  `<plist version="1.0">\n${body}\n</plist>\n`

const stringsdict = (text: string) =>
  parseStringsdictFile('App/de.lproj/L.stringsdict', Buffer.from(text))

describe('DOCTYPE declarations', () => {
  const tail = '<plist version="1.0"><dict><key>a</key><dict></dict></dict></plist>'
  /** How long reading `text` takes, whether it is read or refused. */
  const timed = (text: string) => {
    const started = performance.now()
    try {
      stringsdict(text)
    } catch (error) {
      expect(error).toBeInstanceOf(CatalogParseError)
    }
    return performance.now() - started
  }

  // Each declaration used to search for `[` (and then `]`) all the way to the
  // end of the file, so many of them took quadratic time: about two seconds
  // for 800 KB, and hours for a few tens of megabytes. CF takes repeated
  // DOCTYPEs (plutil says OK), and each is now read only up to its own `>`.
  it('skips many declarations in linear time', () => {
    expect(timed('<!DOCTYPE plist>'.repeat(400_000) + tail)).toBeLessThan(1000)
    expect(timed('<!DOCTYPE plist [>'.repeat(400_000) + tail)).toBeLessThan(1000)
  })

  it('rejects an internal subset, as CoreFoundation does', () => {
    // plutil: "Encountered unexpected character [ on line 2 while parsing DTD"
    const subset = plist('<dict><key>a</key><dict></dict></dict>').replace(
      '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '[ <!ENTITY x "y"> ]>',
    )
    expect(subset).toContain('<!ENTITY')
    expect(() => stringsdict(subset)).toThrow(/internal subset at line 2/)
  })
})

/** A one-key stringsdict whose `other` plural form is `other`, as raw XML. */
const pluralWith = (other: string, format = '<string>%#@n@</string>') =>
  plist(`<dict>
  <key>files</key>
  <dict>
    <key>NSStringLocalizedFormatKey</key>
    ${format}
    <key>n</key>
    <dict>
      <key>NSStringFormatSpecTypeKey</key>
      <string>NSStringPluralRuleType</string>
      <key>one</key>
      <string>eine Datei</string>
      <key>other</key>
      ${other}
    </dict>
  </dict>
</dict>`)

const otherForm = (text: string) =>
  stringsdict(text)[0]!.localization.substitutions!.n!.variations![0]!.branches.other?.unit?.value

/** en and de stringsdict tables for one key, through the analyzer. */
const analyzeStringsdict = (de: string, config = '') => {
  const en = pluralWith('<string>%d files</string>').replace('eine Datei', '%d file')
  return analyze(
    assembleLegacyCatalogs([
      { path: 'App/en.lproj/L.stringsdict', buffer: Buffer.from(en) },
      { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(de) },
    ]),
    parseConfig(config),
  )
}

describe('self-closing plist tags', () => {
  // Every expectation here is what `plutil -convert json` reads.

  it('reads <dict/> as an empty table, which is how plutil writes one', () => {
    expect(stringsdict(plist('<dict/>'))).toEqual([])
    expect(stringsdict(plist('<dict><key>a</key><dict/></dict>')).map((e) => e.key)).toEqual(['a'])
    expect(stringsdict(plist('<dict><key>a</key><array/></dict>'))).toEqual([])
  })

  it('reads <string/> as the empty string, with or without a space', () => {
    expect(otherForm(pluralWith('<string/>'))).toBe('')
    expect(otherForm(pluralWith('<string />'))).toBe('')
  })

  it('reports an empty <string/> translation as empty, like <string></string>', () => {
    const issues = (de: string) =>
      analyzeStringsdict(de).issues.map((i) => [i.class, i.language, i.severity, i.detail])
    const longhand = issues(pluralWith('<string></string>'))
    // Named after its substitution, `n`: a string can have several.
    expect(longhand).toContainEqual(['empty', 'de', 'error', 'n / plural.other'])
    expect(issues(pluralWith('<string/>'))).toEqual(longhand)

    const format = (tag: string) => pluralWith('<string>%d Dateien</string>', tag)
    expect(issues(format('<string/>'))).toEqual(issues(format('<string></string>')))
    expect(issues(format('<string/>'))).toContainEqual(['empty', 'de', 'error', undefined])
    expect(analyzeStringsdict(format('<string/>')).coverage.de).toMatchObject({ translated: 0 })
  })

  it('reads <key/> as the empty key without swallowing the next entry', () => {
    const entries = stringsdict(
      plist(
        '<dict><key/><dict></dict>' +
          '<key>files</key><dict><key>NSStringLocalizedFormatKey</key><string>x</string></dict></dict>',
      ),
    )
    expect(entries.map((e) => [e.key, e.localization.unit?.value])).toEqual([
      ['', undefined],
      ['files', 'x'],
    ])
  })

  it('still rejects a plist with no root dictionary', () => {
    expect(() => stringsdict('<plist version="1.0"/>')).toThrow(CatalogParseError)
  })
})

describe('CDATA sections', () => {
  // Every expectation here is what `plutil -convert json` reads.

  it('reads an empty CDATA section as the empty string', () => {
    expect(otherForm(pluralWith('<string><![CDATA[]]></string>'))).toBe('')
  })

  it('reports an empty CDATA translation as empty, whatever the specifier check says', () => {
    // Even with specifier mismatches only a warning, the empty plural form
    // must still block, exactly as `<string></string>` does.
    const result = analyzeStringsdict(
      pluralWith('<string><![CDATA[]]></string>'),
      'formatSpecifiers: warn',
    )
    expect(result.issues.map((i) => [i.class, i.severity, i.detail])).toContainEqual([
      'empty',
      'error',
      'n / plural.other',
    ])
    expect(result.coverage.de).toMatchObject({ translated: 0 })
  })

  it('copies CDATA verbatim and decodes entities only outside it', () => {
    expect(otherForm(pluralWith('<string><![CDATA[a &amp; b]]></string>'))).toBe('a &amp; b')
    expect(otherForm(pluralWith('<string>x &amp; <![CDATA[<b>&amp;</string>]]> y</string>'))).toBe(
      'x & <b>&amp;</string> y',
    )
  })

  it('reads a CDATA key', () => {
    const entries = stringsdict(plist('<dict><key><![CDATA[files]]></key><dict></dict></dict>'))
    expect(entries.map((e) => e.key)).toEqual(['files'])
  })

  it('rejects an unterminated section with a line', () => {
    expect(() => stringsdict(pluralWith('<string><![CDATA[abc</string>'))).toThrow(
      /unterminated CDATA section at line \d+/,
    )
  })
})

describe('character references', () => {
  // Every expectation here is what `plutil -convert json` reads, or refuses.
  const other = (value: string) => otherForm(pluralWith(`<string>${value}</string>`))

  it('decodes the references CoreFoundation accepts', () => {
    expect(other('&#65;&#x41;&#x0041;&#00065;')).toBe('AAAA')
    expect(other('&#x2026;&#8230; &#x1F600;')).toBe('…… 😀')
    expect(other('&lt;&gt;&quot;&apos;&amp;amp;')).toBe('<>"\'&amp;')
    expect(other('a&#0;b')).toBe('a\0b')
  })

  it('rejects the ones it refuses, as a parse error with a line rather than a crash', () => {
    for (const bad of [
      '&#x110000;',
      '&#99999999;',
      '&#xD800;',
      '&#abc;',
      '&#1f;',
      '&#X41;',
      '&#65',
      '&nbsp;',
      '&AMP;',
      'a & b',
    ]) {
      let thrown: unknown
      try {
        other(`%d Dateien ${bad}`)
      } catch (error) {
        thrown = error
      }
      expect(thrown, bad).toBeInstanceOf(CatalogParseError)
      expect((thrown as CatalogParseError).line, bad).toBe(16)
    }
  })

  it('names the reference', () => {
    expect(() => other('&#x110000;')).toThrow(/invalid character reference &#x110000;/)
    expect(() => other('a & b')).toThrow(/unescaped "&"/)
  })
})

describe('markup CoreFoundation refuses', () => {
  // CF rejects each of these files outright, so at runtime the whole table
  // fails to load: every key of an XML .strings table falls back, and a
  // .stringsdict's plural rules vanish ("1 Dateien"). Each verdict is what
  // `plutil -lint` printed for the same file. They used to read as fully
  // translated, exit 0.
  const asStrings = (body: string) =>
    parseStringsFile('App/de.lproj/L.strings', Buffer.from(plist(body)))
  const value = (inner: string) => `<dict><key>k</key><string>${inner}</string></dict>`
  const thrown = (parse: () => unknown): CatalogParseError => {
    try {
      parse()
    } catch (error) {
      return error as CatalogParseError
    }
    throw new Error('expected a parse error')
  }
  /** Both readers that use the XML plist reader refuse `text`, at `line`. */
  const rejectsFile = (text: string, line: number, message?: RegExp) => {
    for (const parse of [parseStringsFile, parseStringsdictFile]) {
      const error = thrown(() => parse('App/de.lproj/L.strings', Buffer.from(text)))
      expect(error, text).toBeInstanceOf(CatalogParseError)
      expect(error.line, text).toBe(line)
      if (message) expect(error.message, text).toMatch(message)
    }
  }
  const rejects = (body: string, message?: RegExp) => rejectsFile(plist(body), 4, message)

  it('rejects a raw "<" in a value or a key', () => {
    // "Encountered unexpected character   on line 4 while looking for close tag"
    rejects(value('< Zurück'), /unexpected "<" inside <string> \(write &lt;/)
    rejects(value('a < b'))
    // "Encountered unexpected character 1 on line 4 while looking for close tag"
    rejects(value('(<1 MB)'))
    // "Encountered unexpected character < on line 4 while looking for close tag"
    rejects(value('a <'))
    // "Encountered unexpected character b on line 4 while looking for close tag"
    rejects('<dict><key>a<b</key><string>v</string></dict>', /inside <key>/)
  })

  it('rejects a comment, processing instruction or element inside a value or key', () => {
    // "Encountered improper CDATA opening at line 4"
    rejects(value('a<!-- c -->b'))
    rejects(value('<!-- c -->'))
    rejects('<dict><key>k<!-- c --></key><string>v</string></dict>')
    rejects(value('<![CDAT[x]]>'))
    // "Encountered unexpected character ? on line 4 while looking for close tag"
    rejects(value('a<?pi x?>b'))
    // "Encountered unexpected character b on line 4 while looking for close tag"
    rejects(value('a<b>x</b>c'))
    rejects(value('a<br/>c'))
  })

  it('rejects a close tag that is not exactly the open one', () => {
    // "Encountered unexpected character x on line 4 while looking for close tag"
    rejects('<dict><key>k</key><string>v</string x></dict>')
    rejects('<dict><key>k</key x><string>v</string></dict>')
    rejects('<dict><key>k</key><string>v</string></dict x>')
    rejects('<dict><key>a</key><array></array x></dict>')
    // "... unexpected character s ..."
    rejects('<dict><key>k</keys><string>v</string></dict>')
    rejects(value('a</strings>b'))
    // "Close tag on line 4 does not match open tag string"
    rejects('<dict><key>k</key><string>v</ string></dict>')
  })

  it('rejects a key with no value', () => {
    // "Value missing for key inside <dict> at line 4"
    rejects('<dict><key>k</key></dict>', /<key>k<\/key> has no value/)
  })

  it('requires the closing </plist>, and only one value before it', () => {
    const head = plist('').replace(/\n\n<\/plist>\n$/, '\n')
    const v = value('v')
    // "Encountered unexpected EOF"
    rejectsFile(`${head}${v}\n`, 5, /expected <\/plist>/)
    rejectsFile(`${head}${v}\n<!-- c -->\n`, 6, /expected <\/plist>/)
    // "Encountered unexpected character j on line 5 while looking for open tag"
    rejectsFile(`${head}${v}\njunk\n</plist>\n`, 5, /expected <\/plist>/)
    // "Encountered unexpected element at line 4 (plist can only include one object)"
    rejectsFile(`${head}${v}\n<dict></dict>\n</plist>\n`, 5, /one value/)
    // "Encountered unexpected character x on line 5 while looking for close tag"
    rejectsFile(`${head}${v}\n</plist x>\n`, 5)
    rejectsFile(`${head}${v}\n</plistx>\n`, 5)
  })

  it('takes only XML whitespace between elements', () => {
    // A no-break space (Option-Space), form feed, vertical tab or line
    // separator between tags: "Encountered unexpected character ... while
    // looking for open tag". Foundation then loads none of the table.
    for (const space of ['\u00a0', '\f', '\v', '\u2028']) {
      rejects(`<dict><key>k</key>${space}<string>v</string></dict>`, /unexpected U\+/)
      rejects(`<dict>${space}<key>k</key><string>v</string></dict>`)
      rejects(`<dict><key>k</key><array>${space}<string>v</string></array></dict>`)
      rejects(`<dict>${space}</dict>`)
      // And between the value and </plist>.
      rejects(`<dict><key>k</key><string>v</string></dict>${space}`, /expected <\/plist>/)
    }
    expect(() =>
      asStrings('<dict><key>k</key>\u00a0<string>v</string></dict>'),
    ).toThrow(/unexpected U\+00A0, expected a tag at line 4/)
    // Before <plist> too: "Unexpected character ... at line 1".
    rejectsFile(`\u00a0${plist('<dict></dict>')}`, 1)
    rejectsFile(plist('<dict></dict>').replace('<plist', '\u00a0<plist'), 3)
  })

  it('still reads a no-break space inside a value or key', () => {
    const one = (body: string) => asStrings(body).map((e) => [e.key, e.value])
    expect(one('<dict><key>k\u00a0</key><string>a\u00a0b</string></dict>')).toEqual([
      ['k\u00a0', 'a\u00a0b'],
    ])
    // And after </plist>, where CF has stopped reading.
    expect(
      parseStringsFile(
        'App/de.lproj/L.strings',
        Buffer.from(`${plist('<dict><key>k</key><string>v</string></dict>')}\u00a0\n`),
      ).map((e) => e.value),
    ).toEqual(['v'])
  })

  it('rejects a declaration inside <plist>, or anything but a DOCTYPE before it', () => {
    // "Encountered unexpected EOF"
    rejects('<dict><key>k</key><![CDATA[x]]><string>v</string></dict>', /declaration inside/)
    rejects('<dict><key>k</key><![CDATA[]]><string>v</string></dict>')
    rejects('<dict><key>k</key><!ELEMENT x ANY><string>v</string></dict>')
    rejects('<dict><key>k</key><!DOCTYPE x><string>v</string></dict>')
    // "Malformed DTD on line 2" and "Encountered unknown tag foo on line 2"
    const head = '<?xml version="1.0" encoding="UTF-8"?>\n'
    const body = '<plist version="1.0"><dict></dict></plist>\n'
    rejectsFile(`${head}<![CDATA[x]]>\n${body}`, 2, /before <plist>/)
    rejectsFile(`${head}<!ELEMENT x ANY>\n${body}`, 2)
    rejectsFile(`${head}<!doctype plist>\n${body}`, 2)
    rejectsFile(`${head}<foo/>\n${body}`, 2, /expected <plist>, found <foo>/)
    // Still read, as plutil reads them: comments, PIs, repeated DOCTYPEs.
    const ok = `${head}<!-- c --><?pi?>\n<!DOCTYPE plist>\n<!DOCTYPE plist>\n${body}`
    expect(parseStringsdictFile('App/de.lproj/L.stringsdict', Buffer.from(ok))).toEqual([])
  })

  it('rejects an element CoreFoundation does not know', () => {
    // "Encountered unknown tag strng on line 4"
    rejects('<dict><key>k</key><strng>v</strng></dict>', /unknown tag <strng>/)
    rejects('<dict><key>k</key><foo/></dict>')
    rejects('<dict><key>k</key><String>v</String></dict>')
    // Every type it does know still reads.
    const known = '<integer>1</integer><real>1.5</real><true/><false></false><data>AAAA</data>'
    expect(
      parseStringsdictFile(
        'App/de.lproj/L.stringsdict',
        Buffer.from(plist(`<dict><key>k</key><array>${known}<date>2020-01-01T00:00:00Z</date></array></dict>`)),
      ),
    ).toEqual([])
  })

  it('still reads what CoreFoundation reads', () => {
    // `plutil -convert json` on each prints the value expected here.
    const one = (body: string) => asStrings(body).map((e) => [e.key, e.value])
    expect(one(value('a &lt; b'))).toEqual([['k', 'a < b']])
    expect(one(value('a > b ]]> c'))).toEqual([['k', 'a > b ]]> c']])
    expect(one(value('<![CDATA[a < b]]>'))).toEqual([['k', 'a < b']])
    expect(one('<dict><key>k</key ><!-- c --><string>v</string\n></dict\t>')).toEqual([['k', 'v']])
    expect(otherForm(pluralWith('<string>%d Dateien (&lt;1 MB)</string>'))).toBe(
      '%d Dateien (<1 MB)',
    )
    // A comment or processing instruction after the value, and anything at
    // all after </plist>: CF stops reading there.
    const after = (tail: string) =>
      parseStringsFile(
        'App/de.lproj/L.strings',
        Buffer.from(plist(value('v')).replace('</plist>\n', `<!-- c --><?pi x?>\n</plist >${tail}`)),
      ).map((e) => e.value)
    expect(after('')).toEqual(['v'])
    expect(after('\njunk <x> & <dict><key>j</key><string>w</string></dict>\n')).toEqual(['v'])
  })

  it('reports the table as unreadable, not as translated', () => {
    const errors: CatalogParseError[] = []
    const catalogs = assembleLegacyCatalogs(
      [
        { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"back" = "< Back";\n') },
        { path: 'App/de.lproj/L.strings', buffer: Buffer.from(plist(value('< Zurück'))) },
      ],
      { onError: (error) => errors.push(error) },
    )
    expect(errors.map((e) => [e.file, e.line])).toEqual([['App/de.lproj/L.strings', 4]])
    expect(catalogs[0]!.entries[0]!.localizations.de).toBeUndefined()
  })
})

describe('device and width rules', () => {
  const s = (value: string) => `<string>${value}</string>`
  const rule = (type: string, branches: Record<string, string>) =>
    `<dict><key>${type}</key><dict>${Object.entries(branches)
      .map(([k, v]) => `<key>${k}</key>${v}`)
      .join('')}</dict></dict>`
  const device = (branches: Record<string, string>) =>
    rule('NSStringDeviceSpecificRuleType', branches)
  const width = (branches: Record<string, string>) =>
    rule('NSStringVariableWidthRuleType', branches)
  /** Apple's documented device -> plural nesting, one plural per branch. */
  const plural = (one: string, other: string, extra = '') =>
    `<dict><key>NSStringLocalizedFormatKey</key>${s('%#@value@')}<key>value</key><dict>` +
    `<key>NSStringFormatSpecTypeKey</key>${s('NSStringPluralRuleType')}` +
    `<key>NSStringFormatValueTypeKey</key>${s('lld')}` +
    `<key>one</key>${s(one)}${extra}<key>other</key>${s(other)}</dict></dict>`
  const table = (entries: Record<string, string>) =>
    plist(
      `<dict>${Object.entries(entries)
        .map(([k, v]) => `<key>${k}</key>${v}`)
        .join('')}</dict>`,
    )
  const tables = (byLanguage: Record<string, Record<string, string>>, strings = {}) =>
    assembleLegacyCatalogs([
      ...Object.entries(strings).map(([language, text]) => ({
        path: `App/${language}.lproj/L.strings`,
        buffer: Buffer.from(text as string),
      })),
      ...Object.entries(byLanguage).map(([language, entries]) => ({
        path: `App/${language}.lproj/L.stringsdict`,
        buffer: Buffer.from(table(entries)),
      })),
    ])
  const issuesOf = (byLanguage: Record<string, Record<string, string>>, strings = {}) =>
    analyze(tables(byLanguage, strings), defaultConfig()).issues.map((i) => [
      i.class,
      i.key,
      i.language,
      i.detail ?? i.message,
    ])

  const en = {
    tap_hint: device({ iphone: s('Tap here'), mac: s('Click here') }),
    welcome: width({ 1: s('Hi'), 20: s('Welcome') }),
  }
  const de = {
    tap_hint: device({ iphone: s('Hier tippen'), mac: s('Hier klicken') }),
    welcome: width({ 1: s('Hallo'), 20: s('Willkommen') }),
  }

  it('reads them as device and width variations, the String Catalog model', () => {
    const [tapHint, welcome] = stringsdict(table(de))
    expect(tapHint!.localization.variations!.map((g) => g.kind)).toEqual(['device'])
    expect([...leafShape(tapHint!.localization)]).toEqual(['device.iphone', 'device.mac'])
    expect([...leafShape(welcome!.localization)]).toEqual(['width.1', 'width.20'])
  })

  it('passes a complete translation, with no orphan warning', () => {
    const catalogs = tables({ en, de })
    const { issues, coverage } = analyze(catalogs, defaultConfig())
    expect(issues).toEqual([])
    expect(coverage.de).toMatchObject({ translated: 2, percent: 100 })
  })

  it('reports the one device a translation leaves out, and nothing for a complete one', () => {
    const partial = { ...de, tap_hint: device({ iphone: s('Hier tippen') }) }
    expect(issuesOf({ en, de: partial, fr: { ...de } })).toEqual([
      ['missing', 'tap_hint', 'de', 'missing device.mac'],
    ])
  })

  it('checks each width on its own', () => {
    const blank = { ...de, welcome: width({ 1: s(''), 20: s('Willkommen') }) }
    expect(issuesOf({ en, de: blank })).toEqual([['empty', 'welcome', 'de', 'width.1']])
  })

  it('reads a plural nested in a device branch as that branch varying by plural', () => {
    const items = (one: string, other: string, extra = '') =>
      device({ iphone: plural(one, other, extra), mac: s('Items: %lld') })
    const [entry] = stringsdict(table({ items: items('%lld item', '%lld items') }))
    expect([...leafShape(entry!.localization)]).toEqual([
      'device.iphone',
      'device.iphone / plural.one',
      'device.iphone / plural.other',
      'device.mac',
    ])

    const source = { items: items('%lld item', '%lld items') }
    expect(issuesOf({ en: source, de: { items: items('%lld Ding', '%lld Dinge') } })).toEqual([])
    // Every plural branch is held to the source's `other`, which shows the count.
    expect(issuesOf({ en: source, de: { items: items('%@ Ding', '%lld Dinge') } })).toEqual([
      ['formatSpecifier', 'items', 'de', 'source: %lld items'],
    ])
    const polish = items('%lld rzecz', '%lld rzeczy')
    expect(issuesOf({ en: source, pl: { items: polish } })).toEqual([
      ['pluralCoverage', 'items', 'pl', 'has one, other'],
    ])
  })

  it('files a nested branch with several plurals under that branch', () => {
    // What xcstringstool writes: the same substitution names under each device.
    const forms = (one: string, other: string) =>
      `<dict><key>one</key>${s(one)}<key>other</key>${s(other)}</dict>`
    const twoPlurals =
      `<dict><key>NSStringLocalizedFormatKey</key>${s('%1$#@a@ in %2$#@b@')}` +
      `<key>a</key>${forms('%1$lld file', '%1$lld files')}` +
      `<key>b</key>${forms('%2$lld folder', '%2$lld folders')}</dict>`
    const files = device({ iphone: twoPlurals, mac: twoPlurals })
    const [entry] = stringsdict(table({ files }))
    expect(Object.keys(entry!.localization.substitutions!)).toEqual([
      'a (device.iphone)',
      'b (device.iphone)',
      'a (device.mac)',
      'b (device.mac)',
    ])
    expect([...leafShape(entry!.localization)]).toEqual(['device.iphone', 'device.mac'])
  })

  it('lets the stringsdict rule win over the flat string, without a duplicate or an orphan', () => {
    const flat = { en: '"tap_hint" = "Click";\n', de: '"tap_hint" = "Klicken";\n' }
    const rules = { en: { tap_hint: en.tap_hint }, de: { tap_hint: de.tap_hint } }
    const catalogs = tables(rules, flat)
    expect(catalogs[0]!.duplicateKeys).toEqual([])
    expect(issuesOf(rules, flat)).toEqual([])
    const german = catalogs[0]!.entries[0]!.localizations.de!
    expect([...leafShape(german)]).toEqual(['device.iphone', 'device.mac'])
  })

  it('keeps the flat string when the stringsdict holds a rule this reader cannot read', () => {
    const unknown = rule('NSStringSomeFutureRuleType', { x: s('y') })
    const flat = { en: '"hint" = "Hint";\n', de: '"hint" = "Hinweis";\n' }
    expect(issuesOf({ en: { hint: unknown }, de: { hint: unknown } }, flat)).toEqual([])
  })
})

describe('tables that are property lists', () => {
  const thrown = (parse: () => unknown): CatalogParseError => {
    try {
      parse()
    } catch (error) {
      return error as CatalogParseError
    }
    throw new Error('expected a parse error')
  }

  it('reads an XML plist .strings table, which CoreFoundation loads too', () => {
    // What `plutil -convert xml1` writes for {"greeting":"Hallo","count":"%d Dateien"}.
    const entries = parseStringsFile(
      'App/de.lproj/L.strings',
      Buffer.from(
        plist(
          '<dict>\n\t<key>count</key>\n\t<string>%d Dateien</string>\n' +
            '\t<key>greeting</key>\n\t<string>Hallo &amp; tschüss</string>\n</dict>',
        ),
      ),
    )
    expect(entries.map((e) => [e.key, e.value, e.loc.line])).toEqual([
      ['count', '%d Dateien', 5],
      ['greeting', 'Hallo & tschüss', 7],
    ])
  })

  it('reports the missing keys of an XML plist table', () => {
    const catalogs = assembleLegacyCatalogs([
      { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"a" = "A";\n"b" = "B";\n') },
      {
        path: 'App/de.lproj/L.strings',
        buffer: Buffer.from(plist('<dict><key>a</key><string>Ah</string></dict>')),
      },
    ])
    const { issues } = analyze(catalogs, defaultConfig())
    expect(issues.map((i) => [i.class, i.key, i.language])).toEqual([['missing', 'b', 'de']])
  })

  it('rejects an XML plist table whose value is not a string', () => {
    const error = thrown(() =>
      parseStringsFile(
        'App/de.lproj/L.strings',
        Buffer.from(plist('<dict><key>n</key><integer>3</integer></dict>')),
      ),
    )
    expect(error).toBeInstanceOf(CatalogParseError)
    expect(error.message).toMatch(/the value for "n" is not a <string>/)
  })

  it('says a compiled binary plist is a build product, for either extension', () => {
    // Mostly NULs, which used to trip the UTF-16 heuristic and read as CJK.
    const small = Buffer.concat([Buffer.from('bplist00'), Buffer.alloc(64)])
    // Hardly any, which used to read `bplist00` as a bare key.
    const large = Buffer.concat([Buffer.from('bplist00'), Buffer.from('x'.repeat(400))])
    for (const buffer of [small, large]) {
      for (const parse of [parseStringsFile, parseStringsdictFile]) {
        const error = thrown(() => parse('Vendor/de.lproj/L.strings', buffer))
        expect(error).toBeInstanceOf(CatalogParseError)
        expect(error.message).toMatch(/^compiled binary property list .* ignore\.files$/)
      }
    }
  })
})

describe('lproj layout', () => {
  it('pulls the language and table out of a path', () => {
    expect(legacyFileInfo('App/Resources/de.lproj/Localizable.strings')).toEqual({
      baseDir: 'App/Resources',
      language: 'de',
      folder: 'de',
      table: 'Localizable',
      extension: 'strings',
    })
  })

  it('recognises stringsdict', () => {
    expect(legacyFileInfo('a/pl.lproj/X.stringsdict')?.extension).toBe('stringsdict')
  })

  it('ignores a file that is not under an lproj', () => {
    expect(legacyFileInfo('App/Localizable.strings')).toBeUndefined()
  })
})

describe('assembling tables', () => {
  const catalogs = assembleLegacyCatalogs([
    legacyFile('en.lproj', 'Localizable.strings'),
    legacyFile('de.lproj', 'Localizable.strings'),
    legacyFile('fr.lproj', 'Localizable.strings'),
    legacyFile('en.lproj', 'Localizable.stringsdict'),
    legacyFile('pl.lproj', 'Localizable.stringsdict'),
  ])

  it('produces one catalog per table', () => {
    expect(catalogs).toHaveLength(1)
    expect(catalogs[0]!.path).toBe('App/Localizable.strings')
    expect(catalogs[0]!.format).toBe('strings')
  })

  it('merges the strings and stringsdict halves of one table', () => {
    const keys = catalogs[0]!.entries.map((e) => e.key)
    expect(keys).toContain('greeting')
    expect(keys).toContain('file_count')
    expect(catalogs[0]!.languages).toEqual(['de', 'en', 'fr', 'pl'])
  })

  it('picks en as the source language when there is no Base', () => {
    expect(catalogs[0]!.sourceLanguage).toBe('en')
  })

  it('prefers Base.lproj as the source language', () => {
    const withBase = assembleLegacyCatalogs([
      { path: 'App/Base.lproj/T.strings', buffer: Buffer.from('"a" = "A";') },
      { path: 'App/en.lproj/T.strings', buffer: Buffer.from('"a" = "A";') },
    ])
    expect(withBase[0]!.sourceLanguage).toBe('Base')
  })

  it('keeps issues pointing at the real per-language file', () => {
    const german = catalogs[0]!.entries.find((e) => e.key === 'greeting')!.localizations.de!
    expect(german.loc.file).toBe('App/de.lproj/Localizable.strings')
  })

  it('keeps identically named tables in different modules apart', () => {
    const modules = assembleLegacyCatalogs(
      (
        [
          ['ModuleA', 'de.lproj'],
          ['ModuleA', 'en.lproj'],
          ['ModuleB', 'de.lproj'],
          ['ModuleB', 'en.lproj'],
        ] as const
      ).map(([module, lproj]) => ({
        path: `${module}/Resources/${lproj}/Feature.strings`,
        buffer: read('multi-module', module, 'Resources', lproj, 'Feature.strings'),
      })),
    )
    expect(modules.map((c) => c.path)).toEqual([
      'ModuleA/Resources/Feature.strings',
      'ModuleB/Resources/Feature.strings',
    ])
    // ModuleA is short a German string; ModuleB is complete.
    const { issues } = analyze(modules, defaultConfig())
    expect(issues.map((i) => [i.catalog, i.key, i.language])).toEqual([
      ['ModuleA/Resources/Feature.strings', 'feature.body', 'de'],
    ])
  })
})

describe('legacy tables through the analyzer', () => {
  const catalogs = assembleLegacyCatalogs([
    legacyFile('en.lproj', 'Localizable.strings'),
    legacyFile('de.lproj', 'Localizable.strings'),
    legacyFile('fr.lproj', 'Localizable.strings'),
    legacyFile('en.lproj', 'Localizable.stringsdict'),
    legacyFile('pl.lproj', 'Localizable.stringsdict'),
  ])
  const { issues, coverage } = analyze(catalogs, defaultConfig())
  const forKey = (key: string, language: string) =>
    issues.filter((i) => i.key === key && i.language === language)

  it('finds the empty German value', () => {
    expect(forKey('bare_key', 'de')[0]!.class).toBe('empty')
  })

  it('finds the format specifier mismatch in the UTF-16 file', () => {
    const issue = forKey('count', 'de').find((i) => i.class === 'formatSpecifier')!
    expect(issue.severity).toBe('error')
    expect(issue.message).toBe('de: expected %lld at position 1, found %@')
    expect(issue.loc.file).toBe('App/de.lproj/Localizable.strings')
  })

  it('finds the missing Polish plural categories from the stringsdict', () => {
    const issue = forKey('file_count', 'pl').find((i) => i.class === 'pluralCoverage')!
    expect(issue.message).toMatch(/missing the few, many plural categories/)
  })

  it('scores each language against the pooled key set', () => {
    // 10 keys across the table: 8 from the .strings files plus file_count and
    // entity_escapes from the stringsdicts. French ships no stringsdict at all,
    // which is exactly the gap pooling is meant to surface.
    expect(coverage.fr).toMatchObject({ translatable: 10, translated: 8, percent: 80 })
    expect(coverage.de).toMatchObject({ translatable: 10, translated: 7, percent: 70 })
    expect(coverage.pl).toMatchObject({ translatable: 10, translated: 1, percent: 10 })
  })
})
