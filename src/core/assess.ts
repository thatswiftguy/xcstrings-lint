import { requiredPluralCategories } from './cldr-plurals.js'
import { BASE } from './language.js'
import { isFormatString, parseFormatSpecifiers } from './parse/format-specifiers.js'
import { collectLeaves, findVariationGroups, leafLabel, leafPathLabel } from './parse/value-node.js'
import {
  STATE_PRECEDENCE,
  type Catalog,
  type CatalogEntry,
  type CatalogFormat,
  type LanguageCode,
  type Leaf,
  type Localization,
  type SourceLocation,
  type StateIssueClass,
  type Substitution,
  type ValueNode,
  type VariationStep,
} from './types.js'

/**
 * The reading of one catalog that every check shares.
 *
 * Working out what a `(key, language)` pair actually says is the expensive part
 * -- it walks the variation tree and the substitution table -- and four
 * different checks plus the coverage figure all need the answer. Doing it once,
 * here, is what keeps the rules cheap and, more importantly, keeps them
 * agreeing with each other: the percentage and the issue list are computed from
 * the same assessment, so they can never tell two different stories.
 */

/** One state class a pair qualifies for, at the first place it does. */
export interface StateCandidate {
  class: StateIssueClass
  loc: SourceLocation
  detail?: string
}

/**
 * Assessment of one (key, language) pair.
 *
 * `stateClass` is the single winning class after precedence -- a unit that is
 * both `new` and `empty` is reported once, not twice, or the totals lie.
 */
export interface PairAssessment {
  language: LanguageCode
  stateClass?: StateIssueClass
  detail?: string
  loc: SourceLocation
  /**
   * Every class the pair qualifies for, in precedence order, one each. The
   * state rule reports the most severe one the config has switched on, the
   * first of those in precedence: picking the winner here, blind to the
   * config, let `empty: off` -- or `empty` at warn -- hide a `new` string the
   * user had asked to fail on.
   */
  stateCandidates: StateCandidate[]
  /** Whether this pair counts toward coverage. `needs_review` still does. */
  complete: boolean
  /** Every concrete string in this language, variations and substitutions included. */
  leaves: Leaf[]
  /**
   * For each of this language's substitutions, the source substitution it
   * translates: the one of the same name, or for a stringsdict variable a
   * translator renamed, the one at the same argument. A substitution with no
   * counterpart is not in here.
   */
  substitutionSources: ReadonlyMap<string, string>
}

export interface SourceReference {
  /**
   * Every source string: the localization's own leaves first, then each
   * substitution's, tagged with its name.
   */
  leaves: Leaf[]
  substitutions: Record<string, Substitution> | undefined
  /**
   * False when we could not establish what the source string actually is. The
   * format check stays silent rather than comparing against a guess.
   */
  reliable: boolean
  /** True when the source language has an explicit localization block. */
  explicit: boolean
}

export interface EntryAssessment {
  entry: CatalogEntry
  source: SourceReference
  /** One per target language, in the order the targets were given. */
  pairs: PairAssessment[]
  /**
   * The first empty string in the source language's own localization,
   * substitution branches included. It ships as "" to the people using the
   * app in that language, so it is an `empty` issue of the source language --
   * kept apart from `pairs` because the source is never a coverage target.
   */
  sourceEmpty?: Leaf
}

export interface CatalogAssessment {
  catalog: Catalog
  sourceLanguage: LanguageCode
  /**
   * The language the source strings are written in, for looking up its
   * grammar: the source language, or for a table translated from Base.lproj,
   * the development language. CLDR knows no `Base`, so a Base.lproj plural
   * short of a category English needs went unchecked.
   */
  sourceLocale: LanguageCode
  /** Target languages assessed for this catalog, sorted, source excluded. */
  targets: LanguageCode[]
  /** Entries in scope: translatable and not ignored. */
  entries: EntryAssessment[]
}

export interface AssessOptions {
  sourceLanguage: LanguageCode
  /** The scan's development language: what Base.lproj is written in. */
  developmentLanguage: LanguageCode
  targets: LanguageCode[]
  /** Returns true for a key the user asked us to skip. */
  ignoresKey: (key: string) => boolean
}

