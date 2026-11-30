import type { AnalysisResult } from './analyze.js'
import { localizationLeaves } from './assess.js'
import { leafLabel } from './parse/value-node.js'
import {
  STATE_ISSUE_CLASSES,
  STRUCTURAL_ISSUE_CLASSES,
  type CatalogEntry,
  type Issue,
  type IssueClass,
  type Leaf,
  type ReportedSeverity,
} from './types.js'

/**
 * Telling a developer which problems are theirs.
 *
 * The check always reads the whole repository -- the comparison never narrows
 * what gets looked at. All it does is answer the question a reviewer actually
 * asks in front of a long list: *did I do this?* Twenty-eight pre-existing gaps
 * and one new one is a very different conversation from twenty-nine gaps, and
 * without the split the new one is invisible.
 *
 * The comparison is semantic, never textual. Xcode rewrites large regions of
 * `.xcstrings` JSON on every build, so a text diff of these files is almost
 * pure noise; both sides are parsed into issue sets and the sets are compared.
 */

/**
 * Identity of an issue for comparison purposes.
 *
 * `missing`, `empty` and `new` share one identity per (catalog, key, language),
 * because they are mutually exclusive states of the same untranslated string --
 * a translation that goes from `new` to `empty` is still the same untranslated
 * string and must not register as a fresh regression. `needsReview` and
 * `stale` share another: those strings are translated, only flagged, so losing
 * one is a new gap rather than the same one in a different state.
 *
 * Every other class gets its own identity, because a format-specifier break in
 * an already-`needs_review` string is genuinely a new problem. Within a class,
 * a rule's `fingerprint` tells apart two issues on the same pair -- a crash in
 * `plural.other` is not the width warning already on `plural.one`. Never the
 * message or the location: both carry line numbers, and Xcode reflows the file.
 *
 * `catalog` stands in for the issue's own path when a base issue is matched
 * against a catalog this change moved.
 */
export function issueIdentity(issue: Issue, catalog: string = issue.catalog): string {
  // JSON-encoded so no separator can collide with a path, key or language.
  return JSON.stringify([
    catalog,
    issue.key,
    issue.language ?? null,
    identityGroup(issue.class),
    issue.fingerprint ?? null,
  ])
}

function identityGroup(issueClass: IssueClass): string {
  switch (issueClass) {
    case 'missing':
    case 'empty':
    case 'new':
      return 'incomplete'
    case 'needsReview':
    case 'stale':
      return 'flagged'
    default:
      return issueClass
  }
}

const SEVERITY_RANK: Record<ReportedSeverity, number> = { warn: 1, error: 2 }

export interface Comparison {
  /** Revision the working tree was compared against, e.g. `origin/main`. */
  baseLabel: string
  /** Issues at head that the base does not have. */
  newIssues: Issue[]
  /** Issues at head that the base has too. Never this change's fault. */
  preExisting: Issue[]
  /**
   * Issues the base had and head does not, nor anything worse in their place.
   * Shown as credit, never as a gate.
   */
  fixed: Issue[]
}

export interface CompareOptions {
  baseLabel: string
  /**
   * Base catalog path -> head catalog path, for the catalogs this change
   * moved. A moved catalog is the same catalog: without this, its whole
   * backlog read as new under the new path and as fixed under the old one.
   */
  renames?: ReadonlyMap<string, string>
}

/**
 * Split head's issues into new and pre-existing.
 *
 * Compared as multisets, not sets: once a pair had one duplicate declaration
 * or one broken plural branch, a second one used to match the first and pass
 * as pre-existing. Each base issue now vouches for one head issue at most.
 *
 * And only for one at most as severe as itself. A warning on the base does not
 * make an error on the same identity old news -- that is the change making it
 * worse, which is exactly what the gate is for. That holds inside the
 * untranslated group too: with `warnOn: [new]`, a `new` string can ship and an
 * empty one cannot, so emptying it is the change's doing.
 */
