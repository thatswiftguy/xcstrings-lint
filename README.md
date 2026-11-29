# xcstrings-lint

**Catch missing, duplicate and broken iOS translations before they merge.**

[![Test](https://github.com/thatswiftguy/xcstrings-lint/actions/workflows/test.yml/badge.svg)](https://github.com/thatswiftguy/xcstrings-lint/actions/workflows/test.yml)
[![Self-check](https://github.com/thatswiftguy/xcstrings-lint/actions/workflows/self-check.yml/badge.svg)](https://github.com/thatswiftguy/xcstrings-lint/actions/workflows/self-check.yml)

- Xcode shows a completion percentage and never fails the build.
- A string gets added, translated into one or two languages, and the rest ship as raw key IDs.
- Every run reads **every catalog in the repo** and reports the whole picture.
- When a base branch is available, it also tells you **which problems your change introduced**.
- Runs on `ubuntu-latest`. No Xcode, no macOS runner — `.xcstrings` is just JSON.

---

## Quick start

```yaml
name: Localization
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  check:
    name: xcstrings-lint
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: thatswiftguy/xcstrings-lint@main
```

No config file needed.

- The action runs on Node 24 (`using: node24`). GitHub-hosted runners have it. A self-hosted runner needs [actions/runner](https://github.com/actions/runner/releases) v2.327.1 or later. On GitHub Enterprise Server, use a runner that supports node24.
- `pull-requests: write` is for the comment. Without it, the results are still in the annotations and the job summary.

---

## What it catches

| Check | Default | Means |
|---|---|---|
| `missing` | **fail** | No entry for that key in that language, or no branch for a plural form, device or substitution the language needs |
| `empty` | **fail** | Entry exists, value is `""` — in a translation or in the source |
| `new` | **fail** | Extracted by Xcode, never translated |
| `duplicateKeys` | **fail** | Same key twice in one file — one copy is silently discarded |
| `formatSpecifiers` | **fail** | `%lld` vs `%@` — a runtime crash, not a cosmetic slip |
| `needsReview` | warn | Marked `needs_review` |
| `stale` | warn | Xcode can't find the key in source any more |
| `duplicateValues` | warn | Two keys, identical source string — paid for and reviewed twice |
| `orphanKeys` | warn | Translations exist, source string is gone |
| `pluralCoverage` | warn | Missing CLDR plural categories |
| `identicalToSource` | off | Translation byte-identical to the source |

- Format specifiers compare **by argument position** — a legitimate reorder passes, a type swap fails with `expected %lld at position 1, found %@`. Every occurrence of a repeated argument is checked, and a `*` width or precision counts as an argument.
- A `%` in a string that nothing formats, such as `Up to 50% off`, is prose. A translation may move or drop it, or run it into a word, as German `50%ige` and Spanish `50%de` do. A placeholder the source doesn't have is still reported, such as `%@`, or `%d` before a space or a non-Latin word (`%d个文件`). A source that itself runs `%` into a word, such as `100%complete`, reads as formatted, so its translations are held to it.
- In a formatted string, a `%` that Foundation can't read is an error, because Foundation drops the `%` and reads no argument. That covers a lone `%` at the end (`Akku bei %lld%`, where the source has `%%`) and flags Foundation doesn't support, such as `%'d` and `%Zd`.
- **A translation needs only its own plural forms.** That means the CLDR categories its language uses, plus `other`. Polish needs `one/few/many/other` and Japanese only `other`, so a Japanese plural with `other` alone, or a plain string, is complete. An English `zero` isn't asked of German. If a language needs a category the source doesn't have, such as Polish `few`, that is a `pluralCoverage` warning. For a language with no CLDR data, every branch the source has is required.
- **Each plural branch is held to the source's `other` form.** A branch may leave the number out ("Eine Nachricht") only when its category is a single number. Russian `one` also covers 21 and 31, and French `one` covers 0, so those branches must show the number.
- **Substitutions** (multi-argument plurals) and stringsdict variables are checked branch by branch against the source substitution that reads the same argument. A `%#@name@` with nothing behind it, in the format string or in a substitution's branches, is `missing` in a translation and a `formatSpecifiers` error in the source. A substitution that only the translation uses needs its `other` form too. A stringsdict entry, or one of its device or width branches, with variables but no `NSStringLocalizedFormatKey` shows nothing, so it is `missing` in a translation, with or without a source file.
- **A substitution is read at the argument it formats.** In a String Catalog that is its `argNum`: xcstringstool writes an unpositioned `%#@name@` as `%<argNum>$#@name@` and compiles the `%arg` in its branches to that argument. A position written out is kept and picks the plural form, so `%1$#@files@` whose `argNum` is 2 shows `5 Datei` for 1 file in 5 folders, which is an error in any language, the source included. A translation may rename and reorder its substitutions: `%@ has %#@photos@` → `%#@fotos@ von %@` passes when both read argument 2, and one that reads another argument is reported. A stringsdict variable, or a catalog substitution with no `argNum`, reads the argument at its place in the format string, so a reorder needs positions: `In %2$#@files@: %1$#@folders@`. Written without them, `In %#@files@: %#@folders@` against the source `In %#@folders@: %#@files@` fails with `expected %#@folders@ at position 1, found %#@files@`.
- **A plural can be written either way.** Where the source uses a substitution, a translation may vary by plural instead, and the reverse, when that substitution is the only number the string reads (`%#@files@`, `Found %#@files@`, `%1$@ uploaded %2$#@photos@`). Each language still needs its own plural forms. A string that reads two numbers needs the substitution.
- **A substitution needs a type.** A stringsdict variable with no `NSStringFormatValueTypeKey`, or an empty one, shows `(null)` in place of the number, and so does a catalog substitution whose `formatSpecifier` is empty. Either is a `formatSpecifiers` error in its own language, the source included, and in a table with no source file. In a translation, a catalog substitution with no `formatSpecifier` at all gets the type of the key's argument it reads, as xcstringstool types it. Its branches must read that type: `%@` for a `%lld` count is an error, and so is `%arg`, which xcstringstool then leaves as written and which shows as a hex number. A mismatch between two substitutions names both declared types: `expected %#@photos@ (%lld) at position 1, found %#@photos@ (%@)`.
- **Device** variations must cover every device the source has. A translation may also vary by device where the source doesn't. Each of its device branches then needs the source's branches, by that language's plural rules (a short one reads `device.iphone / plural.other`), and the group needs `other` unless it lists every device class: `iphone`, `ipod`, `ipad`, `mac`, `appletv`, `applewatch` and `applevision`. In a legacy table, the key's `.strings` string is a `.stringsdict` device rule's `other`: Foundation shows it on a device the rule doesn't list, and xcstringstool compiles a catalog's `device.other` there. In a String Catalog, a translation's `device.other` can't vary further, by plural or through a substitution: xcstringstool refuses the catalog, so it is `missing`. **Width** variations can use different breakpoints in each language; only the strings under them are checked.
- Reads `.xcstrings` (plural, device and width variations, `substitutions`, App Shortcuts phrase sets), legacy `.strings`/`.stringsdict` (plural, device and width rules), and SwiftPM resources. `.strings` files are read the way CoreFoundation reads them, XML-plist tables and old-style tables wrapped in `{ … }` included.
- Skips `Pods`, `Carthage`, `.build`, `DerivedData`, `node_modules`, and anything inside a `.framework` or `.xcframework`. `.bundle` is still read, because `Settings.bundle` holds tables you translate.

---

## Languages, Base and legacy tables

- **One development language for the whole repo.** It is `sourceLanguage` if you set it, else the language your String Catalogs declare (the most common one, `en` on a tie), else `en`.
- **`Base.lproj` is the development language, never a translation target.** A table translated from `Base.lproj` doesn't need an `en.lproj` file of its own. If it has one, that file is checked like any other language. Base plurals are checked against the development language's plural rules. `required: [Base]` is skipped.
- **A legacy table with no source file**, such as storyboard or `InfoPlist.strings` strings with no `Base.lproj` or development-language file, checks every language it has against every key any of them declares. Those tables have no source string to compare against, so format specifiers aren't compared there, and `identicalToSource`, `duplicateValues` and `orphanKeys` aren't checked. A stringsdict variable with no type, or an entry with no format string, is still reported.
- **One spelling per language.** `pt_BR` and `pt-BR` are the same language, reported as `pt-BR`, in folder names, catalogs, `required` and `sourceLanguage`. `pt` and `pt-BR` stay different, and so do `zh-Hans` and `zh-CN`.
- **Old long folder names are read as codes**, the way Foundation reads them. `English.lproj`, `French.lproj`, `German.lproj`, `Italian.lproj`, `Dutch.lproj`, `Spanish.lproj` and `Japanese.lproj` are `en`, `fr`, `de`, `it`, `nl`, `es` and `ja`. Other names, such as `Swedish.lproj`, are not mapped. Reports use the code; the config accepts either.
- **Two folders, one language:** if `English.lproj/Localizable.strings` sits beside `en.lproj/Localizable.strings`, only the `en.lproj` file is checked, because an app reads only one of them. The other file gets a warning, and it is still parsed, so a syntax error in it still stops the run.
- **`.strings` and `.stringsdict` files are only read inside a `<language>.lproj` folder.** A stray one has no language. It is named in the log and not counted.
- **The source language's own problems are reported under it**, not counted as a target language. These are an empty source string, a source format string that names a substitution it doesn't have, a substitution with no type that shows `(null)` (a stringsdict variable with no `NSStringFormatValueTypeKey`, or a `formatSpecifier` written as `""`), a duplicate in `en.lproj`, and, for a key Xcode extracted from code, an English string whose specifiers don't match the key. They block by default and get their own `en` (source) row.

---

## Two modes

Both read the whole repo and report everything. The only difference is **what blocks the merge**.

| Mode | Blocks on | Use when |
|---|---|---|
| `full` *(default)* | Every issue, and any language below `threshold` | You want the whole catalog clean |
| `ratchet` | Only issues **your change introduced** — never coverage | You have a backlog and want to stop it growing |

```yaml
- uses: thatswiftguy/xcstrings-lint@main
  with:
    mode: ratchet
```

- Either way, problems the base branch already had get their own collapsed section, so a reviewer can tell at a glance what is theirs. In `full` they still block, listed as *Already on the base branch — still blocking*.
- The comparison is against the **merge base**, so work that landed on the base branch since you branched isn't blamed on you. The default pull request checkout is GitHub's merge commit, so the comparison is against the base commit that merge was built on, exact even at the default `fetch-depth: 1`. A merge queue run compares against the commit the group was built on. A push compares against the commit it replaced; a push that created its branch or tag has none.
- If you check out the pull request's head and the clone is too shallow to find a merge base, the action deepens HEAD and the base branch together until they meet, so a base branch that moved on after you branched is reached too. If that still fails, it compares against the base branch's tip and the report says **Approximate comparison**. Add `fetch-depth: 0` to the checkout for an exact comparison.
- The report also says **Approximate comparison** when part of the base can't be read in this clone: a submodule whose base commit can't be fetched or listed, catalogs that are Git LFS pointers it can't smudge, or git failing to say which catalogs the change moved. The issues in those catalogs count as new.
- It's **semantic, never textual** — Xcode rewrites large regions of `.xcstrings` JSON on every build, so a text diff is noise.
- **No usable base?** That covers no base branch, one it can't resolve or list, a push that created its branch or tag, and a catalog on the base that can't be read. `full` then reports everything without the split, and the comment says *No base comparison* when a base was expected. `ratchet` exits 2, because it has nothing to ratchet against. To run `ratchet` on `push`, limit the trigger to branches that already exist, such as `branches: [main]`.
- **`ratchet` never applies `threshold`.** Adding ten translated strings and one untranslated one moves the percentage up. Setting `threshold` in ratchet mode, even to `100`, gets a warning. The summary's coverage table has no threshold column in this mode.

How ratchet decides what is new:

- Issues are matched **one for one**, by catalog, key, language and kind of problem, never by line. A second problem of the same kind on a key that already had one is new, such as a format error in another plural branch or a third declaration of a key. An untranslated string is one issue, however many of its branches are missing.
- **Worse counts as new.** A warning on the base that is an error now, such as a `%d` that became `%@`, is new. So is removing, emptying or resetting a translation that was only flagged `needs_review` or `stale`. Moving between `missing`, `empty` and `new` is still the same untranslated string, unless your config blocks on one and not the other.
- **Fixed means gone.** *Fixed by this change* lists the base's problems that went away. A problem the change made worse isn't one of them, such as a width warning that became a crash. Nor is anything inside a translation the change removed or emptied, even one that was already partly untranslated, or a format mismatch or copy of the source in a branch it removed, emptied or reset to an untranslated placeholder.
- **A language your change adds is your change's.** Every key still untranslated in it is new, so a language can't ship half done.
- **Moved catalogs are followed.** Git's rename detection matches a moved catalog to its old path, including a `Resources/*.lproj` tree moved into a Swift package. A pure move adds nothing new. A copy, split or merge is compared path by path.
- **Symlinks are followed on the base as on disk**, through linked directories and into submodules. The exception is a `paths` entry that runs through a directory symlink in the repository, such as `Link/**/*.xcstrings` with `Link` pointing at `Shared`. It matches on disk but not on the base, so every issue under it reads as new. Point the glob at the real directory.
- **A catalog broken on the base stops a ratchet run** with exit 2, annotated *Unreadable on the base*, because there's nothing to compare it with. So does a legacy table moved with a language file that is broken on the base, reported at its new path. Check the change that repairs it with `mode: full`, which drops the comparison instead. Deleting a broken catalog passes in both modes.
- The config is read from the branch under test. If you add a language to `required` in the same pull request, its gaps read as pre-existing.

---

## A scan that finds nothing is an error

If the globs match no files, the action **fails with exit 2** and names the patterns it searched.

- A wrong `paths` entry or a missing checkout turns the check permanently green while reading nothing.
- That is the one failure mode that looks exactly like success.
- Matching only files it can't check is the same error. That means `.strings` files outside a `.lproj` folder, or legacy tables whose source-language file `ignore.files` took out.

---

## Rolling it out

1. Add the workflow with `continue-on-error: true` — reports appear, nothing blocks.
2. Switch to `mode: ratchet` so the backlog stops growing while you work it down. Ratchet ignores `threshold`.
3. Or stay in `full` mode and gate on coverage. In the config, move the untranslated states to warnings with `warnOn: [missing, empty, new, needsReview, stale]`. Then set `threshold` to today's coverage and raise it over time. Setting `threshold` alone doesn't allow a backlog: with the default `failOn`, every missing string still fails the run.
4. Drop `continue-on-error`, then require the check in **Settings → Branches**.

The check to require is named after the job: its `name:`, or the job id if it has none, plus any matrix values in parentheses, such as `xcstrings-lint (ratchet)`. In the Quick start it is `xcstrings-lint`. Keep job names unique across workflows, because two jobs with one name make the required check ambiguous. The check only appears in the list after it has run on a pull request once. With a merge queue, run it `on: [pull_request, merge_group]`, or nothing can merge.

---

## Configuration

`.xcstrings-lint.yml` at the repo root. Every field is optional, and so is the file.

```yaml
paths: ['**/*.xcstrings', '**/*.strings']
sourceLanguage: en
required: [de, fr, ja]
failOn: [missing, empty, new]
warnOn: [needsReview, stale]
ignore:
  keys: ['app_name', 'OK']
  patterns: ['debug_*']
  files: ['**/Tests/**']
formatSpecifiers: error
pluralCoverage: warn
duplicateKeys: error
duplicateValues: warn
orphanKeys: warn
identicalToSource: off
```

| Option | Default |
|---|---|
| `paths` | `**/*.xcstrings`, `**/*.strings`, `**/*.stringsdict` |
| `sourceLanguage` | each String Catalog's own; for legacy tables, `Base.lproj`, else the development language |
| `required` | every language found |
| `failOn` | `[missing, empty, new]` |
| `warnOn` | `[needsReview, stale]` |
| `ignore.keys` / `ignore.patterns` / `ignore.files` | — |
| `formatSpecifiers` · `duplicateKeys` | `error` |
| `pluralCoverage` · `duplicateValues` · `orphanKeys` | `warn` |
| `identicalToSource` | `off` |

Worth knowing:

- **An explicit list replaces the default, it doesn't extend it.** `failOn: [missing]` means *only* `missing` fails. Listing a class in both `failOn` and `warnOn` is a config error.
- **`warnOn` on its own takes its classes out of the default `failOn`.** `warnOn: [missing]` makes `missing` a warning. Because the list is explicit, it also leaves `needsReview` and `stale` off unless you list them too.
- **A string is reported once per language, in its most severe state.** A state the config fails on wins over one it only warns about, so with `warnOn: [empty]` a German string that is both `new` and empty is a blocking `new`. Between two of the same severity, the order is `missing`, `empty`, `new`, `needsReview`, `stale`.
- **`required` is a gate, not a filter.** Every language found is still checked and reported. Issues in a language outside the list are warnings that never block, format-specifier crashes included. Only the listed languages are held to `threshold`. A listed language that no catalog has fails at 0%. With `required` set, a pass speaks only about the listed languages, and the summary's coverage table marks the rest *not gated*. `required: []` is a config error; leave the option out to gate every language.
- **`threshold` is a second gate on top of `failOn`, never a replacement.** It can fail a run, but it never passes an issue `failOn` blocks. A class at `warn` or `off` still counts as untranslated, so in `full` mode the default `threshold: 100` still fails on it. `threshold` applies in `full` mode only.
- **`needs_review` still counts as translated** in the percentage, matching Xcode's own figure. Reported separately, as a warning.
- **Coverage never rounds up.** 2999 of 3000 reads as `99.9%`, and the threshold compares counts — so `threshold: 100` means every string, not "a number that rounds to 100". A language exactly at the threshold passes: 29 of 100 meets `threshold: 29`.
- **Your source language in `required` is fine, and so is `Base`.** Nothing to translate into, so it's skipped rather than reported at 0%.
- **`identicalToSource` is off by default** — "Cancel", "Email" and product names are legitimately identical in a dozen languages. Turn it on once your proper nouns are in `ignore.keys`.
- **`ignore.patterns` match keys, not paths.** `*` matches any characters, `/` included, so `debug_*` also covers `debug_menu/title`. A pattern must match the whole key.
- **`paths` and `ignore.files` are globs from the repo root.** An `ignore.files` entry that names a directory, such as `Tests`, `Tests/` or `**/Fixtures`, covers everything under it. A `paths` entry starting with `!` excludes files the same way. Absolute paths and `..` are config errors.
- **Ignoring one language's legacy file**, such as `App/de.lproj/Localizable.strings`, stops checking that table in that language, even if `required` lists it. Ignoring the source language's file drops the table. Ignoring one kind of file in every language, such as `**/Localizable.strings`, keeps the rest of the table checked, including its `.stringsdict` plurals.
- **A bad config gets a pointed error, never a stack trace.**

---

## Inputs and outputs

| Input | Default | | Output | Example |
|---|---|---|---|---|
| `config` | `.xcstrings-lint.yml` | | `passed` | `false` |
| `mode` | `full` | | `coverage` | `{"de":100,"fr":98.8}` |
| `threshold` | `100` (`full` mode only) | | `issue-count` | `5` |
| `comment` | `true` | | `warning-count` | `2` |
| `comment-tag` | the `config` path | | `pre-existing-count` | `28` |
| `annotations` | `true` | | `files-scanned` | `12` |
| `fail` | `true` | | `report` | Markdown body |
| `github-token` | `${{ github.token }}` | | | |

- `passed` is `false`, never empty, when the check could not run.
- Pass outputs to a script through `env:`, never as `${{ }}` inside `run:`. `report` quotes catalog text, and a translation can end a heredoc and run commands:

```yaml
- uses: thatswiftguy/xcstrings-lint@main
  id: lint
- if: always()
  env:
    REPORT: ${{ steps.lint.outputs.report }}
  run: printf '%s\n' "$REPORT" > report.md
```

Recipes:

| Want | Add to `with:` |
|---|---|
| Report without ever blocking | `fail: false` |
| Block only on new problems | `mode: ratchet` |
| Allow a backlog, block below it | `threshold: 92`, plus `warnOn: [missing, empty, new, needsReview, stale]` in the config file |
| Annotations only, no comment | `comment: false` |
| Gate only some languages | `required: [de, fr]` in the config file — the rest are reported as warnings |
| One comment per matrix leg | `comment-tag: ${{ matrix.mode }}` |

---

## On the pull request

- **One sticky comment per job**, updated on every push rather than posted again. Jobs with different `config` paths get one each automatically. Jobs that share a config, such as a matrix over `mode`, set `comment-tag`. The action only ever updates a comment its own token wrote.
- **The job summary names every key** and every language it's missing from, up to GitHub's 1 MiB limit. Past it, each list is cut to the most rows that fit, rounded down to a hundred (200, 50, 10 or none when not even 1000 fit), and the summary says how many; the counts stay complete. The comment is the quick view. An over-long comment shows fewer rows per section first, then is cut cleanly with a pointer to the summary.
- **Annotations** mark the lines at fault. GitHub shows ten per level per step. The line that says why the run failed always keeps one of those slots, and the comment counts the rest. Issues the base already had are annotated only when they block.
- **Catalog text is rendered inert.** Keys and values are escaped, so a `@handle`, `#123`, HTML or a stray backtick in a string can't ping anyone, link an issue or break the comment. In the log, each message is one line, and a line that would read as a workflow command (`::`, `##[`) is escaped, so a file name can't post an annotation.
- **On a pull request from a fork**, the token is read-only, so the comment is skipped and the annotations and summary carry the result. A same-repo pull request without `pull-requests: write` gets a warning.
- **Let a newer push cancel the older run**, or whichever run finishes last writes the comment. Put this at the workflow's top level. At job level, the legs of a matrix would cancel each other.

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true
```

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Passed, or issues found with `fail: false` |
| `1` | Blocking issues found, a language below `threshold`, or a crash in the action itself |
| `2` | The check could not run: misconfiguration, an unreadable catalog, globs that matched nothing it can check, or `ratchet` without a usable base |

`2` always names the file or option at fault — a file that couldn't be parsed is never quietly reported as 100% covered.

- **`fail: false` never turns a `2` into a pass.**
- **The comment says so too.** On a `2`, or if the action itself crashes, the sticky comment is replaced with a *could not run* report naming what stopped it. The job summary says the same and `passed` is `false`, so the last push's verdict never stays on the pull request.
- **Unreadable covers more than bad JSON.** Merge-conflict markers, a `.strings` file missing the `;` after its last entry or an XML plist table with an unescaped `<` or no closing `</plist>` (Apple rejects both), a compiled binary `.strings` file, and a Git LFS pointer (check out with `lfs: true`) all stop the run. A String Catalog localization written as `null` is not one of them: it reads as a missing translation, the way xcstringstool reads it.
- **On the base, only `ratchet` stops.** A catalog the change still has that can't be read on the base is a `2` in `ratchet`. `full` mode drops the comparison and carries on.

## License

MIT
