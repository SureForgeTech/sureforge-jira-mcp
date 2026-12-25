import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Assessment } from "./health/summary.js";
import { createJiraServer, TOOL_NAMES, type JiraReader } from "./server.js";
import { JiraClient } from "./jira/client.js";
import type {
  Issue,
  ProjectSummary,
  ProjectVersion,
  ServerInfo,
} from "./jira/types.js";
import { EXAMPLE_VERSIONS, makeIssue, NOW } from "./testing/fixtures.js";

const ISSUES: Issue[] = [
  makeIssue({ key: "EX-1" }),
  makeIssue({ key: "EX-2", parentKey: "EX-1", fixVersions: ["1.1.0"] }),
  makeIssue({
    key: "EX-3",
    updated: "2026-01-01T00:00:00.000Z",
    issueLinks: [{ type: "Blocks", direction: "outward", targetKey: "EX-4" }],
  }),
  makeIssue({ key: "EX-4", fixVersions: ["1.0.0"] }),
  makeIssue({ key: "EX-5", parentKey: "EX-404" }),
  makeIssue({ key: "EX-6", fixVersions: ["9.9.9"] }),
];

/** The instance the example fixtures describe. */
const EXAMPLE_SERVER_INFO: ServerInfo = {
  baseUrl: "https://example.atlassian.net",
  version: "1001.0.0",
  deploymentType: "Cloud",
  buildNumber: 1001,
  serverTitle: "Jira",
  healthChecks: [],
  healthChecksReported: false,
};

/** The project the example fixtures describe. */
const EXAMPLE_PROJECT: ProjectSummary = {
  key: "EXAMPLE",
  name: "Example project",
  projectTypeKey: "software",
  issueTypes: ["Task", "Bug", "Epic"],
};

/** A reader that answers from the example fixtures. */
function reader(overrides?: Partial<JiraReader>): JiraReader {
  return {
    listIssues: async () => ({
      issues: ISSUES,
      truncated: false,
      dropped: 0, epicLinkKnown: true,
      examined: ISSUES.length,
    }),
    listVersions: async (): Promise<ProjectVersion[]> => EXAMPLE_VERSIONS,
    getServerInfo: async (): Promise<ServerInfo> => EXAMPLE_SERVER_INFO,
    getProject: async (): Promise<ProjectSummary> => EXAMPLE_PROJECT,
    ...overrides,
  };
}

/** Connect a client to a fresh server over an in-memory transport. */
async function connect(source: JiraReader): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createJiraServer({
    reader: source,
    projectKey: "EXAMPLE",
    staleDays: 14,
    maxDepth: 5,
    staleInProgressDays: 30,
    now: () => NOW,
    secrets: ["example-token-value"],
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Read the JSON payload a tool returned. */
function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content;
  assert.equal(content.length, 1);
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

test("the server publishes exactly the health tools", async () => {
  const { client, close } = await connect(reader());
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [...TOOL_NAMES].sort(),
    );
  } finally {
    await close();
  }
});

test("every tool is announced as read-only", async () => {
  const { client, close } = await connect(reader());
  try {
    const tools = await client.listTools();
    for (const tool of tools.tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    }
  } finally {
    await close();
  }
});

test("the orphaned issue tool reports the issues that stand on their own", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.projectKey, "EXAMPLE");
    const findings = body.findings as Array<{ issueKey: string }>;
    // EX-1 has a child, EX-2 has a parent, EX-3 has a link and EX-5 has a
    // parent, so only EX-4 and EX-6 stand on their own.
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-4", "EX-6"],
    );
  } finally {
    await close();
  }
});

test("the missing release version tool reports the unknown version", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_missing_release_versions",
      arguments: {},
    });
    const findings = payload(result).findings as Array<{
      issueKey: string;
      detail: string;
    }>;
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-2", "EX-6"],
    );
  } finally {
    await close();
  }
});

test("the stale blocker tool reports the blocker of released work", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_stale_blockers",
      arguments: {},
    });
    const findings = payload(result).findings as Array<{
      issueKey: string;
      severity: string;
    }>;
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-3"],
    );
    assert.equal(findings[0].severity, "high");
  } finally {
    await close();
  }
});

test("the stale blocker tool takes a threshold of its own", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_stale_blockers",
      arguments: { staleDays: 1 },
    });
    const findings = payload(result).findings as Array<{ issueKey: string }>;
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-3"],
    );
  } finally {
    await close();
  }
});

