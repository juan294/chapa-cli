# chapa-cli

Add a second GitHub account to your Chapa developer impact badge.

[![CI](https://github.com/juan294/chapa-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/juan294/chapa-cli/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/chapa-cli)](https://www.npmjs.com/package/chapa-cli)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Link your work account, including a GitHub Enterprise Managed User account, to your personal [Chapa profile](https://chapa.thecreativetoken.com). Chapa collects activity from the linked account daily so both accounts are counted on one badge.

<a href="https://chapa.thecreativetoken.com/u/juan294"><img src="https://chapa.thecreativetoken.com/u/juan294/badge.svg" alt="Juan González’s Chapa impact badge" width="100%" /></a>

## Get started

Install with Node.js 20 or newer. Sign in with your personal GitHub account when the browser opens.

```sh
npm install -g chapa-cli
chapa login
```

## EMU token setup

With your work account, follow the [token setup guide](docs/user-guide.md#emu-token-setup). It covers required permissions, SAML authorization, and how to supply the token through `GITHUB_EMU_TOKEN`. Then link your work account.

```sh
chapa merge --emu-handle your-work-handle
```

## Documentation

- [Commands, token handling, and troubleshooting](docs/user-guide.md)
- [Contributing](CONTRIBUTING.md) and [reporting an issue](https://github.com/juan294/chapa-cli/issues)

## License

[MIT](LICENSE)
