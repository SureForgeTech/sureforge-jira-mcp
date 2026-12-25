/**
 * The mock Jira the end-to-end tests talk to.
 *
 * It listens on loopback only and holds invented issues, so no test needs an
 * account or reaches a real Jira.
 */
import { createServer } from "node:http";

// An invented token. It is asserted in place, never printed.
export const DUMMY_TOKEN = "example-e2e-dummy-token";

const MOCK_ISSUES = [
  {
    id: "1",
    key: "EX-1",
    fields: {
      summary: "An issue that stands alone",
      status: { name: "To Do" },
      issuetype: { name: "Task" },
      project: { key: "EXAMPLE" },
      created: "2026-01-01T00:00:00.000+0000",
      updated: "2026-01-01T00:00:00.000+0000",
      fixVersions: [],
      labels: [],
      issuelinks: [],
    },
  },
  {
    id: "2",
    key: "EX-2",
    fields: {
      summary: "An issue with a parent that is gone",
      status: { name: "In Progress" },
      issuetype: { name: "Task" },
      project: { key: "EXAMPLE" },
      created: "2026-01-01T00:00:00.000+0000",
      updated: "2026-01-01T00:00:00.000+0000",
      fixVersions: [{ name: "1.0.0" }],
      labels: [],
      issuelinks: [],
      parent: { key: "EX-404" },
    },
  },
];

/**
 * Start the mock Jira.
 *
 * It answers the search endpoint and the versions endpoint, and it refuses a
 * request that does not carry the expected basic authorization header.
 */
export function startMockJira() {
  const seen = { requests: 0, authorized: false };

  const server = createServer((request, response) => {
    seen.requests += 1;
    const authorization = request.headers.authorization ?? "";
    const expected = `Basic ${Buffer.from(`reader@example.com:${DUMMY_TOKEN}`).toString("base64")}`;
    if (authorization !== expected) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    seen.authorized = true;

    response.writeHead(200, { "content-type": "application/json" });
    if (request.url?.includes("/serverInfo")) {
      response.end(
        JSON.stringify({
          baseUrl: "http://127.0.0.1:0",
          version: "1001.0.0",
          versionNumbers: [1001, 0, 0],
          deploymentType: "Cloud",
          buildNumber: 1001,
          serverTitle: "Jira",
          healthChecks: [],
        }),
      );
      return;
    }
    if (request.url?.includes("/versions")) {
      response.end(
        JSON.stringify([
          { name: "1.0.0", released: true, releaseDate: "2026-02-01" },
          { name: "1.1.0", released: false },
        ]),
      );
      return;
    }
    if (request.url?.includes("/project/")) {
      response.end(
        JSON.stringify({
          key: "EXAMPLE",
          name: "Example project",
          projectTypeKey: "software",
          issueTypes: [{ name: "Task" }],
        }),
      );
      return;
    }
    // The shape of the current search endpoint: the last page says so, so
    // the listing is a complete one and the findings are not softened.
    response.end(
      JSON.stringify({ issues: MOCK_ISSUES, total: MOCK_ISSUES.length, isLast: true }),
    );
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise((done) => server.close(() => done(undefined))),
      });
    });
  });
}