test("the broken hierarchy tool reports the missing parent", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_broken_hierarchies",
      arguments: {},
    });
    const findings = payload(result).findings as Array<{
      issueKey: string;
      severity: string;
    }>;
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-5"],
    );
    assert.equal(findings[0].severity, "high");
  } finally {
    await close();
  }
});

test("the summary counts every category", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.status, "needs-attention");
    assert.equal(body.projectKey, "EXAMPLE");
    assert.deepEqual(body.byCategory, {
      "orphaned-issue": 2,
      "missing-release-version": 2,
      "stale-blocker": 1,
      "broken-hierarchy": 1,
      // The summary counts the hygiene findings too: an agent that reads
      // only the summary must not be told a project with hygiene problems
      // is free of them.
      "issue-hygiene": 6,
      "workflow-problem": 0,
      // The fixture releases 1.0.0 while EX-4 in it is still open, and it
      // holds the empty version 2.0.0.
      "release-problem": 2,
    });
    assert.equal(body.total, 14);
  } finally {
    await close();
  }
});

test("the workflow tool reports a closed issue with open work on a partial listing", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            status: "Done",
            statusCategory: "done",
            resolution: "Done",
          }),
          makeIssue({ key: "EX-2", parentKey: "EX-1", statusCategory: "new" }),
        ],
        // The listing may be missing issues, which does not silence a rule
        // that needs only the two issues it names.
        truncated: true,
        dropped: 1,
        examined: 2,
        epicLinkKnown: true,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_workflow_problems",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.truncated, true);
    const findings = body.findings as Array<{ issueKey: string }>;
    assert.equal(findings.length, 1);
    assert.equal(findings[0].issueKey, "EX-1");
  } finally {
    await close();
  }
});

test("the release tool reports the releases that do not say what they should say", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            fixVersions: ["1.0.0"],
            statusCategory: "new",
          }),
        ],
        truncated: false,
        dropped: 0,
        examined: 1,
        epicLinkKnown: true,
      }),
      listVersions: async () => [
        {
          name: "1.0.0",
          released: true,
          releaseDate: "2026-02-01",
          archived: false,
        },
      ],
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_release_problems",
      arguments: {},
    });
    const body = payload(result);
    const findings = body.findings as Array<{
      issueKey: string;
      category: string;
      severity: string;
    }>;
    assert.equal(findings.length, 1);
    assert.equal(findings[0].issueKey, "1.0.0");
    assert.equal(findings[0].category, "release-problem");
    assert.equal(findings[0].severity, "high");
  } finally {
    await close();
  }
});

test("a truncated listing softens the release finding that holds nothing", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [],
        truncated: true,
        dropped: 1500,
        examined: 0,
        epicLinkKnown: true,
      }),
      listVersions: async () => [
        {
          name: "2.0.0",
          released: false,
          archived: false,
        },
      ],
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_release_problems",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.truncated, true);
    const findings = body.findings as Array<{ detail: string }>;
    assert.equal(findings.length, 1);
    assert.match(
      findings[0].detail,
      /does not cover the whole project/,
      "an incomplete listing cannot prove that the version holds nothing",
    );
  } finally {
    await close();
  }
});

test("a truncated listing softens the release finding in the summary too", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [],
        truncated: true,
        dropped: 1500,
        examined: 0,
        epicLinkKnown: true,
      }),
      listVersions: async () => [
        { name: "2.0.0", released: false, archived: false },
      ],
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    const body = payload(result);
    const findings = (body.topFindings as Array<{ detail: string }>) ?? [];
    assert.ok(
      findings.some((finding) =>
        finding.detail.includes("does not cover the whole project"),
      ),
      "the summary must not claim that a version holds nothing either",
    );
  } finally {
    await close();
  }
});

test("the summary counts the release findings", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            fixVersions: ["1.0.0"],
            statusCategory: "new",
          }),
        ],
        truncated: false,
        dropped: 0,
        examined: 1,
        epicLinkKnown: true,
      }),
      listVersions: async () => [
        {
          name: "1.0.0",
          released: true,
          releaseDate: "2026-02-01",
          archived: false,
        },
      ],
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(
      (body.byCategory as Record<string, number>)["release-problem"],
      1,
      "an agent that reads only the summary must see the release findings",
    );
  } finally {
    await close();
  }
});

test("the summary counts the workflow findings", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            status: "Done",
            statusCategory: "done",
          }),
        ],
        truncated: false,
        dropped: 0,
        examined: 1,
        epicLinkKnown: true,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(
      (body.byCategory as Record<string, number>)["workflow-problem"],
      1,
      "an agent that reads only the summary must see the workflow findings",
    );
  } finally {
    await close();
  }
});

