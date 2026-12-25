/**
 * The health summary.
 *
 * The summary is the aggregate view: how many findings there are, which
 * category they belong to, how bad they are, and which of them to look at
 * first. It is what a caller reads when it wants one answer rather than the
 * lists of every tool.
 */
import type { Finding, FindingCategory, IssueListing } from "../jira/types.js";

/** The aggregate health of a project. */
export interface HealthSummary {
  /** `healthy` when there is nothing to report. */
  readonly status: "healthy" | "needs-attention";
  /** The number of findings in total. */
  readonly total: number;
  /** The number of findings per category. */
  readonly byCategory: Readonly<Record<FindingCategory, number>>;
  /** The number of findings per severity. */
  readonly bySeverity: Readonly<{ high: number; medium: number; low: number }>;
  /** The findings to look at first, worst first. */
  readonly topFindings: readonly Finding[];
}

/** Whether the summary could look at everything it reports on. */
export interface Assessment {
  /**
   * Whether every issue and the epic relation were read.
   *
   * When it is false, a `healthy` status covers only what was read.
   */
  readonly complete: boolean;
  /** What that means for the reader, and what to do about it. */
  readonly guidance: string;
}

/** The part of a listing that decides whether an assessment is complete. */
export type AssessedListing = Pick<
  IssueListing,
  "truncated" | "stopReason" | "dropped" | "epicLinkKnown"
>;

/** The severity order, worst first. */
const SEVERITY_ORDER: Record<Finding["severity"], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/** Every category, so the summary always reports the same shape. */
const CATEGORIES: readonly FindingCategory[] = [
  "orphaned-issue",
  "missing-release-version",
  "stale-blocker",
  "broken-hierarchy",
  "issue-hygiene",
  "workflow-problem",
  "release-problem",
];

/**
 * Sort findings worst first.
 *
 * The order is total and stable: severity, then category, then issue key, so
 * the same set of findings always produces the same summary.
 */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((left, right) => {
    const bySeverity =
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
    if (bySeverity !== 0) {
      return bySeverity;
    }
    const byCategory = left.category.localeCompare(right.category);
    if (byCategory !== 0) {
      return byCategory;
    }
    return left.issueKey.localeCompare(right.issueKey);
  });
}

/**
 * Summarize a set of findings.
 *
 * `limit` caps the number of findings in `topFindings`; the counts always
 * cover every finding.
 */
export function summarizeHealth(
  findings: readonly Finding[],
  options?: { limit?: number },
): HealthSummary {
  const limit = options?.limit ?? 10;

  const byCategory: Record<FindingCategory, number> = {
    "orphaned-issue": 0,
    "missing-release-version": 0,
    "stale-blocker": 0,
    "broken-hierarchy": 0,
    "issue-hygiene": 0,
    "workflow-problem": 0,
    "release-problem": 0,
  };
  const bySeverity = { high: 0, medium: 0, low: 0 };

  for (const finding of findings) {
    byCategory[finding.category] += 1;
    bySeverity[finding.severity] += 1;
  }

  const ordered = sortFindings(findings);

  return {
    status: findings.length === 0 ? "healthy" : "needs-attention",
    total: findings.length,
    byCategory,
    bySeverity,
    topFindings: ordered.slice(0, Math.max(limit, 0)),
  };
}

/** Why a listing may be missing issues, in words. */
function describeStop(listing: AssessedListing): string {
  switch (listing.stopReason) {
    case "cap":
      return "the reading stopped at the issue limit";
    case "pages":
      return "the reading stopped at the page limit";
    case "unreadable":
      return "Jira's answer did not show that the listing was complete";
    case "dropped":
      return `issues were left out (${listing.dropped})`;
    default:
      return "the listing does not cover the whole project";
  }
}

/**
 * Say whether an assessment is complete, and what to do when it is not.
 *
 * No findings in an incomplete assessment is not a clean bill of health: the
 * problems may sit in the part that was not read. The guidance is built from
 * fixed text and a count, so it carries nothing the site said.
 */
export function assessCompleteness(listing: AssessedListing): Assessment {
  const guidance: string[] = [];
  if (listing.truncated) {
    guidance.push(
      `Some issues of the project may not have been read: ${describeStop(listing)}. ` +
        "The status and the counts cover only the issues that were read. " +
        "Check the rest of the project in Jira before you call it healthy.",
    );
  }
  if (!listing.epicLinkKnown) {
    guidance.push(
      "The epic relation could not be read, so problems that depend on it may be missing. " +
        "Check that JIRA_EPIC_LINK_FIELD names the Epic Link field of this site.",
    );
  }
  if (guidance.length === 0) {
    return {
      complete: true,
      guidance:
        "Every issue this account can see was read, so the status and the counts cover all of them.",
    };
  }
  return { complete: false, guidance: guidance.join(" ") };
}

/** The categories the summary counts. */
export const SUMMARY_CATEGORIES = CATEGORIES;
