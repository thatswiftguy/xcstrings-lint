import { parseTree, printParseErrorCode, type Node, type ParseError } from 'jsonc-parser'
import { canonicalLanguage } from '../language.js'
import { LineIndex, stripBom } from './line-index.js'
import {
  asCatalogParseError,
  CatalogParseError,
  type Catalog,
  type CatalogEntry,
  type DuplicateKey,
  type Localization,
  type SourceLocation,
  type StringSet,
  type StringUnit,
  type Substitution,
  type ValueNode,
  type VariationKind,
  type VariationNode,
} from '../types.js'

// Every kind xcstringstool compiles. It rejects any other with "Invalid
// combination of variation type", so an unknown kind is never content.
const VARIATION_KINDS = new Set<string>(['plural', 'device', 'width'])

/**
 * Parse a `.xcstrings` String Catalog.
 *
 * This is plain JSON -- no Xcode, no `plutil`, no Apple toolchain. We use a
 * location-preserving parse rather than `JSON.parse` purely so that every key
 * and every per-language block carries a real line number for annotations.
 *
 * @param filePath repo-relative POSIX path, used verbatim in annotations
 * @param raw      the file's UTF-8 text
 * @throws CatalogParseError, and nothing else, for a file it cannot read
 */
export function parseXcstrings(filePath: string, raw: string): Catalog {
  try {
    return readCatalog(filePath, raw)
  } catch (error) {
    throw asCatalogParseError(filePath, error)
  }
}

function readCatalog(filePath: string, raw: string): Catalog {
  const text = stripBom(raw)
  const index = new LineIndex(text)
  const at = (offset: number): SourceLocation => {
    const { line, column } = index.locate(offset)
    return { file: filePath, line, column }
  }
  const fail = (offset: number, message: string): never => {
    const { line, column } = index.locate(offset)
    throw new CatalogParseError(filePath, `${message} at line ${line}, column ${column}`, line, column)
  }

  const errors: ParseError[] = []
  const root = parseTree(text, errors, {
    disallowComments: true,
    allowTrailingComma: false,
    allowEmptyContent: false,
  })

  if (errors.length > 0) {
    const first = errors[0] as ParseError
    const { line, column } = index.locate(first.offset)
    throw new CatalogParseError(
      filePath,
      `invalid JSON: ${printParseErrorCode(first.error)} at line ${line}, column ${column}`,
      line,
      column,
    )
  }
  if (!root || root.type !== 'object') {
    throw new CatalogParseError(filePath, 'expected the file to contain a JSON object')
  }

  const declared = stringProp(root, 'sourceLanguage')
  const sourceLanguage = declared === undefined ? 'en' : canonicalLanguage(declared)
  const version = stringProp(root, 'version')

  const stringsNode = propValue(root, 'strings')
  if (stringsNode && stringsNode.type !== 'object') {
    throw new CatalogParseError(filePath, '"strings" must be a JSON object', at(stringsNode.offset).line)
  }

  // Insertion-ordered, and keyed so a redeclaration is one entry, not two --
  // appending both would double-count the key in every coverage figure. Xcode
  // keeps the *first* declaration (xcstringstool, JSONDecoder and
  // JSONSerialization all do; only JSON.parse keeps the last), so that is the
  // one checked, and the redeclaration is recorded as what gets thrown away.
  const byKey = new Map<string, CatalogEntry>()
  const duplicateKeys: DuplicateKey[] = []
  const languages = new Set<string>()

  for (const prop of objectProps(stringsNode)) {
    // An empty key is legal JSON but meaningless as a catalog entry, and Xcode
    // occasionally leaves one behind. Skip rather than crash.
    if (prop.key === '') continue

    if (!prop.value || prop.value.type !== 'object') {
      throw new CatalogParseError(
        filePath,
        `entry "${prop.key}" must be a JSON object, found ${prop.value?.type ?? 'nothing'}`,
        at(prop.keyNode.offset).line,
      )
    }

    const loc = at(prop.keyNode.offset)
    const previous = byKey.get(prop.key)
    if (previous) {
      duplicateKeys.push({ key: prop.key, loc, firstLoc: previous.loc, kept: 'first' })
      continue
    }

    const reader = { key: prop.key, at, fail, duplicates: duplicateKeys }
    byKey.set(prop.key, parseEntry(prop.value, loc, reader))
  }

  const entries = [...byKey.values()]
  for (const entry of entries) {
    for (const language of Object.keys(entry.localizations)) languages.add(language)
  }
  languages.add(sourceLanguage)

  return {
    path: filePath,
    format: 'xcstrings',
    sourceLanguage,
    ...(version === undefined ? {} : { version }),
    entries,
    languages: [...languages].sort(),
    duplicateKeys,
  }
}

