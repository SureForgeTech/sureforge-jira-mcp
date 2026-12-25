# sureforge-jira-mcp

MCP server for Jira health: finds orphaned issues, missing release versions, stale blockers, broken hierarchies, the issues that are not kept well enough to be worked on, the issues where the workflow and the issue disagree and the releases that do not say what they should say, and reports the health of the installation.

The server only reads. It never changes an issue, and it never writes to Jira.

## The tools

| Tool | What it finds |
| --- | --- |
| `jira_find_orphaned_issues` | Open issues that stand on their own: no parent, no epic, no link to another issue, and nothing pointing at them. |
| `jira_find_missing_release_versions` | Issues whose release version is missing or wrong: an issue names a version the project does not have, or an issue ships in a release while its parent carries no version. |
| `jira_find_stale_blockers` | Open issues that block other issues and have not been updated for the staleness threshold or longer. A blocker of work that already ships is reported as high severity. |
| `jira_find_broken_hierarchies` | Broken issue hierarchies: a parent or epic that does not exist, a parent chain that loops, and a hierarchy deeper than the depth limit. |
| `jira_health_summary` | The aggregate view: the number of findings per category and severity - the hygiene, workflow and release findings included - the findings to look at first, a status of `healthy` or `needs-attention`, and whether the assessment was complete. |
| `jira_check_installation` | The health of the installation: the deployment type and version of the instance, the health checks the instance reports about itself, whether the project can be read, and the guidance that holds for that deployment. |
| `jira_find_issue_hygiene_problems` | The issues that are not kept well enough to be worked on: no summary, no description, work in progress without an assignee, no priority, a due date that has passed while the issue is still open, and work in progress that has not been updated for the staleness threshold. |
| `jira_find_workflow_problems` | The issues where the workflow and the issue disagree: an issue that is closed without a resolution, an issue that is resolved while its status is still open, and a closed issue with a child that is not finished. |
| `jira_find_release_problems` | The releases that do not say what they should say: a version that was released and still holds open issues, a version that was released without a release date, and a version that holds no issues. The key of such a finding is the version. |

Every tool that reports findings takes an optional `projectKey`, an optional
`limit`, and the thresholds that apply to it (`staleDays`, `maxDepth`,
`staleInProgressDays`). The findings are ordered worst first.
`jira_check_installation` reports on the installation rather than on findings,
so it takes only `projectKey`.

Every tool that reads issues carries `issuesExamined`, the number of issues
it looked at. A listing reads at most 2000 issues per project. When the listing may be
missing issues the result carries `truncated: true`, and `issuesDropped`
names how many issues the listing left out - the ones the site returned
without a key, and the ones the issue cap cut off. The same result carries
`truncatedReason`, a fixed code that says why the listing may be missing
issues: `cap` when the issue cap stopped the reading, `pages` when the page
cap stopped it, `unreadable` when the site's own answer does not prove the
listing complete - it said there was more but gave no way to read it, handed
over an empty or repeated page, or ended short of what was asked for without
stating a total - and `dropped`
when the site's own answer ended the listing but issues were left out, for
want of a key or cut off by the issue cap. A listing that covers the whole project carries neither flag. A parent
or epic that is not in an incomplete listing is reported as "not found in the
listing" rather than as a broken hierarchy, and an issue that nothing in an
incomplete listing points at is reported as an orphan with a lower severity
and a hedged detail, because a partial listing cannot prove that an issue
does not exist.
The same holds for the epic relation: when a site refuses the Epic Link field,
or when the field holds a value that cannot be an epic relation - free text, a
number, a list - the result carries `epicLinkKnown: false`, and the findings
that would state that an issue has no epic are hedged and lower in severity
instead.

`jira_health_summary` also carries `assessment`, so a clean result can be told
from an incomplete one: `assessment.complete` is `true` when every issue the
account can see and the epic relation were read, and `assessment.guidance` says
in words what the result covers and what to do. `status` keeps its meaning: it is `healthy` when
there are no findings. When `assessment.complete` is `false`, a `healthy` status
covers only the part of the project that was read.

## Issue hygiene