export function assessCatalog(catalog: Catalog, options: AssessOptions): CatalogAssessment {
  const { sourceLanguage, ignoresKey } = options
  const sourceLocale = sourceLanguage === BASE ? options.developmentLanguage : sourceLanguage
  const targets = options.targets.filter((language) => language !== sourceLanguage).sort()

  const entries: EntryAssessment[] = []
  for (const entry of catalog.entries) {
    if (!entry.shouldTranslate || ignoresKey(entry.key)) continue

    const source = sourceReference(entry, sourceLanguage, catalog.format)
    const sourceEmpty = localizationLeaves(entry, sourceLanguage).find(
      (leaf) => leaf.unit.value === '',
    )
    entries.push({
      entry,
      source,
      pairs: targets.map((language) => assessPair(entry, language, source, catalog.format)),
      ...(sourceEmpty ? { sourceEmpty } : {}),
    })
  }

  return { catalog, sourceLanguage, sourceLocale, targets, entries }
}

/**
 * Every concrete string in a localization, substitution branches included,
 * each tagged with the substitution it is in.
 */
export function localizationLeaves(entry: CatalogEntry, language: LanguageCode): Leaf[] {
  const localization = entry.localizations[language]
  if (!localization) return []
  return [...collectLeaves(localization), ...substitutionLeaves(localization.substitutions)]
}

function substitutionLeaves(substitutions: Record<string, Substitution> | undefined): Leaf[] {
  return Object.entries(substitutions ?? {}).flatMap(([substitution, node]) =>
    collectLeaves(node).map((leaf) => ({ ...leaf, substitution })),
  )
}

function assessPair(
  entry: CatalogEntry,
  language: LanguageCode,
  source: SourceReference,
  format: CatalogFormat,
): PairAssessment {
  const localization = entry.localizations[language]
  if (!localization) return missingPair(language, entry.loc)

  const direct = collectLeaves(localization)
  const all = localizationLeaves(entry, language)
  if (all.length === 0) return missingPair(language, localization.loc)

  const substitutionSources = matchSubstitutions(source, direct, localization.substitutions)
  const candidates: StateCandidate[] = []

  // The branches it does have are still read: with `missing` switched off,
  // one of them marked new is what there is to report.
  const sourceRoot = source.leaves.filter((leaf) => leaf.substitution === undefined)
  const counted = pluralThroughSubstitution(sourceRoot, localization, direct, substitutionSources)
  const rootAbsent = counted
    ? absentBranches(sourceRoot, counted.paths, counted.node, language).map(
        (label) => `${counted.name} / ${label}`,
      )
    : absentBranches(
        sourceRoot,
        direct.map((leaf) => leaf.path),
        localization,
        language,
        localization.flatFallback === true,
      )
  // A stringsdict entry with no NSStringLocalizedFormatKey has its plural
  // forms and nothing to put them in: Foundation throws when it is looked up.
  // That is so whatever the source says, and in a table with no source file
  // too, where an identifier key has no source string to compare with. With
  // no leaves at all the pair is already missing, so an empty `direct` here
  // means substitutions and nothing else.
  const noFormat = direct.length === 0
  // The same one level down: a device or width branch with no format string
  // of its own throws on that device. Its branches are then no more missing
  // than the branch itself.
  const hollow = noFormat || format === 'xcstrings' ? [] : hollowBranches(localization)
  const inHollow = (label: string): boolean =>
    hollow.some((branch) => label === branch || label.startsWith(`${branch} / `))
  // One set: a plural short of `other` is short of it whichever way it is read.
  const absent = [
    ...new Set([
      ...rootAbsent,
      ...absentSubstitutionBranches(source, localization, direct, substitutionSources, language),
    ]),
  ].filter((label) => !inHollow(label))
  const gaps = [
    ...(absent.length > 0 ? [`missing ${absent.join(', ')}`] : []),
    ...(noFormat ? ['no format string for its substitutions'] : []),
    ...hollow.map((branch) => `${branch} has no format string`),
    ...(format === 'xcstrings' ? variedFallbacks(localization) : []).map(
      (branch) => `${branch} cannot vary further (xcstringstool refuses the catalog)`,
    ),
    ...undefinedSubstitutions(direct, localization.substitutions).map(
      ({ name }) => `%#@${name}@ names no substitution`,
    ),
  ]
  if (gaps.length > 0) {
    candidates.push({ class: 'missing', loc: localization.loc, detail: gaps.join('; ') })
  }

  for (const leaf of all) {
    const where = leafLabel(leaf) || undefined
    if (leaf.unit.value === '') {
      candidates.push({ class: 'empty', loc: leaf.loc, ...(where ? { detail: where } : {}) })
    }
    if (leaf.unit.state === 'new') {
      candidates.push({ class: 'new', loc: leaf.loc, ...(where ? { detail: where } : {}) })
    } else if (leaf.unit.state === 'needs_review') {
      candidates.push({ class: 'needsReview', loc: leaf.loc, ...(where ? { detail: where } : {}) })
    } else if (leaf.unit.state === 'stale') {
      candidates.push({ class: 'stale', loc: leaf.loc, ...(where ? { detail: where } : {}) })
    }
  }

  // The first place each class occurs, in precedence order.
  const stateCandidates = STATE_PRECEDENCE.map((cls) => candidates.find((c) => c.class === cls)).filter(
    (c): c is StateCandidate => c !== undefined,
  )
  const [winner] = stateCandidates

  // Whatever the config reports, so coverage never depends on it.
  // `needs_review` has a real value in it, so it still counts as translated --
  // the same call Xcode's own completion percentage makes.
  const complete = !stateCandidates.some(
    (c) => c.class === 'missing' || c.class === 'empty' || c.class === 'new',
  )

  const pair = { stateCandidates, complete, leaves: all, substitutionSources }
  if (!winner) return { language, loc: localization.loc, ...pair }
  return {
    language,
    stateClass: winner.class,
    ...(winner.detail === undefined ? {} : { detail: winner.detail }),
    loc: winner.loc,
    ...pair,
  }
}