/** What every read below an entry needs: where things are, and how to object. */
interface EntryReader {
  /** The entry being read, for messages. */
  key: string
  /** The localization being read, once inside one. */
  language?: string
  at: (offset: number) => SourceLocation
  fail: (offset: number, message: string) => never
  /** The catalog's `duplicateKeys`, where repeated names below the key go too. */
  duplicates: DuplicateKey[]
}

function parseEntry(node: Node, keyLoc: SourceLocation, r: EntryReader): CatalogEntry {
  noteRepeats(node, '', r)
  const localizationsNode = propValue(node, 'localizations')
  noteRepeats(localizationsNode, 'localizations', r)
  const localizations = dictionary<Localization>()

  for (const prop of uniqueProps(localizationsNode)) {
    if (prop.key === '') continue
    // xcstringstool compiles `"de": null` as no German for this key -- the
    // de.lproj table leaves it out -- so it is missing, not unreadable. This
    // is the only place it accepts null; `objectAt` refuses it everywhere else.
    if (prop.value?.type === 'null') continue
    const language = canonicalLanguage(prop.key)
    // `pt_BR` and `pt-BR` in one entry are one language twice. The block
    // spelled the way the rest of the catalog spells it is the one read,
    // whichever comes first, so the answer never depends on key order.
    if (language !== prop.key && language in localizations) continue
    const path = `localizations.${prop.key}`
    const value = objectAt(prop, path, r)
    const inLanguage = { ...r, language }
    localizations[language] = parseLocalization(value, locOf(prop, r), inLanguage, path)
  }

  const comment = stringProp(node, 'comment')
  const extractionState = stringProp(node, 'extractionState')

  return {
    key: r.key,
    ...(comment === undefined ? {} : { comment }),
    // Xcode omits the field when it is true; only an explicit false opts out.
    shouldTranslate: boolProp(node, 'shouldTranslate') ?? true,
    ...(extractionState === undefined ? {} : { extractionState }),
    localizations,
    loc: keyLoc,
  }
}

function parseLocalization(
  node: Node,
  loc: SourceLocation,
  r: EntryReader,
  path: string,
): Localization {
  const base = parseValueNode(node, loc, r, path)
  const substitutionsNode = propValue(node, 'substitutions')
  if (!substitutionsNode || substitutionsNode.type !== 'object') return base
  // Substitutions with no format string to put them in: xcstringstool refuses
  // the catalog ("Missing required key 'stringUnit'"), so the language has no
  // string here, and its substitution branches must not pass for one.
  if (!saysSomething(node)) return base

  noteRepeats(substitutionsNode, `${path}.substitutions`, r)
  const substitutions = dictionary<Substitution>()
  for (const prop of uniqueProps(substitutionsNode)) {
    if (prop.key === '') continue
    const subPath = `${path}.substitutions.${prop.key}`
    const subNode = objectAt(prop, subPath, r)
    const argNum = numberProp(subNode, 'argNum')
    const formatSpecifier = stringProp(subNode, 'formatSpecifier')
    substitutions[prop.key] = {
      ...parseRequiredValueNode(subNode, locOf(prop, r), r, subPath),
      ...(argNum === undefined ? {} : { argNum }),
      ...(formatSpecifier === undefined ? {} : { formatSpecifier }),
    }
  }
  return Object.keys(substitutions).length > 0 ? { ...base, substitutions } : base
}

