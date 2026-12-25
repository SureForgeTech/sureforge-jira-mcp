/**
 * The Jira REST client.
 *
 * The client owns the transport: authentication, timeouts, pagination and
 * error mapping. The `fetch` implementation is injectable, so the tests
 * drive the real request-building and response-handling code against a local
 * mock instead of a live Jira.
 */
import { stripTrailingSlashes } from "../config.js";

import {
  hasUnusableEpicValue,
  normalizeIssues,
  normalizeProject,
  normalizeServerInfo,
  normalizeVersions,
} from "./normalize.js";
import type {
  Issue,
  IssueListing,
  ProjectSummary,
  ProjectVersion,
  ServerInfo,
} from "./types.js";

/** The failures a caller can act on, as fixed codes. */
export type JiraErrorCode =
  | "unauthorized"
  | "forbidden"
  | "rate-limited"
  | "timeout"
  | "server-error";

/** An error raised by the Jira API or by the transport around it. */
export class JiraError extends Error {
  /** The HTTP status, when the failure came from a response. */
  readonly status?: number;
  /** What kind of failure it is, when it is one a caller can act on. */
  readonly code?: JiraErrorCode;

  constructor(message: string, status?: number, code?: JiraErrorCode) {
    super(message);
    this.name = "JiraError";
    if (status !== undefined) {
      this.status = status;
    }
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/** What went wrong and what to do next, in fixed words. */
const NEXT_STEPS: Record<JiraErrorCode, string> = {
  unauthorized:
    "Jira did not accept the credentials. Check JIRA_EMAIL and JIRA_API_TOKEN, and create a new token if this one expired or was revoked.",
  forbidden:
    "The account may not read this. Ask a Jira administrator to give the account of JIRA_EMAIL read access to the project.",
  "rate-limited":
    "Jira is receiving too many requests. Wait before you try again.",
  timeout:
    "Check that this machine can reach the address in JIRA_BASE_URL, then try again. If the site is slow, raise JIRA_TIMEOUT_MS.",
  "server-error":
    "Jira had a problem of its own. Try again later, and tell the people who run the site if it continues.",
};

/** The code of an HTTP status, when it is one a caller can act on. */
function codeOfStatus(status: number): JiraErrorCode | undefined {
  if (status === 401) {
    return "unauthorized";
  }
  if (status === 403) {
    return "forbidden";
  }
  if (status === 429) {
    return "rate-limited";
  }
  return status >= 500 ? "server-error" : undefined;
}

/**
 * The error for a response that is not a success.
 *
 * A failure a caller can act on is described in fixed words: the reason
 * phrase and the body come from the other side, so neither is repeated. The
 * one value taken from the response is a wait in whole seconds.
 */
function responseError(response: Response, path: string): JiraError {
  const code = codeOfStatus(response.status);
  if (code === undefined) {
    return new JiraError(
      `Jira answered ${response.status} ${response.statusText} for ${path}.`,
      response.status,
    );
  }
  const retryAfter = response.headers.get("retry-after") ?? "";
  const wait =
    code === "rate-limited" && /^\d{1,6}$/.test(retryAfter)
      ? ` Jira asks for a wait of ${Number(retryAfter)} seconds.`
      : "";
  return new JiraError(
    `Jira answered ${response.status} for ${path}. ${NEXT_STEPS[code]}${wait}`,
    response.status,
    code,
  );
}

/** The error codes Node reports when the other side does not answer in time. */
const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * Whether a failure means that Jira did not answer in time.
 *
 * The client's own limit raises a `TimeoutError`. A connection that is never
 * accepted can end earlier: Node then raises a general error and names the
 * timeout in its cause.
 */
function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return (
    error.name === "TimeoutError" ||
    (typeof code === "string" && TIMEOUT_CODES.has(code))
  );
}

/** The error for a request that was not answered in time. */
function timeoutError(path: string): JiraError {
  return new JiraError(
    `Jira did not answer in time for ${path}. ${NEXT_STEPS.timeout}`,
    undefined,
    "timeout",
  );
}

/** How the client is configured. */
export interface JiraClientOptions {
  /** The Jira site, for example `https://example.atlassian.net`. */
  readonly baseUrl: string;
  /** The account email used for basic authentication. */
  readonly email: string;
  /** The API token used for basic authentication. */
  readonly apiToken: string;
  /** The `fetch` implementation; defaults to the global one. */
  readonly fetchImpl?: typeof fetch;
  /** The request timeout in milliseconds; defaults to 15000. */
  readonly timeoutMs?: number;
  /** The largest number of issues one listing may return; defaults to 2000. */
  readonly maxIssues?: number;
  /**
   * The id of the Epic Link field, for example `customfield_10014`.
   *
   * The id is site-specific: a project in the classic layout or on Jira
   * Server uses another one. When the site refuses the field, the listing
   * is read without it rather than failing.
   */
  readonly epicLinkField?: string;
}

/** The default id of the Epic Link field. */
export const DEFAULT_EPIC_LINK_FIELD = "customfield_10014";

/** The fields the health rules read. */
const BASE_ISSUE_FIELDS = [
  "summary",
  "status",
  "issuetype",
  "resolution",
  "parent",
  "fixVersions",
  "labels",
  "created",
  "updated",
  "issuelinks",
  "priority",
  "duedate",
  "project",
];

/**
 * The fields one request asks for.
 *
 * The Epic Link field is asked for by its id, because no installation names
 * it `epicLink` and a site may refuse a request that names a field it does
 * not know. An id that names a field the server always asks for is ignored:
 * it cannot be the epic link, and reading it would put a wrong value into
 * the rules.
 */
export function issueFields(epicLinkField?: string): string {
  // An undefined id means the site refused the field: it is not asked for
  // again. A named id that cannot be the epic link falls back to the
  // documented default, so the epic relation is still read.
  const field =
    epicLinkField === undefined ? undefined : effectiveEpicLinkField(epicLinkField);
  return field === undefined
    ? BASE_ISSUE_FIELDS.join(",")
    : [...BASE_ISSUE_FIELDS, field].join(",");
}

/**
 * The Epic Link field the connector actually uses.
 *
 * An id that names a field the server always asks for is ignored: it
 * cannot be the epic link, and reading it would put a wrong relation into
 * the rules. The documented default is used instead, so the epic relation
 * is still read - and still reported as known. The same id has to be
 * ignored when the issues are read, not only when the request is built.
 */
export function effectiveEpicLinkField(epicLinkField?: string): string {
  const field = epicLinkField?.trim();
  if (field === undefined || field === "" || BASE_ISSUE_FIELDS.includes(field)) {
    return DEFAULT_EPIC_LINK_FIELD;
  }
  return field;
}

/** The number of issues one search page may return. */
const PAGE_SIZE = 100;

/** The largest number of pages one listing may read. */
const MAX_PAGES = 50;

/** The default cap on the issues one listing may return. */
export const DEFAULT_MAX_ISSUES = 2000;

/**
 * The search endpoints.
 *
 * The current endpoint pages by cursor (`nextPageToken`), the earlier one by
 * offset (`startAt`). The current endpoint is tried first; a site that does
 * not know it answers 404, and a site that has retired it answers 410. The
 * endpoint that worked is remembered, so only the first page costs a second
 * request.
 */
const CURSOR_SEARCH_PATH = "/rest/api/3/search/jql";
const OFFSET_SEARCH_PATH = "/rest/api/3/search";
const V2_SEARCH_PATH = "/rest/api/2/search";

/**
 * The search endpoints, in the order they are tried.
 *
 * The current endpoint pages by cursor (`nextPageToken`), the earlier ones by
 * offset (`startAt`). The current endpoint is tried first; a site that does
 * not know it answers 404, and a site that has retired it answers 410. The
 * last one is the version 2 path, because Jira Data Center and Jira Server
 * document REST API version 2 and do not serve the version 3 paths at all.
 * The endpoint that worked is remembered, so only the first page costs an
 * extra request.
 */
const SEARCH_ENDPOINTS = [
  { path: CURSOR_SEARCH_PATH, cursor: true },
  { path: OFFSET_SEARCH_PATH, cursor: false },
  { path: V2_SEARCH_PATH, cursor: false },
] as const;

/**
 * Normalize a configured base URL.
 *
 * A trailing slash is removed and a `/rest/api/3` suffix is dropped, so both
 * `https://example.atlassian.net` and `https://example.atlassian.net/rest/api/3`
 * address the same site.
 */
export function normalizeBaseUrl(baseUrl: string): string {
  let url = baseUrl.trim();
  url = stripTrailingSlashes(url);
  url = url.replace(/\/rest\/api\/3$/i, "");
  return url;
}

/**
 * Build the JQL for a project listing.
 *
 * The project key is quoted, so a key with a dash needs no escaping.
 */
export function buildProjectJql(projectKey: string, extra?: string): string {
  const project = `project = "${projectKey.replace(/"/g, "")}"`;
  const filter = extra?.trim();
  return filter ? `${project} AND (${filter})` : project;
}

/** Whether a status means the site does not know the endpoint. */
function isUnknownEndpoint(error: unknown): boolean {
  return (
    error instanceof JiraError && (error.status === 404 || error.status === 410)
  );
}

/** Whether a status means the site refused the request itself. */
function isRefusedRequest(error: unknown): boolean {
  return error instanceof JiraError && error.status === 400;
}

export class JiraClient {
  readonly baseUrl: string;
  private readonly email: string;
  private readonly apiToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxIssues: number;
  private readonly epicLinkField?: string;
  /** The index of the search endpoint that worked, remembered after the first page. */
  private searchEndpoint = 0;