/**
 * The `device.other` branches that vary further: by plural, or through a
 * substitution. xcstringstool refuses the catalog ("Fallback value cannot be
 * further varied"), whether or not the source varies by device; the plain
 * string it takes there is what every unlisted device shows.
 */
function variedFallbacks(node: ValueNode): string[] {
  const varied: string[] = []
  for (const { path, group } of findVariationGroups(node, 'device')) {
    const fallback = Object.hasOwn(group.branches, 'other') ? group.branches.other : undefined
    if (!fallback) continue
    const substituted =
      fallback.unit !== undefined &&
      parseFormatSpecifiers(fallback.unit.value).some((s) => s.kind === 'substitution')
    if ((fallback.variations?.length ?? 0) > 0 || substituted) {
      varied.push(leafPathLabel([...path, { kind: 'device', branch: 'other' }]))
    }
  }
  return varied
}

/**
 * The device and width branches of a stringsdict entry with nothing in them,
 * by label: one with no NSStringLocalizedFormatKey, whose plural forms the
 * reader files apart because nothing shows them.
 */
function hollowBranches(node: ValueNode): string[] {
  const hollow: string[] = []
  for (const kind of ['device', 'width'] as const) {
    for (const { path, group } of findVariationGroups(node, kind)) {
      for (const [branch, child] of Object.entries(group.branches)) {
        if (child.unit || child.set || (child.variations?.length ?? 0) > 0) continue
        hollow.push(leafPathLabel([...path, { kind, branch }]))
      }
    }
  }
  return hollow
}

/**
 * Pair each of a translation's substitutions with the source substitution it
 * translates.
 *
 * By name, which is what Xcode writes in every language. A stringsdict
 * variable is the translator's to name, though, and one renamed is still the
 * same argument: matched by the argument each format string reads it at. In
 * a catalog that is its argNum, not where it is written: xcstringstool
 * compiles German `%#@fotos@ von %@` with argNum 2 to `%2$#@fotos@ von %@`,
 * which translates an English `%@ has %#@photos@`.
 */
function matchSubstitutions(
  source: SourceReference,
  targetRoot: Leaf[],
  substitutions: Record<string, Substitution> | undefined,
): Map<string, string> {
  const sources = source.substitutions ?? {}
  const matched = new Map<string, string>()
  const renamed: string[] = []
  for (const name of Object.keys(substitutions ?? {})) {
    if (Object.hasOwn(sources, name)) matched.set(name, name)
    else renamed.push(name)
  }
  if (renamed.length === 0) return matched

  const taken = new Set(matched.values())
  const sourceRoot = source.leaves.filter((leaf) => leaf.substitution === undefined)
  const sourcePositions = [...referencedPositions(sourceRoot, source.substitutions)].filter(
    ([name]) => Object.hasOwn(sources, name) && !taken.has(name),
  )
  const targetPositions = referencedPositions(targetRoot, substitutions)
  for (const name of renamed) {
    const position = targetPositions.get(name)
    const counterparts = sourcePositions.filter(([, at]) => at === position)
    const [only] = counterparts
    if (counterparts.length !== 1 || !only || taken.has(only[0])) continue
    matched.set(name, only[0])
    taken.add(only[0])
  }
  return matched
}