function parseValueNode(
  node: Node,
  loc: SourceLocation,
  r: EntryReader,
  path: string,
): ValueNode {
  const result: ValueNode = { loc }
  noteRepeats(node, path, r)

  const unitNode = propValue(node, 'stringUnit')
  if (unitNode && unitNode.type === 'object') {
    noteRepeats(unitNode, `${path}.stringUnit`, r)
    result.unit = parseStringUnit(unitNode)
    result.loc = r.at(unitNode.offset)
  }

  // App Shortcuts phrases. Without this an AppShortcuts.xcstrings, which the
  // default glob picks up, read as untranslated in every language.
  const setNode = propValue(node, 'stringSet')
  if (setNode && setNode.type === 'object') {
    noteRepeats(setNode, `${path}.stringSet`, r)
    result.set = parseStringSet(setNode, r.at)
    result.loc = r.at(setNode.offset)
  }

  const variationsNode = propValue(node, 'variations')
  noteRepeats(variationsNode, `${path}.variations`, r)
  const groups: VariationNode[] = []
  for (const prop of uniqueProps(variationsNode)) {
    if (!VARIATION_KINDS.has(prop.key)) continue
    const groupPath = `${path}.variations.${prop.key}`
    const groupNode = objectAt(prop, groupPath, r)
    noteRepeats(groupNode, groupPath, r)
    const branches = dictionary<ValueNode>()
    for (const branchProp of uniqueProps(groupNode)) {
      if (branchProp.key === '') continue
      const branchPath = `${groupPath}.${branchProp.key}`
      const branchNode = objectAt(branchProp, branchPath, r)
      const branchLoc = locOf(branchProp, r)
      branches[branchProp.key] = parseRequiredValueNode(branchNode, branchLoc, r, branchPath)
    }
    if (Object.keys(branches).length > 0) {
      groups.push({ kind: prop.key as VariationKind, branches })
    }
  }
  if (groups.length > 0) result.variations = groups

  return result
}

/**
 * A variation branch or a substitution, which has to say something.
 *
 * xcstringstool refuses one with neither a `stringUnit` nor `variations`
 * ("Missing required key 'stringUnit'"). Read as nothing, a Polish
 * `"few": {}` counted as a supplied plural category and the language read
 * 100% translated; read as an empty, untranslated string, it is reported
 * where it is, like a `stringUnit` with no value.
 */
function parseRequiredValueNode(
  node: Node,
  loc: SourceLocation,
  r: EntryReader,
  path: string,
): ValueNode {
  const value = parseValueNode(node, loc, r, path)
  return saysSomething(node) ? value : { ...value, unit: { state: 'new', value: '' } }
}

/** Whether a node has any of the things a string can be made of. */
function saysSomething(node: Node): boolean {
  return (
    propValue(node, 'stringUnit')?.type === 'object' ||
    propValue(node, 'stringSet')?.type === 'object' ||
    // Even `"variations": {}` compiles, so its mere presence counts.
    propValue(node, 'variations') !== undefined
  )
}

/**
 * The value of a property xcstringstool requires to be an object.
 *
 * Skipping one that is not -- `"de": "Hallo"`, `"few": "x"` -- made it
 * vanish: a language with nothing else in the catalog disappeared from the
 * run with every gap in it. It is a parse error instead, exactly like an
 * entry that is not an object.
 */
function objectAt(prop: ObjectProp, path: string, r: EntryReader): Node {
  if (prop.value?.type === 'object') return prop.value
  return r.fail(
    prop.keyNode.offset,
    `entry "${r.key}": ${path} must be a JSON object, found ${prop.value?.type ?? 'nothing'}`,
  )
}

/** Where a property's name is: what an annotation about its value points at. */
function locOf(prop: ObjectProp, r: EntryReader): SourceLocation {
  return r.at(prop.keyNode.offset)
}

function parseStringUnit(node: Node): StringUnit {
  return {
    // Xcode always writes a state, and xcstringstool refuses a unit without
    // one, so a missing state is never a translator's sign-off: read it as
    // untranslated rather than wave it through. An empty `value` is caught by
    // the `empty` check regardless.
    state: stringProp(node, 'state') ?? 'new',
    value: stringProp(node, 'value') ?? '',
  }
}

