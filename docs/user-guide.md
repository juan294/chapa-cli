# chapa-cli user guide

[Install and sign in](../README.md#get-started), then use these instructions to manage your linked account.

## Commands

### `chapa login`

Authenticate with the Chapa server. Opens a browser window where you approve the CLI with your **personal** GitHub account.

```bash
chapa login
chapa login --server http://localhost:3001  # local dev
chapa login --verbose                        # debug polling
```

When you log in to a non-default server, that server is saved in `~/.chapa/credentials.json`.
Later `merge`, `unlink` and `insights` commands will reuse it until you pass `--server` explicitly.

### `chapa logout`

Clear stored credentials from `~/.chapa/credentials.json`.

```bash
chapa logout
```

### `chapa insights`

Upload a Claude Code insights HTML report to your Chapa badge.

```bash
chapa insights --file ~/Downloads/claude-code-insights.html
chapa insights --file report.html --json     # structured output
chapa insights --file report.html --verbose  # debug output on stderr
chapa insights --file report.html --json --verbose
```

### `chapa merge`

Link a second GitHub account (for example your EMU account) to the Chapa profile you logged in with.

```bash
chapa merge --emu-handle your-emu-handle
```

Give the second account's token with the `--emu-token` flag or the `GITHUB_EMU_TOKEN` environment variable.

The CLI sends the handle and the token once to the Chapa server. The server checks with GitHub that the token belongs to that handle and has the required scopes. Then it stores the token encrypted and collects the account's activity every day. Your badge updates after the next collection. You do not need to run `merge` again unless the token expires or is revoked.

When the link succeeds, the CLI prints:

```
Linked your-emu-handle to your-handle. Chapa will collect your-emu-handle's activity daily; your badge updates after the next collection.
```

If the second account also has its own Chapa profile, Chapa removes that profile when you link, so that the same work does not show on two badges. The CLI prints `Removed the duplicate profile`. If the removal fails, the link stays and the CLI asks you to run the same command again. A server that predates this change still asks you to contact support.

If the server refuses the token (wrong account, missing scopes, already linked to another profile), the CLI prints the reason, the required scopes and a link to [EMU token setup](#emu-token-setup). When the token is rejected, expired or revoked, create a new token and run:

```bash
npx chapa-cli@latest merge --emu-handle your-emu-handle --emu-token <token>
```

If you previously logged in against a custom server, `merge` will keep using that saved server until you override it:

```bash
chapa merge --emu-handle your-emu-handle --server https://chapa.thecreativetoken.com
```

**Required token scopes:** `repo`, `read:user`, `read:org`. If your organization uses SAML SSO, also authorize the token for the organization.

See [EMU token setup](#emu-token-setup) for step-by-step instructions.

### `chapa unlink`

Remove the linked GitHub account from your Chapa profile. The server deletes the stored token and stops collecting the account's activity. Your badge updates after the next collection.

```bash
chapa unlink
chapa unlink --json
```

## Options

| Flag | Description |
|------|-------------|
| `--emu-handle <handle>` | GitHub handle of the account to link (required for merge) |
| `--emu-token <token>` | GitHub token of that account (or set `GITHUB_EMU_TOKEN`). Scopes: `repo`, `read:user`, `read:org` |
| `--handle <handle>` | Override personal handle (auto-detected from login) |
| `--token <token>` | Override auth token (auto-detected from login) |
| `--file <path>` | Path to Claude Code insights HTML file (required for insights) |
| `--server <url>` | Chapa server URL. HTTPS is required except for local loopback URLs such as `http://localhost:3001`. |
| `--verbose` | Show debug output, timings, and request status on stderr. Tokens are never printed. |
| `--json` | Output structured results on stdout. Can be combined with `--verbose`. |
| `--version`, `-v` | Show version number |
| `--help`, `-h` | Show help message |

## Corporate networks

**Compatibility change.** Remove `--insecure` from commands and scripts. Every command rejects it before opening a browser, reading credentials or sending data. Remote commands also reject `NODE_TLS_REJECT_UNAUTHORIZED=0`. These usage errors exit with status 1. With `--json`, read `success: false`, `code: "TLS_USAGE"` and the repair instructions in `error` on stdout.

If your organization uses a private certificate authority (CA), get its trusted PEM file from your IT team. In a POSIX shell, substitute the verified file path and start a new Chapa process.

```bash
unset NODE_TLS_REJECT_UNAUTHORIZED
export NODE_EXTRA_CA_CERTS="$HOME/certs/organization-ca.pem"
chapa login
```

Node loads additional CAs at startup. Keep the setting for other Chapa commands in that shell. Background requests inherit it. Check the server address for a hostname mismatch. For an expired certificate, check your clock and ask the server operator to renew the certificate. Retry only after correcting the cause.

Use the final HTTPS server URL without embedded credentials, query parameters or fragments. The CLI refuses redirects. Plain HTTP is available only for local development on loopback addresses such as `http://localhost:3001`.

## EMU token setup

Your EMU token is a GitHub personal access token created on your **EMU (work) account** — not your personal account.

### Step 1: Create the token

1. Log into GitHub with your **EMU account**
2. Go to **Settings** → **Developer settings** → **Personal access tokens** → **Tokens (classic)**
3. Click **Generate new token (classic)**
4. Give it a descriptive name (e.g. `chapa-cli`)
5. Select these scopes:

| Scope | Why |
|-------|-----|
| `repo` | Access repository data, PR details, lines changed, commit history |
| `read:user` | Contribution calendar, profile info |
| `read:org` | Repos in your enterprise org |

6. Click **Generate token** and copy it

### Step 2: Authorize for SAML SSO (if applicable)

Most enterprise GitHub organizations enforce SAML single sign-on. If yours does, the token must be explicitly authorized for the org — otherwise PR details and repo data will be blocked.

1. Go to **Settings** → **Developer settings** → **Personal access tokens**
2. Find the token you just created
3. Click **Configure SSO**
4. Click **Authorize** next to your enterprise organization

> If the token is not authorized for SSO, Chapa cannot read the organization's repositories, and that work does not count in your badge. Authorizing the same token later is enough; you do not need to link again.

### Step 3: Link the account

Chapa uses this token every day to collect the account's activity. If the token has an expiration date, link again with a new token before it expires.

Either pass it directly:

```bash
chapa merge --emu-handle your-emu-handle --emu-token ghp_your_token
```

Or set it as an environment variable (recommended):

```bash
export GITHUB_EMU_TOKEN=ghp_your_token
chapa merge --emu-handle your-emu-handle
```

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `The token needs these scopes` | Token is missing `repo`, `read:user` or `read:org` | Create a token with all three scopes and run `merge` again |
| `GitHub rejected this token` | Token expired, revoked or mistyped | Create a new token and run `npx chapa-cli@latest merge --emu-handle <handle> --emu-token <token>` |
| `This token belongs to a different GitHub account` | `--emu-handle` and the token do not match | Use the token of the account named in `--emu-handle` |
| `already linked to another Chapa profile` | The account is linked to a different Chapa profile | Log in as that profile and run `chapa unlink` first |
| `Run chapa login` | CLI login is missing or expired | Run `chapa login` |
| `has its own linked GitHub account` | The second account already has a linked account of its own | Sign in as the second account, run `chapa unlink`, then link it again |
| `could not remove it` | Chapa could not remove the second account's own profile | Run the same command again |
| `Try again` (503) | Chapa or GitHub was temporarily unavailable | Run the same command again |
| `Server returned 410` | An old CLI version | Run `npx chapa-cli@latest merge --emu-handle <handle> --emu-token <token>` |
| `This Chapa server does not support linking` | The server is older than this CLI | Try again after the server is updated |
| TLS certificate errors | Untrusted CA, wrong hostname or expired certificate | Follow the [certificate checks and CA setup](#corporate-networks) |

Run with `--verbose` for debug output with timings and request status. Tokens are never printed.

## How it works

1. **Login**: The CLI generates a session ID, displays an authorization URL, and polls the Chapa server until you approve in the browser. Credentials are saved to `~/.chapa/credentials.json`.

2. **Merge**: The CLI sends the second account's handle and token once to the Chapa server (`POST /api/github-linked`, in the request body, authenticated with your Chapa CLI login). The server verifies that the token belongs to that account, stores it encrypted, and collects the account's activity every day as a second GitHub source of your profile. The CLI then reads the link status once and prints it.

3. **Unlink**: The CLI asks the Chapa server to delete the link and its stored token.

4. **Insights**: The CLI parses a Claude Code insights HTML report (exported from your browser), extracts session metrics, tool usage, and language data, then uploads it to the Chapa server to compute your Craft Score.

## Token handling

- The CLI never writes the second account's token to disk, to logs (including `--verbose` output) or to telemetry.
- The token travels only in the JSON body of one HTTPS request to the Chapa server. It is never sent in a request header.
- The Chapa server stores the token encrypted and uses it only to collect the linked account's activity. `chapa unlink` deletes it.
- Revoking the token on GitHub also stops collection. Chapa then shows that the linked account needs a new token.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](../CONTRIBUTING.md) for development setup and guidelines.

- [Report a bug](https://github.com/juan294/chapa-cli/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/juan294/chapa-cli/issues/new?template=feature_request.yml)

## License

MIT