`jira_find_issue_hygiene_problems` reports the issues that are not kept well
enough to be worked on, the defects Atlassian's own Jira guidance calls out:

- **no summary** - Jira allows it, but no report can name the issue;
- **no description** - there is nothing for anyone to act on. A sub-task does
  not need one;
- **work in progress without an assignee** - nobody owns the work;
- **no priority** - the issue is never scheduled;
- **a due date that has passed** while the issue is still open - a commitment
  that was missed. An issue whose status is in the category Jira groups the
  finished statuses in counts as finished, even when its resolution field is
  empty, and an issue whose status category the site does not report is not
  reported as open at all;
- **work in progress that has not been updated** for the staleness threshold
  (`JIRA_STALE_IN_PROGRESS_DAYS`, 30 days by default).

Whether work is in progress is decided by the status *category* Jira groups
the status in (`new`, `indeterminate`, `done`), not by the name of the status,
because the names differ from site to site. Only `indeterminate` - the
category of the statuses like `In Progress` - counts as work in progress: a
`To Do` issue without an assignee is not reported, because nobody is working
on it yet. A site that reports no category
at all leaves that unknown, and an unknown category is not work in progress.
A due date without a time is read as the end of that day in UTC.

The rules report the work that is not finished: an issue that carries a
resolution, or whose status is in the category Jira groups the finished
statuses in, is left alone. An issue that is assigned to an account the site
does not name - an anonymized profile, a deleted account - counts as
assigned, because the account is there.

## Workflow consistency

`jira_find_workflow_problems` reports the three ways an issue can disagree
with itself, which is what Atlassian's guidance on workflows asks for:

- **closed without a resolution** - the status says the work is finished and
  the resolution field is empty, so the resolution reports of the project do
  not count it;
- **resolved but still open** - the issue carries a resolution while its
  status is still an open one, so the two say different things about the
  work;
- **a closed issue with a child that is not finished** - work that is still
  to be done hides under a parent or an epic that says it is finished. Both
  relations are followed: the parent of a sub-task and the epic of a task. A
  child that carries a resolution counts as finished, so it is not reported
  as work that was left open.

Whether a status is closed is decided by the status category, as everywhere
else in this server. A site that reports no category leaves that unknown, and
an unknown status proves nothing: a rule never reports an issue as open, as
closed or as unfinished when the site did not say. The rule about a closed
parent needs only the two issues it names, so it fires even when the listing
is incomplete.

## Release health

`jira_find_release_problems` looks at the releases of the project rather
than at the issues:

- **a version that was released and still holds open issues** - the release
  notes and the burndown do not describe what shipped;
- **a version that was released without a release date** - nothing says when
  it shipped;
- **a version that holds no issues at all** - it will ship nothing.

An issue counts as open when it carries no resolution and its status is not in
the category Jira groups the finished statuses in. A status the site does not
report is not work in progress either, so such an issue holds no release
open. A version that was archived is not reported for holding nothing, and on
an incomplete listing that finding says so instead of claiming the version is
empty.

A version counts as released when the site says it is; the rules that decide
whether blocked work ships also count a version whose release date has passed.
Only the issues of this project are read, so a version that is shared with
another project may hold issues this listing does not show.

## Deployment and installation

`jira_check_installation` reports the installation the server is talking to:

- **the deployment type and version** the instance reports for itself, with the
  build number and the title of the instance;
- **the health checks the instance reports about itself**, and the ones that did
  not pass. Jira Cloud does not report them any more - the field is deprecated
  there - so the report says `healthChecksReported: false` rather than
  pretending the instance was checked;
- **whether the configured project can be read** by the configured account;
- **the support status of the deployment** and **the guidance that holds for
  it**: on Cloud, Atlassian runs the instance and the current search endpoint
  is `/rest/api/3/search/jql`; on Data Center the organisation runs the
  instance and Atlassian documents REST API version 2 there, so the server
  reads the earlier version when an instance answers 404 for a version 3 path;
  on Jira Server, whose support Atlassian ended in February 2024, the
  instance receives no fixes from Atlassian. The support of a Data Center
  release depends on that release, so the report says `unknown` and names the
  version it read.

