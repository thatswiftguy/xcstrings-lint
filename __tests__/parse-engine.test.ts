import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { exitCodeFor, lint } from '../src/lint.js'

/**
 * Parser behaviour that only shows up end to end: what a malformed or unusual
 * catalog does to the exit code and the report, not just to the parsed tree.
 */

/** A throwaway project directory, cleaned up after the test. */
function project(files: Record<string, string | Buffer>, body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-parse-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content)
    }
    body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const run = (cwd: string) => lint({ cwd, configPath: '.xcstrings-lint.yml' })

describe('legacy .strings', () => {
  it('exits 2 for a table whose last entry has no ";", which Apple cannot load', () => {
    project(
      {
        'App/en.lproj/Localizable.strings': '"a" = "One";\n"b" = "Two";\n',
        'App/de.lproj/Localizable.strings': '"a" = "Eins";\n"b" = "Zwei"\n',
      },
      (dir) => {
        const result = run(dir)
        expect(result.parseErrors.map((e) => e.file)).toEqual(['App/de.lproj/Localizable.strings'])
        expect(exitCodeFor(result)).toBe(2)
      },
    )
  })
})

describe('legacy .stringsdict', () => {
  it('lints a table whose stringsdict has no entries yet, written as <dict/>', () => {
    // Byte for byte what `plutil -convert xml1` writes for an empty dictionary.
    const emptyTable =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0">\n<dict/>\n</plist>\n'
    project(
      {
        'App/en.lproj/Localizable.strings': '"Hello" = "Hello";\n',
        'App/ja.lproj/Localizable.strings': '"Hello" = "こんにちは";\n',
        'App/ja.lproj/Localizable.stringsdict': emptyTable,
      },
      (dir) => {
        const result = run(dir)
        expect(result.parseErrors).toEqual([])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })
})