/**
 * The argument each `%#@name@` in these strings reads, by name; the first
 * wins. Read as the format check reads them, so the two agree on which
 * substitution translates which.
 */
function referencedPositions(
  leaves: Leaf[],
  substitutions: Record<string, Substitution> | undefined,
): Map<string, number> {
  const positions = new Map<string, number>()
  for (const leaf of leaves) {
    for (const specifier of parseFormatSpecifiers(leaf.unit.value, { substitutions })) {
      const name = specifier.substitutionName
      if (specifier.kind === 'substitution' && name !== undefined && !positions.has(name)) {
        positions.set(name, specifier.position)
      }
    }
  }
  return positions
}

/**
 * The branches a translation lacks, by label.
 *
 * Every branch the source defines must exist in the target: a German string
 * that covers `device.iphone` but not `device.ipad` is half-translated. Plural
 * branches are the exception, because their names are grammar, and each
 * language has its own. Japanese has only `other`, so the `one` an English
 * source needs is no gap in it -- and Xcode writes a Japanese plural with
 * `other` alone. Holding every language to the source's categories called
 * that `missing` and counted it untranslated. So a plural branch is required
 * when the target's language uses its category (CLDR), and for a language we
 * have no data for, whenever the source has it. The categories a language
 * needs beyond the source's are the plural-coverage check's to report.
 *
 * Width breakpoints are per language too: Xcode migrates each language's
 * stringsdict widths as they are, and the runtime picks the variant nearest
 * the width it has, so German at {1, 50} against English at {1, 20} is
 * complete. Width steps are left out of the comparison; every leaf under them
 * is still checked for its state and its specifiers.
 *
 * A translation may also vary by device where the source does not: the
 * runtime picks its device branch, then the plural form in it. A source
 * branch with no device step is then wanted under each of the translation's
 * device branches. Comparing whole paths made a complete German
 * `device.iphone / plural.one` "missing plural.one". Such a group still
 * needs `other`, which every device it does not list shows, unless it lists
 * them all. Device branches the source does have are still matched exactly.
 *
 * Two things hold whatever the language. A plural group needs `other`, which
 * Foundation falls back to and shows "(null)" without. And a language whose
 * only category is `other` may not vary by plural at all: its plain string
 * is its `other` form.
 *
 * `fallback`: a legacy table's `.strings` file has the key too, which is what
 * a device the stringsdict's device rule does not list shows -- a plain
 * `device.other`, and no plural.
 */
function absentBranches(
  sourceLeaves: Leaf[],
  targetPaths: VariationStep[][],
  target: ValueNode | undefined,
  language: LanguageCode,
  fallback = false,
): string[] {
  const { categories, known } = requiredPluralCategories(language)
  const uses = (category: string): boolean =>
    category === 'other' || !known || (categories as readonly string[]).includes(category)
  const onlyOther = known && categories.length === 1

  const has = (present: ReadonlySet<string>, path: VariationStep[]): boolean =>
    present.has(shapeLabel(path)) ||
    (onlyOther &&
      present.has(shapeLabel(path.filter((s) => s.kind !== 'plural' || s.branch !== 'other'))))
  const present = new Set(targetPaths.map(shapeLabel))
  // The target's shapes under each of its device branches, by those branches'
  // label; '' when it does not vary by device.
  const byDevice = new Map<string, Set<string>>()
  for (const path of targetPaths) {
    const device = leafPathLabel(path.filter((step) => step.kind === 'device'))
    const shapes = byDevice.get(device) ?? new Set<string>()
    shapes.add(shapeLabel(path.filter((step) => step.kind !== 'device')))
    byDevice.set(device, shapes)
  }
  if (byDevice.size === 0) byDevice.set('', new Set())

  const wanted = sourceLeaves
    .map(({ path }) => path)
    .filter((path) => shapeLabel(path) !== '')
    .filter((path) => !path.some((step) => step.kind === 'plural' && !uses(step.branch)))
  const onDevice = (path: VariationStep[]): boolean => path.some((step) => step.kind === 'device')

  const absent = new Set<string>()
  for (const path of wanted) {
    if (!onDevice(path) || has(present, path)) continue
    const label = shapeLabel(path)
    if (!(fallback && label === 'device.other')) absent.add(label)
  }
  // A device group the translation adds to a source that has none: a device
  // it does not list shows its `other` branch, and with none Foundation
  // finds no string at all -- the app shows the key -- unless the group
  // lists every device. With no source to go by, which devices the app runs
  // on is anyone's guess, so a group without `other` is left alone.
  const added = sourceLeaves.length > 0 && !sourceLeaves.some((leaf) => onDevice(leaf.path))
  if (added) {
    for (const group of target?.variations ?? []) {
      if (group.kind !== 'device' || Object.hasOwn(group.branches, 'other')) continue
      if (DEVICE_CLASSES.every((device) => Object.hasOwn(group.branches, device))) continue
      const shapes = [...new Set(wanted.map(shapeLabel))]
      if (shapes.length === 0 && !fallback) absent.add('device.other')
      for (const shape of shapes) absent.add(`device.other / ${shape}`)
    }
  }
  for (const [device, shapes] of byDevice) {
    for (const path of wanted) {
      if (onDevice(path) || has(shapes, path)) continue
      const label = shapeLabel(path)
      absent.add(device === '' ? label : `${device} / ${label}`)
    }
  }
  for (const found of findVariationGroups(target, 'plural')) {
    if ('other' in found.group.branches) continue
    absent.add(shapeLabel([...found.path, { kind: 'plural', branch: 'other' }]))
  }
  return [...absent]
}