export function compareIssues(
  head: AnalysisResult,
  base: AnalysisResult,
  options: CompareOptions,
): Comparison {
  const unmatched = new Map<string, Issue[]>()
  for (const issue of base.issues) {
    const identity = issueIdentity(issue, options.renames?.get(issue.catalog))
    const pool = unmatched.get(identity)
    if (pool) pool.push(issue)
    else unmatched.set(identity, [issue])
  }

  // Errors claim their match first. A warning can be vouched for by a base
  // error, but an error only by an error, so letting a warning go first could
  // take the one base issue that would have made the error pre-existing.
  const bySeverity = [...head.issues].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  )
  const matched = new Set<Issue>()
  for (const issue of bySeverity) {
    const pool = unmatched.get(issueIdentity(issue))
    if (!pool) continue
    const rank = SEVERITY_RANK[issue.severity]
    // A base issue of the same severity before a more severe one, so that what
    // is left over -- and credited as fixed -- is what actually went away.
    let index = pool.findIndex((candidate) => SEVERITY_RANK[candidate.severity] === rank)
    if (index === -1) {
      index = pool.findIndex((candidate) => SEVERITY_RANK[candidate.severity] > rank)
    }
    if (index === -1) continue
    pool.splice(index, 1)
    matched.add(issue)
  }

  const newIssues = head.issues.filter((issue) => !matched.has(issue))
  const leftOver = [...unmatched.values()].flat()
  const worse = madeWorse(newIssues, leftOver, head, options.renames)
  const fixed = new Set(leftOver.filter((issue) => !worse.has(issue)))
  return {
    baseLabel: options.baseLabel,
    newIssues,
    preExisting: head.issues.filter((issue) => matched.has(issue)),
    fixed: base.issues.filter((issue) => fixed.has(issue)),
  }
}

/**
 * The base issues this change made worse rather than fixed.
 *
 * A problem made worse often has another identity than it had: a width
 * warning that becomes a crash has another fingerprint, and a needs_review
 * translation emptied or removed leaves the flagged group for the
 * untranslated one. Its base issue was then left over and credited as fixed
 * beside the new issue that replaced it -- "2 new issues ... 2 issues fixed
 * by this change", with nothing fixed. And where the identity is the same,
 * a warning cannot vouch for an error, so the warning was left over too.
 *
 * So each new issue accounts for one left-over base issue on the same pair,
 * of the same kind and no more severe than itself. One that was more severe
 * is still credited: a crash that becomes a width warning was fixed, and the
 * warning is new.
 *
 * A translation emptied or removed takes every problem inside it along, and
 * fixes none of them: a width warning, a plural short of a category, a copy
 * of the source. So a new untranslated issue on a pair accounts for every
 * left-over structural issue there no more severe than itself -- all of
 * them, since they all went at once. A crash whose translation is removed is
 * not credited either; nothing was repaired. A translation that is now
 * needs_review or stale is still there, and what was fixed in it counts.
 *
 * A translation that was partly untranslated on the base keeps its
 * untranslated issue, which is then not new. Its problems went with the text
 * the change removed or emptied all the same: each of them is not credited
 * where head has no text left for the pair, nor, for a format mismatch, in
 * the branch it was in. A fix in a branch that keeps its text still counts.
 */
function madeWorse(
  newIssues: Issue[],
  leftOver: Issue[],
  head: AnalysisResult,
  renames: ReadonlyMap<string, string> | undefined,
): Set<Issue> {
  const pools = new Map<string, Issue[]>()
  for (const issue of leftOver) {
    const site = issueSite(issue, renames?.get(issue.catalog))
    const pool = pools.get(site)
    if (pool) pool.push(issue)
    else pools.set(site, [issue])
  }

  const worse = new Set<Issue>()
  // Errors first, as in the matching: an error can account for a warning,
  // a warning never for an error.
  const bySeverity = [...newIssues].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  )
  for (const issue of bySeverity) {
    const pool = pools.get(issueSite(issue))
    if (!pool) continue
    // The closest by fingerprint, so that of two width warnings, the one in
    // the branch that now crashes is the one not credited.
    let best = -1
    let closest = -1
    pool.forEach((candidate, index) => {
      if (SEVERITY_RANK[candidate.severity] > SEVERITY_RANK[issue.severity]) return
      const shared = sharedParts(candidate.fingerprint, issue.fingerprint)
      if (shared > closest) [best, closest] = [index, shared]
    })
    const [base] = best === -1 ? [] : pool.splice(best, 1)
    if (base) worse.add(base)
  }

  const fresh = new Set(newIssues)
  const untranslated = new Map<string, number>()
  const stillUntranslated = new Map<string, { rank: number; issue: Issue }>()
  for (const issue of head.issues) {
    if (!INCOMPLETE_CLASSES.has(issue.class)) continue
    const pair = issuePair(issue)
    const rank = SEVERITY_RANK[issue.severity]
    if (fresh.has(issue)) {
      untranslated.set(pair, Math.max(untranslated.get(pair) ?? 0, rank))
    } else if (rank > (stillUntranslated.get(pair)?.rank ?? 0)) {
      stillUntranslated.set(pair, { rank, issue })
    }
  }
  const texts = headTexts(head)
  for (const issue of leftOver) {
    if (!STRUCTURAL_CLASSES.has(issue.class)) continue
    const pair = issuePair(issue, renames?.get(issue.catalog))
    const severity = SEVERITY_RANK[issue.severity]
    const rank = untranslated.get(pair)
    if (rank !== undefined && severity <= rank) {
      worse.add(issue)
      continue
    }
    const kept = stillUntranslated.get(pair)
    if (kept === undefined || severity > kept.rank) continue
    const left = texts(kept.issue)
    const branch = issueBranch(issue)
    const emptied = branch !== undefined && !left.some((leaf) => leafLabel(leaf) === branch)
    if (left.length === 0 || emptied) worse.add(issue)
  }
  return worse
}