test("the summary is healthy when there is nothing to report", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({ issues: [], truncated: false, dropped: 0, epicLinkKnown: true, examined: 0 }),
      listVersions: async () => [],
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    assert.equal(payload(result).status, "healthy");
  } finally {
    await close();
  }
});

test("the summary says that a clean scan of the whole project is complete", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [],
        truncated: false,
        dropped: 0,
        epicLinkKnown: true,
        examined: 0,
      }),
      listVersions: async () => [],
    }),
  );
  try {
    const body = payload(
      await client.callTool({ name: "jira_health_summary", arguments: {} }),
    );
    assert.equal(body.status, "healthy");
    assert.equal(body.total, 0);
    const assessment = body.assessment as Assessment;
    assert.equal(assessment.complete, true);
    assert.match(assessment.guidance, /this account can see/);
  } finally {
    await close();
  }
});

test("the summary does not pass off a truncated scan without findings as complete", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [],
        truncated: true,
        stopReason: "unreadable",
        dropped: 0,
        epicLinkKnown: true,
        examined: 0,
      }),
      listVersions: async () => [],
    }),
  );
  try {
    const body = payload(
      await client.callTool({ name: "jira_health_summary", arguments: {} }),
    );
    // The documented status keeps its meaning; the assessment qualifies it.
    assert.equal(body.status, "healthy");
    assert.equal(body.total, 0);
    assert.equal(body.truncated, true);
    assert.equal(body.truncatedReason, "unreadable");
    const assessment = body.assessment as Assessment;
    assert.equal(assessment.complete, false);
    assert.match(assessment.guidance, /before you call it healthy/);
  } finally {
    await close();
  }
});

test("the summary says that a truncated scan with findings is incomplete", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: ISSUES,
        truncated: true,
        stopReason: "cap",
        dropped: 0,
        epicLinkKnown: true,
        examined: ISSUES.length,
      }),
    }),
  );
  try {
    const body = payload(
      await client.callTool({ name: "jira_health_summary", arguments: {} }),
    );
    assert.equal(body.status, "needs-attention");
    // The counts are the ones the complete scan of these issues reports.
    assert.equal(body.total, 14);
    const assessment = body.assessment as Assessment;
    assert.equal(assessment.complete, false);
    assert.match(assessment.guidance, /stopped at the issue limit/);
  } finally {
    await close();
  }
});

test("the tools report how many issues they looked at", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.issuesExamined, ISSUES.length);
    assert.equal(body.truncated, undefined);
    assert.equal(
      body.truncatedReason,
      undefined,
      "a complete listing reports no reason of its own",
    );
  } finally {
    await close();
  }
});

test("a truncated listing is reported and softens the missing parent finding", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: ISSUES,
        truncated: true,
        stopReason: "pages",
        dropped: 0, epicLinkKnown: true,
        examined: ISSUES.length,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_broken_hierarchies",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.truncated, true);
    assert.equal(
      body.truncatedReason,
      "pages",
      "the caller is told why the listing may be missing issues",
    );
    const findings = body.findings as Array<{
      severity: string;
      detail: string;
    }>;
    assert.equal(findings[0].severity, "low");
    assert.match(findings[0].detail, /does not cover the whole project/);
  } finally {
    await close();
  }
});

test("a limit keeps the findings that matter, not the ones that come first", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          // A medium finding first: EX-1 blocks work in a version that is
          // not released, so it is medium.
          makeIssue({
            key: "EX-1",
            updated: "2026-01-01T00:00:00.000Z",
            issueLinks: [
              { type: "Blocks", direction: "outward", targetKey: "EX-3" },
            ],
          }),
          // A high finding second: EX-2 blocks work in a released version.
          makeIssue({
            key: "EX-2",
            updated: "2026-01-01T00:00:00.000Z",
            issueLinks: [
              { type: "Blocks", direction: "outward", targetKey: "EX-4" },
            ],
          }),
          makeIssue({ key: "EX-3", fixVersions: ["2.0.0"] }),
          makeIssue({ key: "EX-4", fixVersions: ["1.0.0"] }),
        ],
        truncated: false,
        dropped: 0, epicLinkKnown: true,
        examined: 4,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_stale_blockers",
      arguments: { limit: 1 },
    });
    const findings = payload(result).findings as Array<{
      issueKey: string;
      severity: string;
    }>;
    assert.equal(findings.length, 1);
    assert.equal(findings[0].issueKey, "EX-2");
    assert.equal(findings[0].severity, "high");
  } finally {
    await close();
  }
});