/** Every device class a String Catalog or stringsdict device rule can name. */
const DEVICE_CLASSES = ['iphone', 'ipod', 'ipad', 'mac', 'appletv', 'applewatch', 'applevision']

/**
 * The branches a translation's substitutions lack, by label.
 *
 * The same rule as for the localization's own branches, for each substitution
 * the source's format string uses, against the one translating it. Branch for
 * branch, a German `files` with `one` alone shows "(null)" for 5 files just as
 * a plural on the localization would, and it was only a plural-coverage
 * warning -- with no warning at all in a language we have no plural data for.
 *
 * A translation whose format string does not use the substitution at all said
 * it another way; that is a plain string, as far as this goes -- unless it
 * varies by plural itself where the substitution is the only number the
 * source reads. Then its own plural is the substitution's, and its own
 * branches are held to the substitution's: German `variations.plural` for an
 * English `%#@files@` compiles and prints "1 Datei" and "5 Dateien", and was
 * "missing files / plural.one, files / plural.other".
 *
 * A substitution the translation uses and the source does not -- under a
 * plain source string, or in a table with no source file -- has no source
 * branches to be held to, but its plural still needs `other`, as one on the
 * localization does.
 */
function absentSubstitutionBranches(
  source: SourceReference,
  localization: Localization,
  direct: Leaf[],
  substitutionSources: ReadonlyMap<string, string>,
  language: LanguageCode,
): string[] {
  const translating = new Map<string, string>()
  for (const [target, from] of substitutionSources) translating.set(from, target)
  const references = reachedSubstitutions(direct, localization.substitutions)
  const referenced = new Set(references.map(({ name }) => name))

  const absent: string[] = []
  const checked = new Set<string>()
  const sourceRoot = source.leaves.filter((leaf) => leaf.substitution === undefined)
  const atRoot = new Set(
    referencedSubstitutions(sourceRoot, source.substitutions).map(({ name }) => name),
  )
  for (const { name: from } of reachedSubstitutions(sourceRoot, source.substitutions)) {
    const name = translating.get(from)
    // One the source shows only inside another's branches is held to the
    // translation's of the same name. A translation without one may say
    // that count another way, which the format check reads; one that names
    // it with nothing behind it is reported as that.
    if (name === undefined && !atRoot.has(from)) continue
    // Referenced but not defined: reported as such, not branch by branch.
    if (name === undefined && referenced.has(from)) continue
    if (name !== undefined) checked.add(name)
    const sourceLeaves = source.leaves.filter((leaf) => leaf.substitution === from)
    if (name === undefined && soleCount(sourceRoot) === from && variesByPlural(direct)) {
      const paths = direct.map((leaf) => leaf.path)
      absent.push(...absentBranches(sourceLeaves, paths, localization, language))
      continue
    }
    const node = name === undefined ? undefined : localization.substitutions?.[name]
    const paths = node ? collectLeaves(node).map((leaf) => leaf.path) : [[]]
    for (const label of absentBranches(sourceLeaves, paths, node, language)) {
      absent.push(`${name ?? from} / ${label}`)
    }
  }

  // Only the ones a format string reaches: a substitution nothing references
  // is never shown, so its forms cannot be missing from anything. One named
  // only in another's branches is shown all the same, and without `other`
  // "5 Dateien in (null)".
  for (const { name, defined } of references) {
    if (!defined || checked.has(name)) continue
    const node = localization.substitutions?.[name]
    for (const label of absentBranches([], [], node, language)) absent.push(`${name} / ${label}`)
  }
  return absent
}