function parseStringSet(node: Node, at: (offset: number) => SourceLocation): StringSet {
  const valuesNode = propValue(node, 'values')
  const items = valuesNode?.type === 'array' ? (valuesNode.children ?? []) : []
  return {
    // As for a stringUnit: no state is no sign-off.
    state: stringProp(node, 'state') ?? 'new',
    // Anything but a string is not a phrase the device can say; keep it as an
    // empty one so it is reported rather than silently dropped.
    values: items.map((item) => ({
      value: item.type === 'string' && typeof item.value === 'string' ? item.value : '',
      loc: at(item.offset),
    })),
  }
}

/**
 * A map keyed by names from the file. With no prototype, a language or branch
 * called `toString` or `constructor` is just a name: on a plain object, looking
 * up a language the entry lacks would find an Object.prototype method instead
 * of nothing, and the run crashed on it.
 */
function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

interface ObjectProp {
  key: string
  keyNode: Node
  value: Node | undefined
}

function objectProps(node: Node | undefined): ObjectProp[] {
  if (!node || node.type !== 'object' || !node.children) return []
  const out: ObjectProp[] = []
  for (const child of node.children) {
    if (child.type !== 'property' || !child.children) continue
    const keyNode = child.children[0]
    if (!keyNode || typeof keyNode.value !== 'string') continue
    out.push({ key: keyNode.value, keyNode, value: child.children[1] })
  }
  return out
}

/**
 * The first property of each name, which is the one Xcode reads.
 * `noteRepeats` is what reports the rest.
 */
function uniqueProps(node: Node | undefined): ObjectProp[] {
  const seen = new Set<string>()
  return objectProps(node).filter((prop) => !seen.has(prop.key) && seen.add(prop.key))
}

function propValue(node: Node | undefined, name: string): Node | undefined {
  // First-wins on duplicate keys, matching xcstringstool -- not JSON.parse.
  return objectProps(node).find((prop) => prop.key === name)?.value
}

const NOT_SHIPPED = new Set(['comment', 'isCommentAutoGenerated'])

/**
 * Record every name declared twice in one object below an entry: a second
 * `"de"` block, a second plural `"one"`, a second `"value"`.
 *
 * Xcode keeps the first and silently drops the rest, so a merge that left an
 * empty German block ahead of the translated one ships an empty string while
 * the linter -- which read the last copy -- said 100%. Only the entry key
 * itself used to be checked.
 *
 * @param path where `node` is, relative to the entry: `''` for the entry
 */
function noteRepeats(node: Node | undefined, path: string, r: EntryReader): void {
  const first = new Map<string, ObjectProp>()
  for (const prop of objectProps(node)) {
    // Comments never ship, so two of them cost nothing worth blocking on.
    if (NOT_SHIPPED.has(prop.key)) continue
    const earlier = first.get(prop.key)
    if (!earlier) {
      first.set(prop.key, prop)
      continue
    }
    // A repeated language block belongs to that language.
    const language =
      r.language ?? (path === 'localizations' ? canonicalLanguage(prop.key) : undefined)
    r.duplicates.push({
      key: r.key,
      loc: locOf(prop, r),
      firstLoc: locOf(earlier, r),
      ...(language === undefined ? {} : { language }),
      path: path === '' ? prop.key : `${path}.${prop.key}`,
      kept: 'first',
    })
  }
}

function stringProp(node: Node | undefined, name: string): string | undefined {
  const value = propValue(node, name)
  return value && value.type === 'string' && typeof value.value === 'string'
    ? value.value
    : undefined
}

function boolProp(node: Node | undefined, name: string): boolean | undefined {
  const value = propValue(node, name)
  return value && value.type === 'boolean' && typeof value.value === 'boolean'
    ? value.value
    : undefined
}

function numberProp(node: Node | undefined, name: string): number | undefined {
  const value = propValue(node, name)
  return value && value.type === 'number' && typeof value.value === 'number'
    ? value.value
    : undefined
}