  constructor(options: JiraClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.email = options.email;
    this.apiToken = options.apiToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.maxIssues = options.maxIssues ?? DEFAULT_MAX_ISSUES;
    this.epicLinkField = options.epicLinkField ?? DEFAULT_EPIC_LINK_FIELD;
  }

  /** The authorization header. The token never leaves this method. */
  private authorization(): string {
    const encoded = Buffer.from(`${this.email}:${this.apiToken}`).toString(
      "base64",
    );
    return `Basic ${encoded}`;
  }

  /**
   * Perform one request against the Jira API.
   *
   * The failure messages name the status and the reason, never the
   * credentials: the authorization header is not part of any message.
   */
  private async request(path: string, search?: URLSearchParams): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (search !== undefined) {
      for (const [key, value] of search) {
        url.searchParams.set(key, value);
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          authorization: this.authorization(),
          accept: "application/json",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (isTimeout(error)) {
        throw timeoutError(url.pathname);
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new JiraError(`The request to ${url.pathname} failed: ${reason}`);
    }

    if (!response.ok) {
      throw responseError(response, url.pathname);
    }

    try {
      return (await response.json()) as unknown;
    } catch (error) {
      // The time limit covers the body as well: an answer that starts and
      // then stalls is a timeout, not a body that is not JSON.
      if (isTimeout(error)) {
        throw timeoutError(url.pathname);
      }
      throw new JiraError(
        `Jira answered with a body that is not JSON for ${url.pathname}.`,
        response.status,
      );
    }
  }

  /**
   * Perform a request against the current API version, and against the
   * earlier one when the site does not know the current one.
   *
   * Jira Cloud serves REST API version 3. Jira Data Center and Jira Server
   * document version 2, and a Data Center instance answers 404 for a version
   * 3 path, so the earlier version is used there.
   */
  private async requestVersioned(
    pathCurrent: string,
    pathEarlier: string,
  ): Promise<unknown> {
    try {
      return await this.request(pathCurrent);
    } catch (error) {
      if (!isUnknownEndpoint(error)) {
        throw error;
      }
      try {
        return await this.request(pathEarlier);
      } catch (earlierError) {
        // Both versions answered the same way, so the first failure is the
        // one to report: it names the path the site serves on Cloud, where
        // a missing resource is a missing resource and not a missing API
        // version.
        const sameStatus =
          error instanceof JiraError &&
          earlierError instanceof JiraError &&
          error.status === earlierError.status;
        throw sameStatus ? error : earlierError;
      }
    }
  }

  /**
   * List the issues of a project.
   *
   * The listing reads every page the site offers, up to the issue cap. When
   * the cap is reached the listing is marked as truncated, because the
   * project was then not covered completely.
   */
  async listIssues(
    projectKey: string,
    options?: { jql?: string; maxIssues?: number; extraFields?: string[] },
  ): Promise<IssueListing> {
    const jql = buildProjectJql(projectKey, options?.jql);
    const limit = Math.min(options?.maxIssues ?? this.maxIssues, this.maxIssues);

    const issues: Issue[] = [];
    const seenKeys = new Set<string>();
    let dropped = 0;
    // Whether this listing was refused the Epic Link field. It is per
    // listing: one refused request must not soften every later listing.
    let epicLinkFieldRefused = false;
    // A field that holds a value which is not an issue key means the epic
    // relation was not read.
    let epicValueUnreadable = false;
    let nextPageToken: string | undefined;
    let startAt = 0;
    /**
     * Why the listing stopped:
     * - `source`: the site said there is nothing more to read;
     * - `cap`: the issue cap was reached and more issues may exist;
     * - `pages`: the page cap was reached and more pages may exist;
     * - `unreadable`: the site's own answer does not prove the listing
     *   complete - it said there was more but gave no way to read it, handed
     *   over an empty or repeated page, or ended short of what was asked for
     *   without stating a total.
     */
    let stopReason:
      | "source"
      | "cap"
      | "pages"
      | "unreadable"
      | undefined;

    for (let page = 0; page < MAX_PAGES && stopReason === undefined; page += 1) {
      const remaining = limit - issues.length;
      if (remaining <= 0) {
        stopReason = "cap";
        break;
      }

      const requested = Math.min(PAGE_SIZE, remaining);
      const search = new URLSearchParams({
        jql,
        maxResults: String(requested),
        fields: [
          issueFields(epicLinkFieldRefused ? undefined : this.epicLinkField),
          ...(options?.extraFields ?? []),
        ].join(","),
      });

      const endpoint = SEARCH_ENDPOINTS[this.searchEndpoint];
      const path = endpoint.path;
      if (!endpoint.cursor) {
        search.set("startAt", String(startAt));
      } else if (nextPageToken !== undefined) {
        search.set("nextPageToken", nextPageToken);
      }

      let payload: unknown;
      try {
        payload = await this.request(path, search);
      } catch (error) {
        if (isRefusedRequest(error) && !epicLinkFieldRefused) {
          // The site refused the request, most likely because of the Epic
          // Link field. Read the same page without it: if that works, the
          // field was the problem, the epic link is then not known, and
          // the listing says so. If it fails too, the request itself is
          // the problem, and its error is reported - the field is not
          // blamed for it, and it is not dropped for the next listing.
          epicLinkFieldRefused = true;
          page -= 1;
          continue;
        }
        if (isUnknownEndpoint(error) && this.searchEndpoint + 1 < SEARCH_ENDPOINTS.length) {
          // The site does not know this endpoint: try the next one from here
          // on, and try this page again against it. The page is not counted
          // twice.
          this.searchEndpoint += 1;
          page -= 1;
          continue;
        }
        throw error;
      }
      const rawIssues = (payload as { issues?: unknown } | undefined)?.issues;
      const rawCount = Array.isArray(rawIssues) ? rawIssues.length : 0;
      // A field that holds a value which cannot be an epic relation means
      // the relation was not read, even though the site answered. Every
      // issue of the page is checked: the field can hold a value on one
      // issue and nothing on the next.
      if (
        (rawIssues as Array<{ fields?: unknown }> | undefined)?.some((raw) =>
          hasUnusableEpicValue(
            raw?.fields,
            epicLinkFieldRefused
              ? undefined
              : effectiveEpicLinkField(this.epicLinkField),
          ),
        )
      ) {
        epicValueUnreadable = true;
      }
      const pageIssues = normalizeIssues(
        rawIssues,
        epicLinkFieldRefused ? undefined : effectiveEpicLinkField(this.epicLinkField),
      );
      dropped += rawCount - pageIssues.length;

      // An issue repeated within one page is one issue: the page's own
      // keys are not in the set yet.
      const seenOnPage = new Set<string>();
      const fresh = pageIssues.filter((issue) => {
        if (seenKeys.has(issue.key) || seenOnPage.has(issue.key)) {
          return false;
        }
        seenOnPage.add(issue.key);
        return true;
      });
      for (const issue of fresh) {
        seenKeys.add(issue.key);
      }
      issues.push(...fresh);

      const pagePayload = payload as
        | { isLast?: unknown; nextPageToken?: unknown; total?: unknown }
        | undefined;

      let sourceHasMore: boolean;
      let unreadable = false;
      if (endpoint.cursor) {
        const isLast = pagePayload?.isLast === true;
        const token =
          typeof pagePayload?.nextPageToken === "string"
            ? pagePayload.nextPageToken
            : undefined;
        if (isLast) {
          sourceHasMore = false;
        } else if (token === undefined) {
          // The site says there is more but gives no way to read it.
          sourceHasMore = false;
          unreadable = true;
        } else if (rawCount === 0) {
          // The site says there is more, gives a way to read it, and then
          // hands over an empty page. The listing is incomplete.
          sourceHasMore = false;
          unreadable = true;
        } else if (pageIssues.length > 0 && fresh.length === 0) {
          // The site repeats a page: every issue on it was read before.
          // Reading it again would only repeat the same issues.
          sourceHasMore = false;
          unreadable = true;
        } else {
          sourceHasMore = true;
          nextPageToken = token;
        }
      } else {
        const total =
          typeof pagePayload?.total === "number" ? pagePayload.total : undefined;
        if (total !== undefined) {
          // The site states how many issues the project holds, so the
          // listing is complete as soon as that many were read.
          const more = startAt + rawCount < total;
          if (rawCount === 0) {
            sourceHasMore = false;
            if (more) {
              // The site says the project holds more issues and hands over
              // an empty page, so the listing is incomplete.
              unreadable = true;
            }
          } else if (pageIssues.length > 0 && fresh.length === 0) {
            // The site repeats a page.
            sourceHasMore = false;
            unreadable = true;
          } else {
            sourceHasMore = more;
          }
        } else {
          // Without a total, the listing ends when the site returns fewer
          // issues than were asked for. A site that caps the page size
          // answers fewer issues than were asked for and still has more, so
          // the listing cannot be called complete.
          if (rawCount === 0) {
            sourceHasMore = false;
            unreadable = true;
          } else if (pageIssues.length > 0 && fresh.length === 0) {
            // The site repeats a page: every issue on it was read before.
            sourceHasMore = false;
            unreadable = true;
          } else if (rawCount >= requested) {
            sourceHasMore = true;
          } else {
            sourceHasMore = false;
            unreadable = true;
          }
        }
        // The offset moves by the number of issues the site returned, not by
        // the number that could be normalized, so the next window does not
        // overlap this one.
        startAt += rawCount;
      }

      if (unreadable) {
        stopReason = "unreadable";
        break;
      }
      if (!sourceHasMore) {
        stopReason = "source";
        break;
      }
      if (issues.length >= limit) {
        stopReason = "cap";
        break;
      }
    }

    if (stopReason === undefined) {
      stopReason = "pages";
    }

    const kept = issues.slice(0, limit);
    // The issues the cap cut off are lost, so they count as dropped.
    dropped += issues.length - kept.length;
    // A listing may be missing issues because the reading stopped early, or
    // because issues were left out for want of a key. When both hold, the
    // reason that stopped the reading wins and `dropped` still reports the
    // count. A listing that covers the whole project carries no reason.
    const truncated = stopReason !== "source" || dropped > 0;
    const stopCode = !truncated
      ? undefined
      : stopReason === "source" || stopReason === undefined
        ? ("dropped" as const)
        : stopReason;
    return {
      issues: kept,
      // An issue without a key is left out of the listing, and such an issue
      // may point at another one. The listing is therefore incomplete when
      // any issue was left out.
      truncated,
      ...(stopCode === undefined ? {} : { stopReason: stopCode }),
      examined: kept.length,
      dropped,
      // A site that refused the Epic Link field was read without it, so the
      // epic relation is not known and the findings that depend on the
      // absence of an epic cannot be stated as fact.
      epicLinkKnown: !epicLinkFieldRefused && !epicValueUnreadable,
    };
  }

  /**
   * Read what the instance reports about itself.
   *
   * The endpoint answers with the deployment type, the version and the health
   * checks the instance runs against itself.
   */
  async getServerInfo(): Promise<ServerInfo> {
    const payload = await this.requestVersioned(
      "/rest/api/3/serverInfo",
      "/rest/api/2/serverInfo",
    );
    return normalizeServerInfo(payload);
  }

  /**
   * Read the part of a project the health report needs.
   *
   * A project that does not exist, or that the account may not read, answers
   * with an error status; the caller turns that into a finding.
   */
  async getProject(projectKey: string): Promise<ProjectSummary> {
    const key = encodeURIComponent(projectKey);
    const payload = await this.requestVersioned(
      `/rest/api/3/project/${key}`,
      `/rest/api/2/project/${key}`,
    );
    const project = normalizeProject(payload);
    if (project === undefined) {
      throw new JiraError(
        `Jira answered without naming the project ${projectKey}.`,
        200,
      );
    }
    return project;
  }

  /** List the release versions of a project. */
  async listVersions(projectKey: string): Promise<ProjectVersion[]> {
    const key = encodeURIComponent(projectKey);
    const payload = await this.requestVersioned(
      `/rest/api/3/project/${key}/versions`,
      `/rest/api/2/project/${key}/versions`,
    );
    return normalizeVersions(payload);
  }
}