/**
 * The substitution a translation says a source plural through: German
 * `%#@files@` with `one` and `other` for an English `variations.plural`. It
 * is held to the source's plural branches in place of its own format string,
 * which was "missing plural.one, plural.other" -- though it compiles and
 * prints "1 Datei" and "5 Dateien". The mirror image of the translation
 * that varies by plural where the source uses a substitution.
 */
function pluralThroughSubstitution(
  sourceRoot: Leaf[],
  localization: Localization,
  direct: Leaf[],
  substitutionSources: ReadonlyMap<string, string>,
): { name: string; node: Substitution; paths: VariationStep[][] } | undefined {
  if (!variesByPlural(sourceRoot)) return undefined
  const name = soleCount(direct)
  // One the source has too is checked against the source's own.
  if (name === undefined || substitutionSources.has(name)) return undefined
  const table = localization.substitutions ?? {}
  const node = Object.hasOwn(table, name) ? table[name] : undefined
  const paths = collectLeaves(node).map((leaf) => leaf.path)
  // With nothing in it, it names no substitution, and is reported as that.
  return node && paths.length > 0 ? { name, node, paths } : undefined
}

/**
 * The substitution a string is a plural through, when it is the only number
 * the string reads: `%#@files@`, `Found %#@files@` or
 * `%1$@ uploaded %2$#@photos@`, never `%1$lld of %2$#@files@`. A plural on a
 * localization varies by the one number its string reads -- xcstringstool
 * infers it, and with two numbers refuses to guess -- so for these the
 * substitution and a plural on the localization say the same thing.
 */
function soleCount(root: Leaf[]): string | undefined {
  const [only, ...rest] = root
  if (!only || rest.length > 0 || only.path.length > 0) return undefined
  let name: string | undefined
  for (const specifier of parseFormatSpecifiers(only.unit.value)) {
    if (specifier.kind === 'substitution' && name === undefined) {
      name = specifier.substitutionName
      continue
    }
    const text = specifier.typeClass === 'object' || specifier.typeClass === 'string'
    if (specifier.kind !== 'conversion' || !text || specifier.consumesExtraArgs) return undefined
  }
  return name
}

function variesByPlural(leaves: Leaf[]): boolean {
  return leaves.some((leaf) => leaf.path.some((step) => step.kind === 'plural'))
}

/**
 * Every substitution these strings reference, as the name it is filed under:
 * a stringsdict device branch files its plurals as `name (device.iphone)`.
 * A reference in a string whose own node varies by plural is to that plural
 * -- a stringsdict device branch with one plural reads as exactly that.
 */
function referencedSubstitutions(
  leaves: Leaf[],
  substitutions: Record<string, Substitution> | undefined,
): SubstitutionReference[] {
  const seen = new Map<string, SubstitutionReference>()
  for (const leaf of leaves) {
    const depth = leaf.path.length
    const label = leafPathLabel(leaf.path)
    const variesByPlural = leaves.some(
      (other) =>
        other.path.length > depth &&
        other.path[depth]?.kind === 'plural' &&
        leafPathLabel(other.path.slice(0, depth)) === label,
    )
    for (const specifier of parseFormatSpecifiers(leaf.unit.value)) {
      const name = specifier.substitutionName
      if (specifier.kind !== 'substitution' || name === undefined) continue
      const table = substitutions ?? {}
      const scoped = `${name} (${label})`
      const filed = depth > 0 && Object.hasOwn(table, scoped) ? scoped : name
      const node = Object.hasOwn(table, filed) ? table[filed] : undefined
      const defined = variesByPlural || (node !== undefined && collectLeaves(node).length > 0)
      const first = seen.get(filed)
      seen.set(filed, {
        name: filed,
        reference: name,
        leaf: first?.leaf ?? leaf,
        defined: (first?.defined ?? false) || defined,
      })
    }
  }
  return [...seen.values()]
}

/**
 * Every substitution these strings reach: each one they reference, and each
 * one referenced in the branches of one reached -- `%arg files in
 * %#@folders@` reaches `folders`. A reference in a branch is looked up where
 * the substitution itself was: a stringsdict device branch files both of its
 * plurals under its own label.
 */
