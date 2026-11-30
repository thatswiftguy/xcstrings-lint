import { posix } from 'node:path'
import { parseFormatSpecifiers } from '../parse/format-specifiers.js'
import { leafLabel } from '../parse/value-node.js'
import type { DuplicateKey, Leaf } from '../types.js'
import type { Rule } from './rule.js'

/**
 * The same key declared twice in one file.
 *
 * Both formats resolve this silently -- a String Catalog keeps the first
 * declaration, a legacy table the last -- which is precisely what makes it
 * worth reporting. Whatever the other declaration said has already been
 * discarded, and nothing in Xcode will tell you. It usually happens on a bad
 * merge, and the string that lost is normally the one somebody just translated.
 */
export const duplicateKeyRule: Rule = {
  name: 'duplicate-keys',
  classes: ['duplicateKey'],

  run({ assessment, ignoresKey, report }) {
    const repetitions = new Map<string, number>()
    for (const duplicate of assessment.catalog.duplicateKeys) {
      if (ignoresKey(duplicate.key)) continue

      const where = duplicate.language ? `${duplicate.language}: ` : ''
      const what = duplicate.path === undefined ? '' : ` (${duplicate.path})`
      const discarded = duplicate.kept === 'first' ? duplicate.loc : duplicate.firstLoc
      report({
        class: 'duplicateKey',
        key: duplicate.key,
        ...(duplicate.language === undefined ? {} : { language: duplicate.language }),
        loc: duplicate.loc,
        message:
          `${where}"${duplicate.key}"${what} is declared more than once; ` +
          `the declaration on line ${discarded.line} is silently discarded`,
        detail: `first declared at ${duplicate.firstLoc.file}:${duplicate.firstLoc.line}`,
        fingerprint: fingerprint(duplicate, repetitions),
      })
    }
  },
}

/**
 * Which duplicate this is, for the ratchet: what was repeated, and which
 * repetition of it.
 *
 * Every duplicate on one key and language is the same class, so without this
 * a second name repeated under one key -- `state` beside an old repeated
 * `value` -- could take the old one's match, and the comment called the old
 * one this change's doing. The path names what was repeated (the key itself
 * when there is none, which the issue's identity already holds), the file type
 * tells a key repeated in a table's `.strings` from one repeated in its
 * `.stringsdict`, and the ordinal tells the third declaration of a name from
 * the second. Counted per name rather than per key, so repeating some other
 * name above it does not renumber an old duplicate. Never a line number:
 * Xcode reflows the file.
 */
function fingerprint(duplicate: DuplicateKey, repetitions: Map<string, number>): string {
  const what = [duplicate.path ?? null, posix.extname(duplicate.loc.file)]
  const name = JSON.stringify([duplicate.key, duplicate.language ?? null, ...what])
  const ordinal = repetitions.get(name) ?? 0
  repetitions.set(name, ordinal + 1)
  return JSON.stringify([...what, ordinal])
}

/**
 * Two different keys with the same source string.
 *
 * Almost always a copy-paste that should have been one key, and it costs real
 * money: every duplicate is paid for and reviewed twice in every language. It
 * is a warning rather than an error because the same English word genuinely
 * does need two keys sometimes -- "Order" the noun and "Order" the verb
 * translate differently -- and only the person who wrote it can tell.
 */
export const duplicateValueRule: Rule = {
  name: 'duplicate-values',
  classes: ['duplicateValue'],

  run({ assessment, report }) {
    const seen = new Map<string, { key: string; line: number }>()

    for (const { entry, source } of assessment.entries) {
      // Only compare real source strings. When the key *is* the source text,
      // two distinct keys are two distinct strings by definition.
      if (!source.explicit) continue

      const signature = valueSignature(source.leaves)
      if (signature === undefined) continue

      const first = seen.get(signature)
      if (!first) {
        seen.set(signature, { key: entry.key, line: entry.loc.line })
        continue
      }

      report({
        class: 'duplicateValue',
        key: entry.key,
        loc: entry.loc,
        message: `"${entry.key}" has the same source text as "${first.key}"`,
        detail: `${preview(source.leaves)} — also on line ${first.line}`,
      })
    }
  },
}

/**
 * A stable identity for what an entry says in the source language.
 *
 * Path-qualified so a plural is only equal to a plural that says the same thing
 * in every branch, and sorted so branch order cannot make two identical
 * entries look different. A substitution's branches are named after it:
 * "%arg photos in %arg albums" and "%arg albums in %arg photos" have the same
 * branch texts, and only which substitution says which tells them apart.
 * Undefined when there is nothing worth comparing.
 */
function valueSignature(leaves: Leaf[]): string | undefined {
  const parts = leaves
    .filter((leaf) => leaf.unit.value !== '')
    .map((leaf) => [leafLabel(leaf), leaf.unit.value] as const)
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y))
  // JSON-encoded so no branch label can run into the value beside it and make
  // two different entries collide on one signature.
  return parts.length === 0 ? undefined : JSON.stringify(parts)
}

const MAX_PREVIEW = 60

function preview(leaves: Leaf[]): string {
  const first = leaves.find((leaf) => leaf.unit.value !== '')
  const value =
    first === undefined
      ? ''
      : first.substitution === undefined
        ? expandSubstitutions(first.unit.value, leaves)
        : first.unit.value
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > MAX_PREVIEW ? `"${single.slice(0, MAX_PREVIEW - 1)}…"` : `"${single}"`
}

/**
 * A format string with each `%#@name@` replaced by that substitution's
 * `other` form. A plural's format string is often nothing but `%#@count@`,
 * and quoting that told the reader nothing about which text was repeated.
 */
function expandSubstitutions(format: string, leaves: Leaf[]): string {
  let expanded = ''
  let at = 0
  for (const specifier of parseFormatSpecifiers(format)) {
    if (specifier.kind !== 'substitution') continue
    const other = leaves.find(
      (leaf) =>
        leaf.substitution === specifier.substitutionName &&
        leaf.unit.value !== '' &&
        leaf.path.every((step) => step.kind !== 'plural' || step.branch === 'other'),
    )
    if (other === undefined) continue
    expanded += format.slice(at, specifier.offset) + other.unit.value
    at = specifier.offset + specifier.raw.length
  }
  return expanded + format.slice(at)
}
