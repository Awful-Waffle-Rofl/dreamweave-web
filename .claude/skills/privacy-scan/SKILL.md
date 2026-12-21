---
name: privacy-scan
description: Use when a dreamweave-web push is refused by the privacy scan, or when editing tools/privacy-scan*.mjs, tools/githooks/pre-push, privacy-scan.yml or tests/verify-privacy-scan.ts
---

# Privacy scan internals

The always-on rules (what to never commit, commit identity, the one-off override) live in the root CLAUDE.md "Privacy scan". This skill holds how the scanner behaves.

## What a push scans

`tools/githooks/pre-push` runs `tools/privacy-scan.mjs` first, on every pushed ref, over what the push ADDS: the lines (each new commit, and the net diff; a file git calls binary is scanned as text), the message of every new commit, the path of every file added or renamed to, the author and committer identity of every new commit, annotated tag messages and ref names. Commits already on `origin/main` are never scanned, and the net diff starts at the merge-base with it, so a branch rebased onto (or merged with) a main that carries old matches is judged by its own content. A UTF-16 file is scanned with its NULs stripped as well. Rules live in `tools/privacy-scan-lib.mjs`.

Every pushed ref, new or existing, is also not charged for commits the pushed remote's branches already have: it scans `git rev-list <head> --not <old tip's merge-base> origin/main <tips>` and takes the net diff against the server-side boundary commits (reporting only what every one of them shows), so a branch cut from, or a ref fast-forwarded to a merge of, a long-lived remote side branch (`acgl2`, `acgl2-pick`) is judged by its own commits, not by that branch's history, which is public already. A leak an earlier, overridden push already published is therefore not read again. The tips come from `git ls-remote --heads <remote>` (those present locally; one call per push, the existence check is one `cat-file --batch-check`), not from the local remote-tracking refs: a branch deleted or force-pushed on the server (a purged leak) would otherwise stay "public" in a stale local `origin/<branch>`. The tips go to git on stdin, not on the command line. If ls-remote fails, the scan prints one line and falls back to the old-tip merge-base (a new ref: the merge-base with `origin/main`), which reads more; under `DREAMWEAVE_PRIVACY_NO_FETCH=1` it uses the local tracking refs.

## Layer A (committed, generic)

Personal home paths (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>` in single, double and forward-slash form, plus the Git Bash `/c/Users`, Cygwin and `\\wsl$\...\home\<user>` spellings), RFC 1918 IPv4 literals and email addresses. Placeholder users (`user`, `you`, `jdoe`, `example`, `runner`, one-letter names, system folders), the exact documented example addresses listed in the lib (`192.168.1.50`, `10.0.0.1`...), `@example.com`, `git@github.com` and noreply addresses pass. A documented value in file CONTENT that must look real takes `privacy-scan: allow <the exact value>` on the same line; it waives only the whole values it names (tokens separated by spaces or commas; prose after the marker covers nothing), and never in a commit message or file name. Layer A does not read commit identities in CI.