test("a truncated listing softens the orphan finding", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-1" })],
        truncated: true,
        dropped: 0, epicLinkKnown: true,
        examined: 1,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.truncated, true);
    const findings = body.findings as Array<{
      severity: string;
      detail: string;
    }>;
    assert.equal(findings[0].severity, "low");
    assert.match(findings[0].detail, /no issue in the listing of 1 issues/);
  } finally {
    await close();
  }
});

test("the workflow tool reports the issues that disagree with the workflow", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            status: "Done",
            statusCategory: "done",
          }),
          makeIssue({
            key: "EX-2",
            status: "In Progress",
            statusCategory: "indeterminate",
            resolution: "Fixed",
          }),
        ],
        truncated: false,
        dropped: 0,
        examined: 2,
        epicLinkKnown: true,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_workflow_problems",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.projectKey, "EXAMPLE");
    const findings = body.findings as Array<{ issueKey: string; detail: string }>;
    assert.equal(findings.length, 2);
    assert.ok(
      findings.some((finding) => finding.detail.includes("no resolution")),
    );
    assert.ok(
      findings.some((finding) => finding.detail.includes("resolved as Fixed")),
    );
  } finally {
    await close();
  }
});

test("the tools that read the description and the assignee ask for them", async () => {
  const asked: Array<string[] | undefined> = [];
  const { client, close } = await connect(
    reader({
      listIssues: async (
        _projectKey: string,
        options?: { extraFields?: string[] },
      ) => {
        asked.push(options?.extraFields);
        return {
          issues: ISSUES,
          truncated: false,
          dropped: 0,
          examined: ISSUES.length,
          epicLinkKnown: true,
        };
      },
    }),
  );
  try {
    await client.callTool({
      name: "jira_find_issue_hygiene_problems",
      arguments: {},
    });
    await client.callTool({ name: "jira_health_summary", arguments: {} });
    await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });

    assert.deepEqual(asked[0], ["description", "assignee"]);
    assert.deepEqual(asked[1], ["description", "assignee"]);
    assert.equal(
      asked[2],
      undefined,
      "a tool that does not read them does not ask for them",
    );
  } finally {
    await close();
  }
});

test("the hygiene tool reports the issues that are not kept well enough", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [
          makeIssue({
            key: "EX-1",
            summary: "",
            descriptionPresent: false,
            priority: "Medium",
            status: "In Progress",
            statusCategory: "indeterminate",
            assigned: false,
          }),
        ],
        truncated: false,
        dropped: 0,
        examined: 1,
        epicLinkKnown: true,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_issue_hygiene_problems",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.projectKey, "EXAMPLE");
    const findings = body.findings as Array<{ detail: string }>;
    assert.ok(findings.some((finding) => finding.detail.includes("no summary")));
    assert.ok(
      findings.some((finding) => finding.detail.includes("no description")),
    );
    assert.ok(
      findings.some((finding) => finding.detail.includes("no assignee")),
    );
  } finally {
    await close();
  }
});

test("the installation tool reports the deployment and the project", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_check_installation",
      arguments: {},
    });
    const body = payload(result);
    const deployment = body.deployment as { type: string; reportedType?: string };
    const project = body.project as { found: boolean; key: string };
    assert.equal(body.status, "healthy");
    assert.equal(deployment.type, "cloud");
    assert.equal(deployment.reportedType, "Cloud");
    assert.equal(project.found, true);
    assert.equal(project.key, "EXAMPLE");
    assert.ok(Array.isArray(body.guidance));
    assert.ok((body.guidance as string[]).length > 0);
  } finally {
    await close();
  }
});

test("the installation tool still reports when the project cannot be read", async () => {
  const { client, close } = await connect(
    reader({
      getProject: async () => {
        throw new Error("Jira answered 404 Not Found for /rest/api/3/project/EXAMPLE.");
      },
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_check_installation",
      arguments: {},
    });
    const body = payload(result);
    const deployment = body.deployment as { type: string };
    const project = body.project as { found: boolean; error?: string };
    assert.equal(body.status, "needs-attention");
    assert.equal(project.found, false);
    assert.match(project.error ?? "", /404/);
    assert.equal(deployment.type, "cloud");
  } finally {
    await close();
  }
});

