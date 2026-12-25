import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessCompleteness,
  sortFindings,
  summarizeHealth,
  SUMMARY_CATEGORIES,
} from "./summary.js";
import type { Finding } from "../jira/types.js";

function finding(overrides: Partial<Finding> & { issueKey: string }): Finding {
  return {
    category: "orphaned-issue",
    summary: `Summary for ${overrides.issueKey}`,
    detail: "A detail",
    severity: "medium",
    relatedKeys: [],
    ...overrides,
  };
}

test("an empty set of findings is healthy", () => {
  const summary = summarizeHealth([]);
  assert.equal(summary.status, "healthy");
  assert.equal(summary.total, 0);
  assert.deepEqual(summary.topFindings, []);
});

test("a set of findings needs attention", () => {
  const summary = summarizeHealth([finding({ issueKey: "EX-1" })]);
  assert.equal(summary.status, "needs-attention");
  assert.equal(summary.total, 1);
});

test("the summary counts every category, even the empty ones", () => {
  const summary = summarizeHealth([
    finding({ issueKey: "EX-1" }),
    finding({ issueKey: "EX-2", category: "stale-blocker" }),
  ]);
  assert.deepEqual(summary.byCategory, {
    "orphaned-issue": 1,
    "missing-release-version": 0,
    "stale-blocker": 1,
    "broken-hierarchy": 0,
    "issue-hygiene": 0,
    "workflow-problem": 0,
    "release-problem": 0,
  });
});

test("the summary counts the severities", () => {
  const summary = summarizeHealth([
    finding({ issueKey: "EX-1", severity: "high" }),
    finding({ issueKey: "EX-2", severity: "low" }),
    finding({ issueKey: "EX-3", severity: "low" }),
  ]);
  assert.deepEqual(summary.bySeverity, { high: 1, medium: 0, low: 2 });
});

test("the findings are ordered worst first", () => {
  const summary = summarizeHealth([
    finding({ issueKey: "EX-1", severity: "low" }),
    finding({ issueKey: "EX-2", severity: "high" }),
    finding({ issueKey: "EX-3", severity: "medium" }),
  ]);
  assert.deepEqual(
    summary.topFindings.map((entry) => entry.issueKey),
    ["EX-2", "EX-3", "EX-1"],
  );
});

test("the ordering is stable for findings of the same severity", () => {
  const summary = summarizeHealth([
    finding({ issueKey: "EX-2" }),
    finding({ issueKey: "EX-1" }),
  ]);
  assert.deepEqual(
    summary.topFindings.map((entry) => entry.issueKey),
    ["EX-1", "EX-2"],
  );
});

test("the summary caps the findings it lists but not the counts", () => {
  const summary = summarizeHealth(
    [
      finding({ issueKey: "EX-1" }),
      finding({ issueKey: "EX-2" }),
      finding({ issueKey: "EX-3" }),
    ],
    { limit: 2 },
  );
  assert.equal(summary.total, 3);
  assert.equal(summary.topFindings.length, 2);
});

test("a negative limit lists no findings at all", () => {
  const summary = summarizeHealth([finding({ issueKey: "EX-1" })], {
    limit: -1,
  });
  assert.equal(summary.total, 1);
  assert.deepEqual(summary.topFindings, []);
});

test("sorting does not change the array it is given", () => {
  const findings = [
    finding({ issueKey: "EX-2", severity: "low" }),
    finding({ issueKey: "EX-1", severity: "high" }),
  ];
  const sorted = sortFindings(findings);
  assert.equal(sorted[0].issueKey, "EX-1");
  assert.equal(findings[0].issueKey, "EX-2");
});

test("the summary counts every category it lists", () => {
  const summary = summarizeHealth([]);
  assert.deepEqual(
    Object.keys(summary.byCategory).sort(),
    [...SUMMARY_CATEGORIES].sort(),
  );
});

test("an assessment is complete when every issue and the epic relation were read", () => {
  const assessment = assessCompleteness({
    truncated: false,
    dropped: 0,
    epicLinkKnown: true,
  });
  assert.equal(assessment.complete, true);
});

test("the guidance names the reason the listing may be missing issues", () => {
  const reasons = [
    ["cap", /issue limit/],
    ["pages", /page limit/],
    ["unreadable", /did not show that the listing was complete/],
    ["dropped", /left out \(3\)/],
    [undefined, /does not cover the whole project/],
  ] as const;
  for (const [stopReason, expected] of reasons) {
    const assessment = assessCompleteness({
      truncated: true,
      ...(stopReason === undefined ? {} : { stopReason }),
      dropped: 3,
      epicLinkKnown: true,
    });
    assert.equal(assessment.complete, false);
    assert.match(assessment.guidance, expected);
    assert.doesNotMatch(assessment.guidance, /epic relation/);
  }
});

test("an unknown epic relation leaves the assessment incomplete", () => {
  const assessment = assessCompleteness({
    truncated: false,
    dropped: 0,
    epicLinkKnown: false,
  });
  assert.equal(assessment.complete, false);
  assert.match(assessment.guidance, /JIRA_EPIC_LINK_FIELD/);
  assert.doesNotMatch(assessment.guidance, /may not have been read/);
});

test("the guidance names both reasons when both hold", () => {
  const { complete, guidance } = assessCompleteness({
    truncated: true,
    stopReason: "cap",
    dropped: 0,
    epicLinkKnown: false,
  });
  assert.equal(complete, false);
  assert.match(guidance, /issue limit/);
  assert.match(guidance, /JIRA_EPIC_LINK_FIELD/);
});