Known limit: a large compressed binary is scanned as text and can produce a stray email-shaped hit (about one per 15 MB of random bytes, none in this tree's real images and fonts); a waiver cannot live inside a binary, so the only exit is the one-off override.

## Credentials (Layer A, no personal file needed)

A credential written as a value is flagged on added lines AND inside gzip files. Shapes: `name=value`, a colon or spaced equals between name and value, an `Authorization` header with a Bearer or Basic value, a URL-encoded `name%3Dvalue`, `"name": "value"` in JSON (also JSON escaped inside a string, `\"name\":\"value\"`), with quoted values holding any character, and values of one character. Names: `password`, `passwd`, `passphrase`, `pwd`, `secret`, `token`, `auth`, `authorization`, `authentication`, `auth_cookie|token|key|secret|header|code`, and `api|access|secret|private|signing|master|encryption` `key`, with any prefix (`DB_PASSWORD`, `access_token`, `client_secret`) and a `_hash`/`_value` suffix. Both lists are exported (`CRED_NAMES`, `CRED_KEY_KINDS`) and pinned against trace-redact's `SECRET_NAMES` in both directions by a test; the scanner is `.mjs` and cannot import the `.ts`. A bare `key` and a bare `pass` are out on purpose (`cacheKey`, `PASS=FAIL`); identity names (`account`, `user`, `login`) are not credentials on their own.

Passes: an empty value, `REDACTED`, `<...>`, `***`, `xxx`, `${VAR}`/`$VAR`, a lone ellipsis character, type words (`string`, `number`), client string-table ids (upper-case `ID_...`), Chrome `SyncToken`/`sync_token` fields (word or camel boundary only), a `? 'password' : 'x'` ternary, and, in CODE files only, a bare value after a SPACED separator that has no digit or symbol in it (a type annotation, a call or a member access). In data files (`.md .json .jsonc .yml .yaml .env .ini .toml .txt .conf .cfg`, `.env*`, `Config.js`/`settings*.js`) a bare word is a value: a letters-only password after a colon is a hit.

A hit prints the name, plus 3 characters of a value of 8 or more; a shorter value is never echoed. Fix: write `REDACTED`, move the secret to local config or an environment variable, or (a fixture that needs a fake one) build it from pieces or put `privacy-scan: allow <name>=<value>` on the line (works for every shape; the quoted JSON spelling is accepted too; not inside a gzip file). A lab game account's password is a real credential. `--history` runs this rule too, without the waiver.

## Gzip files

Every file the range adds or modifies that ends in `.gz`, or that git calls binary and starts with the gzip bytes `1f 8b` (so a renamed one is still caught), is unpacked (64 MB cap, `DREAMWEAVE_PRIVACY_GZ_MAX_BYTES` overrides it for tests; a gzip inside a gzip is unpacked again, three levels at most) and its text goes through Layer A, Layer B and the credential rule, per commit and on the net diff, reported as `<path> (gzip):<line>`. A file that is over the cap, nested deeper, or not valid gzip (an LFS pointer, say) is a finding (`[gzip]`), never a silent pass: regenerate it with the secrets redacted BEFORE compressing (`tools/slice-trace.ts` does). A waiver cannot live inside a gzip file. Other archives (`.zip`, `.tgz`) are not unpacked. `--history` also unpacks them. The diff scan alone cannot see inside compressed content, which is how a trace fixture once carried a lab password.

## Layer B (personal, never in the repo)

Extended regexes, one per line (`#` comments, case-insensitive, JavaScript syntax with `[[:digit:]]`-style classes and `\<` `\>` word edges translated; `(?i)` is not supported), read from `$DREAMWEAVE_PRIVATE_PATTERNS`, default `~/.config/dreamweave/private-patterns.txt` (keep it mode 600). A hit prints file:line and the matched text, never which pattern matched. A missing DEFAULT file skips Layer B with a one-line notice. Anything that would leave a pattern unenforced blocks the push (exit 2, naming the line NUMBER only): an unreadable file, a missing file at an explicit `$DREAMWEAVE_PRIVATE_PATTERNS`, an invalid, empty-matching or zero-width pattern. Never copy a value from that file into the repo, a test, a doc or a spec.

## CI

The `privacy-scan` workflow (a workflow of its own, so docs-only PRs are scanned too) runs Layer A on every PR, with the scanner taken from the BASE branch so a PR cannot weaken its own check. Only the PR that adds the scanner (base has none) judges itself, with a printed BOOTSTRAP notice; any other PR on a base without a scanner fails. Editing `privacy-scan.yml` itself is still a reviewed change, and the check only blocks a merge once it is marked required in the branch settings.

## Rewritten history

The hook first refreshes `origin/main`, and refuses a ref that shares no history with it: that branch was built before a history rewrite, and pushing it would bring the old commits back. Rebase it onto the new main. A failed refresh, a shallow clone or a missing `origin/main` exits 2, because the check would prove nothing; `DREAMWEAVE_PRIVACY_NO_FETCH=1` accepts a stale or missing `origin/main` (no refresh, no rewrite check). The push that rewrites main itself needs the override.

## Tests

`tests/verify-privacy-scan.ts`; its fixtures are invented and assembled at runtime, so keep new ones that way.