test("the installation tool never carries the token in its error", async () => {
  const { client, close } = await connect(
    reader({
      getProject: async () => {
        throw new Error("The request failed for token example-token-value");
      },
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_check_installation",
      arguments: {},
    });
    const body = payload(result);
    const project = body.project as { error?: string };
    assert.equal((body as { isError?: boolean }).isError, undefined);
    assert.equal(project.error?.includes("example-token-value"), false);
    assert.match(project.error ?? "", /\*\*\*/);
  } finally {
    await close();
  }
});

test("the tools that do not use the versions do not ask for them", async () => {
  const { client, close } = await connect(
    reader({
      listVersions: async () => {
        throw new Error("the versions endpoint must not be called here");
      },
    }),
  );
  try {
    const orphaned = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    assert.notEqual((orphaned as { isError?: boolean }).isError, true);

    const hierarchies = await client.callTool({
      name: "jira_find_broken_hierarchies",
      arguments: {},
    });
    assert.notEqual((hierarchies as { isError?: boolean }).isError, true);
  } finally {
    await close();
  }
});

test("the tools that use the versions still ask for them", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_missing_release_versions",
      arguments: {},
    });
    const findings = payload(result).findings as Array<{ issueKey: string }>;
    assert.deepEqual(
      findings.map((finding) => finding.issueKey),
      ["EX-2", "EX-6"],
    );
  } finally {
    await close();
  }
});

test("a listing that does not know the epic relation softens the findings", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-1" })],
        truncated: false,
        dropped: 0,
        examined: 1,
        // The site refused the Epic Link field, so the epic relation is
        // unknown and the findings cannot state that there is no epic.
        epicLinkKnown: false,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.epicLinkKnown, false);
    const findings = body.findings as Array<{
      severity: string;
      detail: string;
    }>;
    assert.equal(findings[0].severity, "low");
    // The listing covers the project, so the finding does not claim that it
    // does not; what it cannot say is whether the issue has an epic, or
    // whether the issues that point at it are all listed.
    assert.doesNotMatch(findings[0].detail, /does not cover the whole project/);
    assert.match(findings[0].detail, /epic relation could not be read/);
  } finally {
    await close();
  }
});

test("the result says how many issues the site left out", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-1" })],
        truncated: true,
        dropped: 3,
        examined: 1,
        epicLinkKnown: true,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.issuesDropped, 3);
    assert.equal(body.truncated, true);
  } finally {
    await close();
  }
});

test("the tools accept another project key", async () => {
  const asked: string[] = [];
  const { client, close } = await connect(
    reader({
      listIssues: async (projectKey: string) => {
        asked.push(projectKey);
        return { issues: [], truncated: false, dropped: 0, epicLinkKnown: true, examined: 0 };
      },
    }),
  );
  try {
    await client.callTool({
      name: "jira_health_summary",
      arguments: { projectKey: "other" },
    });
    assert.ok(asked.includes("OTHER"));
  } finally {
    await close();
  }
});

test("a failure from Jira is reported as a tool error", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => {
        throw new Error("Jira answered 401 Unauthorized");
      },
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    assert.equal((result as { isError?: boolean }).isError, true);
  } finally {
    await close();
  }
});

test("a refusal reaches the caller as a fixed code and a next step", async () => {
  const site = new JiraClient({
    baseUrl: "https://example.atlassian.net",
    email: "reader@example.com",
    apiToken: "example-token-value",
    fetchImpl: (async () =>
      new Response("Private issue text", { status: 403 })) as typeof fetch,
  });
  const { client, close } = await connect(site);
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    assert.equal(result.isError, true);
    const body = payload(result);
    assert.equal(body.code, "forbidden");
    assert.match(String(body.error), /read access to the project/);
    assert.doesNotMatch(String(body.error), /Private/);
  } finally {
    await close();
  }
});

test("an error message never carries the token", async () => {
  const { client, close } = await connect(
    reader({
      listIssues: async () => {
        throw new Error("failed for token example-token-value");
      },
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_health_summary",
      arguments: {},
    });
    const content = (result as { content: Array<{ text: string }> }).content;
    assert.equal(content[0].text.includes("example-token-value"), false);
    assert.match(content[0].text, /\*\*\*/);
  } finally {
    await close();
  }
});

test("a limit that is not a positive number is refused", async () => {
  const { client, close } = await connect(reader());
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: { limit: 0 },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
  } finally {
    await close();
  }
});

