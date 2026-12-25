# Contributing

Thank you for helping. This file covers what is specific to this repository.
The [SureForgeTech contributing guide](https://github.com/SureForgeTech/.github/blob/main/CONTRIBUTING.md)
holds the rules for every SureForgeTech project, including how to write a good
issue, and its rules apply here as well.

## Before you start

For anything larger than a small fix, open or comment on an issue first so we
agree on the approach, and link it in your pull request.

Never put a real Jira address, account, token or customer data in an issue, a
fixture, a commit message or a pull request. Use invented, `example`-style
values. Do not describe a security problem in a public issue: follow
[SECURITY.md](SECURITY.md).

## Check your change

You need Node.js 20 or newer. From the repository root:

```sh
npm ci
npm run check
```

`npm run check` is the declared validation for every change. It runs the type
check, the publish build, the unit tests and the end-to-end smoke test. No test
reaches a real Jira and no test needs a credential.

The server reads Jira and never writes to it, and a change must keep it that
way.

A change to documented behaviour adds an entry under `## Unreleased` in
[CHANGELOG.md](CHANGELOG.md). Any other change adds none.

## Sign off every commit

```sh
git commit -s
```

This adds a `Signed-off-by:` line certifying the
[Developer Certificate of Origin](https://developercertificate.org/): you wrote
the change or have the right to submit it under the licence in
[LICENSE](LICENSE), and your contribution comes under that licence. The
`sign-off` check confirms it on pull requests from outside contributors.

## Send a pull request

`main` accepts changes only through pull requests. Every pull request gets an
independent review and must pass the required checks before a maintainer merges
it.

CodeRabbit (free open-source plan) may comment on pull requests. Its reviews
are advice only and never required. On repositories with fewer than 10 stars it
does not run on its own; comment `@coderabbitai review` to trigger it.