function reachedSubstitutions(
  leaves: Leaf[],
  substitutions: Record<string, Substitution> | undefined,
): SubstitutionReference[] {
  const table = substitutions ?? {}
  const reached = new Map<string, SubstitutionReference>()
  const queue = referencedSubstitutions(leaves, substitutions)
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (reached.has(next.name)) continue
    reached.set(next.name, next)
    const node = Object.hasOwn(table, next.name) ? table[next.name] : undefined
    // Under the device or width branch the substitution is in, named for it.
    const at = next.leaf.path
    const branches = collectLeaves(node).map((leaf) => ({
      ...leaf,
      path: at,
      substitution: next.reference,
    }))
    queue.push(...referencedSubstitutions(branches, substitutions))
  }
  return [...reached.values()]
}

/** A substitution some format string references. */
export interface SubstitutionReference {
  /** The name it is filed under, device-scoped for a stringsdict device branch. */
  name: string
  /** The name as the format string writes it, in `%#@name@`. */
  reference: string
  /** The first string that references it. */
  leaf: Leaf
  /** Whether there is a substitution with something in it behind the reference. */
  defined: boolean
}

/**
 * `%#@name@` references with nothing behind them, in a format string or in
 * the branches of a substitution it reaches. Foundation shows the token as
 * typed -- `%#@files@` -- and xcstringstool refuses the catalog; a
 * stringsdict variable whose branches it cannot read is the same.
 */
export function undefinedSubstitutions(
  direct: Leaf[],
  substitutions: Record<string, Substitution> | undefined,
): SubstitutionReference[] {
  return reachedSubstitutions(direct, substitutions).filter(({ defined }) => !defined)
}

/** A leaf's label with its width steps left out, which every language sets for itself. */
function shapeLabel(path: VariationStep[]): string {
  return leafPathLabel(path.filter((step) => step.kind !== 'width'))
}

/** A pair with no string at all in the language. */
function missingPair(language: LanguageCode, loc: SourceLocation): PairAssessment {
  return {
    language,
    stateClass: 'missing',
    loc,
    stateCandidates: [{ class: 'missing', loc }],
    complete: false,
    leaves: [],
    substitutionSources: new Map(),
  }
}

/**
 * Pick the source string a given target leaf says the same thing as: the
 * same branch where the source has it. Polish `few` has no English
 * counterpart, so it falls back to the source's `other` branch. The format
 * check holds every plural branch to `other` instead; see
 * specifierReferenceFor.
 *
 * A branch of a substitution is held to the branches of the source
 * substitution it translates -- `sourceSubstitution`, or by default the one of
 * the same name -- and never to the format string or another substitution:
 * `%arg Ordner` reads one argument, and compared with
 * `%1$#@files@ in %2$#@folders@` it was "missing" the second. With no such
 * source substitution there is nothing to compare it with.
 */
export function referenceLeafFor(
  sourceLeaves: Leaf[],
  target: Leaf | Leaf['path'],
  sourceSubstitution?: string,
): Leaf | undefined {
  const { path: targetPath, substitution } = Array.isArray(target)
    ? { path: target, substitution: undefined }
    : target
  const name = substitution === undefined ? undefined : (sourceSubstitution ?? substitution)
  const pool = sourceLeaves.filter((leaf) => leaf.substitution === name)

  const label = leafPathLabel(targetPath)
  const exact = pool.find((leaf) => leafPathLabel(leaf.path) === label)
  if (exact) return exact

  // German at width 50 is the same string as English at width 20, on the same
  // device and plural branch -- not whatever the source lists first.
  const shape = shapeLabel(targetPath)
  const sameShape = pool.find((leaf) => shapeLabel(leaf.path) === shape)
  if (sameShape) return sameShape

  const last = targetPath[targetPath.length - 1]
  if (last?.kind === 'plural') {
    const sibling = leafPathLabel([...targetPath.slice(0, -1), { kind: 'plural', branch: 'other' }])
    const match = pool.find((leaf) => leafPathLabel(leaf.path) === sibling)
    if (match) return match
  }

  return pool[0]
}

/**
 * Pick the source string a target leaf's format specifiers are held to.
 *
 * As referenceLeafFor, except that a plural branch is held to the source's
 * `other` form, whatever its own category. Categories cover different numbers
 * in each language -- English `one` is 1, Russian `one` is 1, 21 and 31 -- so
 * "One message" leaves the number out where the Russian `one` must show it,
 * and comparing the two branches by name blamed the correct Russian string
 * for a %lld "the source does not have". `other` carries every argument. The
 * same goes for a translation that does not vary by plural where the source
 * does: Japanese has only that form.
 */
