# CLAUDE.md — Internal Ways of Working

## Project Overview

chapa-cli is an open-source CLI tool that links a second GitHub account (for example an Enterprise Managed User (EMU) account) to a [Chapa](https://chapa.thecreativetoken.com) developer impact badge. It connects to the Chapa server via HTTP; the server verifies the linked account's token and collects its activity daily.

## Architecture

```
src/
├── index.ts       # CLI entry point, command dispatch, error boundary
├── cli.ts         # Argument parsing (Node parseArgs, strict mode)
├── http.ts        # Shared HTTP transport, timeouts, and request normalization
├── shared.ts      # URL and error-chain utilities, insights payload type
├── login.ts       # OAuth device flow (browser auto-open)
├── upload.ts      # Linked GitHub account API (merge link, status, unlink)
├── insights.ts    # Lazy-loaded Claude Code HTML parsing + upload
├── config.ts      # Credential storage (~/.chapa/credentials.json)
├── auth.ts        # Token resolution
├── telemetry.ts   # Fire-and-forget operation telemetry
└── logger.ts      # Structured logging (verbose/JSON modes)
```

`index.ts` eagerly loads the core merge/unlink/login path and lazy-loads
`insights.ts` only when the `insights` command runs. `http.ts`
centralizes timeout handling, auth/header wiring, and response
normalization for the linked-account calls, login polling,
insights upload/recalculate, and telemetry.

Eight API endpoints connect the CLI to the Chapa server: device flow auth, token exchange poll, link a GitHub account, link status, unlink, insights upload, badge recalculate, and telemetry. See `docs/server-contract.md`.

## Tech Stack

- **Language**: TypeScript (ES2022, ESM)
- **Build**: tsup (bundles to `dist/`, adds shebang)
- **Test**: Vitest + v8 coverage
- **CI**: GitHub Actions (Node 20/22/24 matrix)
- **Package manager**: pnpm

## Branching Strategy

- `develop` — default working branch; feature PRs merge here with squash
- `main` — release branch; `develop` → `main` release PRs use a merge commit, and GitHub Releases created from `main` publish to npm automatically via OIDC trusted publishing, with manual `npm publish --otp=<code>` only as a fallback

## Deployment

- Production deploys from `main` only. Changes pushed to `develop` must be merged to `main` with a merge-commit PR before they go live.
- Always confirm the target branch before pushing — if the goal is production deployment, ensure the PR targets `main`.
- Never squash a release PR. A squash discards the shared ancestry between `develop` and `main`, which makes later release PRs depend on manual back-merges. A merge commit keeps the last promoted `develop` commit in `main`'s ancestry. Feature PRs into `develop` may still squash.

## Commit Conventions

Use [Conventional Commits](https://www.conventionalcommits.org/) with scope:

```
feat(scope): description (#issue)
fix(scope): description (#issue)
test(scope): description
refactor(scope): description
chore: description
docs: description
```

## PR Workflow

1. Create a feature branch from `develop`
2. Make changes, write/update tests
3. Open a PR targeting `develop`
4. CI must pass (test + typecheck + build across Node 20/22/24)
5. Squash-merge the feature PR to `develop`; when ready to release, merge `develop` → `main` with a merge commit

## Testing & CI

- This project uses TDD. Always write tests before or alongside implementation.
- All PRs must have CI green before merging. Run the full test suite locally before pushing.
- After merging to develop, if production deployment is the goal, immediately create a PR from develop → main.

Before submitting a PR, ensure all checks pass:

```bash
pnpm test          # unit tests
pnpm run typecheck # TypeScript type checking
pnpm run build     # production build
```

Run verification sequentially with `;` or `&&`, never as parallel Bash calls.

## Release Process

1. Bump `version` in `package.json` on `develop`
2. Merge `develop` → `main` via PR with a merge commit; never squash the release PR
3. Create a GitHub Release from a tag/commit on `main` — the `publish.yml` workflow hard-fails unless the release targets `main` and the tagged commit is reachable from `origin/main`, then publishes to npm automatically
4. If automated publish fails (strict 2FA), publish manually: `npm publish --otp=<code>`

Publishing authenticates with OIDC trusted publishing — no `NPM_TOKEN` secret,
nothing to rotate. The trust relationship binds to this repo, the workflow
filename `publish.yml`, and the `npm` environment; renaming either breaks
publishing with an opaque 401 until `npm trust github chapa-cli` is re-run.
`src/publish-workflow.test.ts` guards those bindings.

## Code Style

- ESM imports (`import`/`export`, no `require`)
- Prefer explicit types over `any`
- Keep modules focused — one responsibility per file
- Use Node.js built-in APIs where possible (no unnecessary dependencies)
- Zero npm runtime dependencies (linkedom is bundled into the build via tsup `noExternal`)

## Security Considerations

- Never commit tokens or credentials
- EMU (linked account) tokens are passed via CLI flags or environment variables and never stored locally, logged or put in telemetry. They are sent once, only in the JSON body of `POST /api/github-linked` (never in a header); the Chapa server stores them encrypted
- Personal auth tokens are stored in `~/.chapa/credentials.json` with user-only permissions
- Reject the retired `--insecure` flag. Keep certificate and hostname checks enabled. For a private CA, start a new process with `NODE_EXTRA_CA_CERTS` set to the trusted organization PEM file.

## Language & Tone

- All user-facing content for the Asturias project must be in Spanish unless explicitly stated otherwise.
- For social media copy: keep tone confident and positive — avoid pitying, resentful, or overly dramatic language. Never mention unreleased/unpublished features.

## Sub-Agent & Background Task Guidelines

- Sub-agents (Task tool) may lack Bash or file-write permissions. If spawning agents for fixes, verify they have the required tool access first.
- If a sub-agent fails due to permissions, take over manually immediately rather than retrying.
- Be aware of context window limits when receiving multiple parallel task notifications.

## Tool & API Awareness

- You CAN set Vercel environment variables via CLI — do not claim otherwise.
- You CANNOT handle credentials (npm tokens, API keys) directly — ask the user to provide/set them.
- Upstash Redis API differs from standard Redis: use `zrange` with options instead of `zrangebyscore`/`zrevrangebyscore`.

## Headless Mode

Use Claude Code in headless/non-interactive mode for CI and batch automation:

```bash
# Run audit fixes in CI with explicit permissions:
claude -p "Fix all TypeScript lint errors and run tests" --allowedTools "Edit,Read,Bash,Write" --output-format json

# Batch process GitHub issues:
claude -p "Read issue #240 and implement the fix with TDD" --allowedTools "Edit,Read,Bash,Write,Grep"
```

## RPI Workflow

This project follows Research-Plan-Implement (RPI).

1. /rpi-research -- Understand the codebase as-is
2. /rpi-plan -- Create a phased implementation spec
3. /rpi-implement -- Execute one phase at a time with review gates
4. /rpi-validate -- Verify implementation against the plan

Each phase is its own conversation. STOP after each phase.
Use /clear between tasks, /compact when context is heavy.

## Working Patterns

<examples>
<example name="push-sequence">
Commit before pulling -- hook blocks dirty pulls.

```bash
git add src/feature.ts && git commit -m "feat: add feature"
git pull --rebase && git push
```

</example>

<example name="verification">
Run checks sequentially, never as parallel tool calls.

```bash
pnpm run typecheck 2>&1; pnpm run lint 2>&1; pnpm run test 2>&1
```

</example>

<example name="worktree-cleanup">
Remove worktrees before merging PRs. Use -D (uppercase) for branches.

```bash
git worktree remove --force ../feature-branch; git branch -D feature-branch
```

</example>

<example name="file-paths">
Use absolute paths in all file tools and worktree commands. Never use ~.

```bash
cd /Users/dev/project && pnpm run test
```

</example>
</examples>

RPI workflows load from `.claude/skills/`; shared conditional rules are mapped
from `.rpi/rules/` through `AGENTS.md`.

## TDD Protocol

All code changes follow Red-Green-Refactor:
1. **Red** -- Write a failing test FIRST
2. **Green** -- Minimum code to pass
3. **Refactor** -- Clean up with green tests

No exceptions. Bug fixes need a regression test. Refactors need existing coverage. No "tests later."

## Agent Behavior

Exhaust tools before asking the user. Production actions need human authorization.
Save operational lessons to auto memory immediately. Don't wait to be asked.

## Project File Locations

Go directly to these paths -- never search the codebase for them.

| Topic | Path | Notes |
|-------|------|-------|
| Agent reports | `docs/agents/*-report.md` | Gitignored on public repos; tracked on private (Rule #70) |
| Agent logs | `logs/<name>.log`, `<name>.error.log` | Gitignored. Read alongside reports to diagnose failures |
| Agent scripts | `scripts/agents/` | Gitignored. Standalone bash files invoking Claude CLI headless |
| ADRs | `docs/decisions/` | Architecture decision records |
| PR descriptions | `docs/prs/{number}_description.md` | |
| Research docs | `docs/research/YYYY-MM-DD-description.md` | |
| Plans | `docs/plans/YYYY-MM-DD-description.md` | Phase files in `-phases/phase-N.md` |
<!-- rpi:claude-import:start -->
@AGENTS.md
<!-- rpi:claude-import:end -->