/**
 * The translated strings at head, for the pair an issue is on. An untranslated
 * `new` placeholder is no text kept: a branch reset to one lost its problems
 * with its translation.
 */
function headTexts(head: AnalysisResult): (issue: Issue) => Leaf[] {
  const entries = new Map<string, Map<string, CatalogEntry>>()
  for (const catalog of head.catalogs) {
    const byKey = new Map<string, CatalogEntry>()
    for (const entry of catalog.entries) if (!byKey.has(entry.key)) byKey.set(entry.key, entry)
    entries.set(catalog.path, byKey)
  }
  return (issue) => {
    const entry = entries.get(issue.catalog)?.get(issue.key)
    if (entry === undefined || issue.language === undefined) return []
    return localizationLeaves(entry, issue.language).filter(
      (leaf) => leaf.unit.value !== '' && leaf.unit.state !== 'new',
    )
  }
}

/**
 * The branch an issue is in, when its fingerprint says: a format mismatch's
 * and a copy of the source's. Undefined for any other issue.
 */
function issueBranch(issue: Issue): string | undefined {
  if (issue.class !== 'identicalToSource') return mismatchBranch(issue)
  const [label] = parts(issue.fingerprint)
  if (label === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(label)
    return typeof parsed === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

const MISMATCH_KINDS = new Set(['missing', 'extra', 'type', 'width', 'malformed', 'substitution'])

/**
 * The branch a format mismatch is in, by the label its fingerprint starts
 * with: `["plural.one", 1, "width"]` is in `plural.one`, and `["", 1,
 * "type"]` in the string itself. Undefined for any other issue.
 */
function mismatchBranch(issue: Issue): string | undefined {
  if (issue.class !== 'formatSpecifier' || issue.fingerprint === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(issue.fingerprint)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return undefined
  const [label, position, kind] = parsed as unknown[]
  const mismatch =
    typeof position === 'number' && typeof kind === 'string' && MISMATCH_KINDS.has(kind)
  return mismatch && typeof label === 'string' ? label : undefined
}

const INCOMPLETE_CLASSES: ReadonlySet<IssueClass> = new Set(['missing', 'empty', 'new'])
const STRUCTURAL_CLASSES: ReadonlySet<IssueClass> = new Set(STRUCTURAL_ISSUE_CLASSES)

/** The (catalog, key, language) an issue is on. */
function issuePair(issue: Issue, catalog: string = issue.catalog): string {
  return JSON.stringify([catalog, issue.key, issue.language ?? null])
}

/**
 * Where an issue is and what kind it is, for telling a problem made worse
 * from a new one: its pair, and its class, with the state classes as one --
 * they are all the same string, in better or worse shape.
 */
function issueSite(issue: Issue, catalog: string = issue.catalog): string {
  const kind = (STATE_ISSUE_CLASSES as readonly IssueClass[]).includes(issue.class)
    ? 'state'
    : issue.class
  return JSON.stringify([catalog, issue.key, issue.language ?? null, kind])
}

/**
 * How many leading parts two fingerprints share. Rules write them as JSON
 * arrays, where they are, first: `["plural.one", 1, "width"]` and
 * `["plural.one", 1, "type"]` share two.
 */
function sharedParts(a: string | undefined, b: string | undefined): number {
  const left = parts(a)
  const right = parts(b)
  let shared = 0
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) shared++
  return shared
}

function parts(fingerprint: string | undefined): string[] {
  if (fingerprint === undefined) return []
  try {
    const parsed: unknown = JSON.parse(fingerprint)
    return Array.isArray(parsed) ? parsed.map((part) => JSON.stringify(part)) : [fingerprint]
  } catch {
    return [fingerprint]
  }
}

/**
 * The union of every language either side knows about: what head is assessed
 * against, so that removing a language reads as a gap in every key rather than
 * as the whole locale vanishing from the report.
 *
 * Only head. The base is assessed against the languages it has, so a language
 * a change adds has no backlog there, and every key still untranslated in it
 * counts as new -- the change is what ships the language half done.
 */
export function unifiedLanguages(...groups: Array<{ languages: string[] }[]>): string[] {
  const languages = new Set<string>()
  for (const group of groups) {
    for (const catalog of group) for (const language of catalog.languages) languages.add(language)
  }
  return [...languages].sort()
}