test("a listing that left issues out says how many", async () => {
  // The count is part of the report: a listing that dropped issues is
  // incomplete, and the tool says how many were left out.
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: ISSUES,
        truncated: false,
        dropped: 3,
        epicLinkKnown: true,
        examined: ISSUES.length,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    assert.equal(body.issuesDropped, 3);
  } finally {
    await close();
  }
});

test("a missing parent stays high when the listing is complete but the epic relation is unknown", async () => {
  // The listing covers the whole project, so a parent that is not in it
  // does not exist. The epic relation being unknown says nothing about
  // that, and must not downgrade the finding.
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-7", parentKey: "EX-404" })],
        truncated: false,
        dropped: 0,
        epicLinkKnown: false,
        examined: 1,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_broken_hierarchies",
      arguments: {},
    });
    const body = payload(result);
    const findings = body.findings as Array<{
      category: string;
      severity: string;
      detail: string;
    }>;
    const hierarchy = findings.find((f) => f.category === "broken-hierarchy");
    assert.equal(hierarchy?.severity, "high");
    assert.match(hierarchy?.detail ?? "", /The parent EX-404 does not exist\./);
  } finally {
    await close();
  }
});

test("an unknown epic relation is hedged where it is used", async () => {
  // The listing is complete, but the epic relation was not read: the
  // findings that depend on it are hedged, and the listing is not
  // described as if it were missing issues.
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-8", epicKey: "EX-999" })],
        truncated: false,
        dropped: 0,
        epicLinkKnown: false,
        examined: 1,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_broken_hierarchies",
      arguments: {},
    });
    const body = payload(result);
    const findings = body.findings as Array<{
      category: string;
      severity: string;
      detail: string;
    }>;
    const hierarchy = findings.find((f) => f.category === "broken-hierarchy");
    assert.equal(hierarchy?.severity, "low");
    assert.match(hierarchy?.detail ?? "", /epic relation could not be read/);
    // The listing covers the project, so it is not described as if it did
    // not.
    assert.doesNotMatch(hierarchy?.detail ?? "", /does not cover the whole project/);
  } finally {
    await close();
  }
});

test("an orphan says what it cannot know about the epic relation", async () => {
  // The listing is complete, but the epic relation was not read, so the
  // finding must not claim that the issue has no epic, and must not claim
  // that nothing points at it: an epic's children point at it through the
  // link that was not read.
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-9" })],
        truncated: false,
        dropped: 0,
        epicLinkKnown: false,
        examined: 1,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    const findings = body.findings as Array<{
      category: string;
      severity: string;
      detail: string;
    }>;
    const orphan = findings.find((f) => f.category === "orphaned-issue");
    assert.equal(orphan?.severity, "low");
    assert.doesNotMatch(orphan?.detail ?? "", /no epic/);
    assert.match(orphan?.detail ?? "", /epic relation could not be read/);
  } finally {
    await close();
  }
});

test("an orphan says the listing does not cover the project and the epic is unknown", async () => {
  // Both unknowns at once: the listing may be missing issues, and the
  // epic relation was not read. The finding says what is unknown, and
  // does not claim that the listing points at nothing.
  const { client, close } = await connect(
    reader({
      listIssues: async () => ({
        issues: [makeIssue({ key: "EX-1" })],
        truncated: true,
        dropped: 0,
        epicLinkKnown: false,
        examined: 1,
      }),
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_find_orphaned_issues",
      arguments: {},
    });
    const body = payload(result);
    const findings = body.findings as Array<{ severity: string; detail: string }>;
    assert.equal(findings[0].severity, "low");
    assert.match(findings[0].detail, /epic relation could not be read/);
    assert.match(findings[0].detail, /listing does not cover the whole project/);
    assert.doesNotMatch(findings[0].detail, /no issue in the listing of \d+ issues points at it/);
  } finally {
    await close();
  }
});

test("the installation tool uses the project key it is given", async () => {
  const asked: string[] = [];
  const { client, close } = await connect(
    reader({
      getProject: async (projectKey: string) => {
        asked.push(projectKey);
        return {
          key: projectKey,
          name: "Another project",
          projectTypeKey: "software",
          issueTypes: [],
        };
      },
    }),
  );
  try {
    const result = await client.callTool({
      name: "jira_check_installation",
      arguments: { projectKey: "other" },
    });
    assert.deepEqual(asked, ["OTHER"]);
    const project = payload(result).project as { key: string };
    assert.equal(project.key, "OTHER");
  } finally {
    await close();
  }
});