The report is `healthy` when the instance reports no failing health check,
the project can be read, and the instance said something about itself - a
deployment type or a version. It is `needs-attention` otherwise, because a
report without instance evidence cannot call an installation healthy. A deployment Atlassian
no longer supports is reported as `end-of-support`; that is a fact about the
deployment, not a fault in the instance, so it does not change the status.

## When Jira refuses or does not answer

A failed tool call answers `error`, a message that says what happened. For the
failures below the message also says what to do next, and the call answers
`code`, a fixed value a client can act on:

| `code` | When | What to do |
| --- | --- | --- |
| `unauthorized` | Jira answered 401. | Check `JIRA_EMAIL` and `JIRA_API_TOKEN`. |
| `forbidden` | Jira answered 403. | Ask a Jira administrator for read access to the project. |
| `rate-limited` | Jira answered 429. | Wait before trying again. The message names the wait when Jira gives one in seconds. |
| `timeout` | Jira did not answer in time. | Check that `JIRA_BASE_URL` can be reached, or raise `JIRA_TIMEOUT_MS`. |
| `server-error` | Jira answered with a status of 500 or higher. | Try again later. |

The server does not repeat a request that failed in one of these ways. The
message for them is fixed text, so apart from that wait it never carries what
the site put in its answer. `jira_check_installation` reports a project it
cannot read inside its result, under `project.error`, with the same message and
without a `code`.

## Configuration

The server reads its configuration from the environment. Nothing is written to
disk and no credential is ever committed.

| Variable | Required | Meaning |
| --- | --- | --- |
| `JIRA_BASE_URL` | yes | The Jira site, for example `https://example.atlassian.net`. `https` is required, except for a loopback address, so a local mock can be used. |
| `JIRA_EMAIL` | yes | The email address of the account that reads the project. |
| `JIRA_API_TOKEN` | yes | The API token of that account. It never appears in a log, an error or a tool result. |
| `JIRA_PROJECT_KEY` | yes | The key of the project to report on, for example `EXAMPLE`. |
| `JIRA_STALE_DAYS` | no | Days without an update that make a blocker stale. Defaults to 14. |
| `JIRA_MAX_DEPTH` | no | Levels a hierarchy may have before it is reported. Defaults to 5. |
| `JIRA_TIMEOUT_MS` | no | The request timeout in milliseconds. Defaults to 15000. |
| `JIRA_STALE_IN_PROGRESS_DAYS` | no | Days without an update that make work in progress stale. Defaults to 30. |
| `JIRA_EPIC_LINK_FIELD` | no | The id of the Epic Link field, `customfield_10014` by default. The id is site-specific; a site that refuses the request is read without the field instead of failing. |

Check what is set without printing a value:

```sh
env | cut -d= -f1 | grep JIRA
```

## Running it

```sh
npm ci
npm run build
JIRA_BASE_URL=https://example.atlassian.net \
JIRA_EMAIL=reader@example.com \
JIRA_API_TOKEN=... \
JIRA_PROJECT_KEY=EXAMPLE \
node ./dist/index.js
```

The server speaks MCP over its standard input and output, so a host starts it
as a subprocess and talks to it there. `--version`, `--help` and
`--healthcheck` answer without starting the server.

## Validation

```sh
npm ci
npm run check
```

`npm run check` runs the type check, the publish build, the unit tests and the
end-to-end smoke test. The smoke test spawns the built server, speaks MCP over
its standard input and output, and drives it against a local mock Jira on
loopback. No test reaches a real Jira and no test needs a credential.

The smoke test starts the server from the checkout. To prove the package a user
would install, run this as well, on macOS or Linux:

```sh
npm ci
npm run test:package
```

It packs the repository with `npm pack`, installs the tarball into an empty
temporary folder, and starts the installed `sureforge-jira-mcp` command against
the same mock Jira. The installed command has to list its tools, report a known
finding and exit with code 0. The install fetches the package's dependencies
from the npm registry, in the versions a user would get today rather than the
ones in `package-lock.json`, so it needs network access and is not part of
`npm run check`. Install scripts are not run, nothing is published, and the
folder is removed afterwards.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