export function specifierReferenceFor(
  sourceLeaves: Leaf[],
  target: Leaf,
  sourceSubstitution?: string,
): Leaf | undefined {
  const name =
    target.substitution === undefined ? undefined : (sourceSubstitution ?? target.substitution)
  const structure = (path: VariationStep[]): string =>
    leafPathLabel(path.filter((step) => step.kind !== 'plural' && step.kind !== 'width'))
  const wanted = structure(target.path)
  const same = sourceLeaves.filter(
    (leaf) => leaf.substitution === name && structure(leaf.path) === wanted,
  )
  const plural = same.filter((leaf) => leaf.path.some((step) => step.kind === 'plural'))
  if (plural.length === 0) return referenceLeafFor(sourceLeaves, target, sourceSubstitution)
  const other = plural.find((leaf) =>
    leaf.path.every((step) => step.kind !== 'plural' || step.branch === 'other'),
  )
  return other ?? referenceLeafFor(sourceLeaves, target, sourceSubstitution)
}

/**
 * Work out the source string for an entry.
 *
 * The source language often has no `localizations` block at all, because with
 * literal keys the key *is* the English text. Falling back to the key is right
 * in that case and wrong for semantic keys like `payment_cvv_hint`, where the
 * key is an identifier -- comparing specifiers against it would invent a
 * mismatch for every translation that legitimately interpolates a value. So we
 * only trust the key when it is a format string or plainly text.
 */
export function sourceReference(
  entry: CatalogEntry,
  sourceLanguage: LanguageCode,
  format?: CatalogFormat,
): SourceReference {
  const localization = entry.localizations[sourceLanguage]
  if (localization) {
    const leaves = collectLeaves(localization)
    if (leaves.length > 0) {
      return {
        // With the substitutions' branches: two plurals that share the root
        // `%#@count@` say different things in their branches.
        leaves: [...leaves, ...substitutionLeaves(localization.substitutions)],
        substitutions: localization.substitutions,
        reliable: true,
        explicit: true,
      }
    }
  }

  // Read the way the format check reads a string: `Up to 50% off` is prose,
  // not a source with a `% o` in it. And a key that is the source text
  // itself -- `Text("Delete this photo?")` -- is a source with no arguments:
  // a translation that adds a %@ to it shows "%@ löschen?". Not trusting it
  // left every translation of every such key unchecked.
  const text = format === 'xcstrings' && !keyIsAnIdentifier(entry, format)
  if (text || isFormatString(entry.key)) {
    return {
      leaves: [{ path: [], unit: { state: 'translated', value: entry.key }, loc: entry.loc }],
      substitutions: undefined,
      reliable: true,
      explicit: false,
    }
  }

  return { leaves: [], substitutions: undefined, reliable: false, explicit: false }
}

/**
 * Whether the key is an identifier rather than the source string itself.
 *
 * The orphan-key check and the source reference both go by this, so they
 * never disagree about which keys are text.
 *
 * `payment_cvv_hint` is an identifier and needs an English string somewhere.
 * `"You have %lld unread"` is the English string, and asking for another copy
 * of it would be nonsense.
 *
 * Xcode's extraction state says most of it. With none, Xcode pulled the key
 * out of code -- `Text("Cancel")` -- so the key is the text unless it is
 * unmistakably an identifier: `Cancel`, `Done` and `Settings…` are words,
 * and treating every key without a space as an identifier flagged each
 * one-word button in a catalog, and pushed real warnings out of the ten
 * annotations GitHub shows. `manual` and `migrated` keys are looked up by
 * name, so any key without a space is one. `extracted_with_value` keys
 * carry their own text, and `stale` ones are reported as stale.
 */
export function keyIsAnIdentifier(entry: CatalogEntry, format: CatalogFormat): boolean {
  if (format !== 'xcstrings') return true
  if (/\s/.test(entry.key)) return false
  // A key that is a format string is the text.
  if (isFormatString(entry.key)) return false
  switch (entry.extractionState) {
    case 'manual':
    case 'migrated':
      return true
    case undefined:
      return IDENTIFIER.test(entry.key)
    default:
      return false
  }
}

/**
 * `profile_title`, `settings.title`, `welcomeMessage`. Not `Wi-Fi`, `macOS`,
 * `iPhone` or `Done.`, which are text.
 */
const IDENTIFIER = /^(?:[A-Za-z0-9]+(?:[._][A-Za-z0-9]+)+|[a-z]{2,}(?:[A-Z][a-z0-9]+)+)$/
