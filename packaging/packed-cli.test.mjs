/**
 * The test of the package a user installs.
 *
 * It packs the repository, installs the tarball into an empty folder outside
 * the checkout and starts the installed command, so a file or a dependency
 * that is missing from the package fails here. The end-to-end smoke test
 * starts the build of the checkout and cannot see that.
 *
 * The messages are written by hand instead of through the MCP client: the
 * test then owns the process, so it can check how the command exits.
 *
 * The install needs the npm registry for the dependencies. Jira is the mock
 * on loopback.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DUMMY_TOKEN, startMockJira } from "../e2e/mock-jira.mjs";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(
  readFileSync(join(repositoryRoot, "package.json"), "utf8"),
);

/** Pack the repository and install the tarball; returns the command's path. */
function installPackage(workspace) {
  const packed = join(workspace, "packed");
  const installed = join(workspace, "installed");
  mkdirSync(packed);
  mkdirSync(installed);

  // `prepack` builds first, so the tarball never holds an older build.
  execFileSync("npm", ["pack", "--pack-destination", packed], {
    cwd: repositoryRoot,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const tarballs = readdirSync(packed);
  assert.equal(tarballs.length, 1, "one tarball was packed");

  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      installed,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(packed, tarballs[0]),
    ],
    { cwd: installed, stdio: ["ignore", "ignore", "inherit"] },
  );
  return join(installed, "node_modules", ".bin", "sureforge-jira-mcp");
}

test("the packed CLI answers over stdio from an empty folder", { timeout: 300_000 }, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "sureforge-jira-mcp-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const command = installPackage(workspace);

  const mock = await startMockJira();
  t.after(() => mock.close());

  const child = spawn(command, [], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      JIRA_BASE_URL: mock.baseUrl,
      JIRA_EMAIL: "reader@example.com",
      JIRA_API_TOKEN: DUMMY_TOKEN,
      JIRA_PROJECT_KEY: "EXAMPLE",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const closed = once(child, "close");

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  // One JSON message per line, in both directions.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let lastId = 0;
  const request = async (method, params) => {
    lastId += 1;
    send({ id: lastId, method, params });
    const line = await lines.next();
    assert.equal(line.done, false, `the command ended early: ${stderr}`);
    const answer = JSON.parse(line.value);
    assert.equal(answer.id, lastId);
    assert.equal(answer.error, undefined);
    return answer.result;
  };

  const started = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "packed-cli-test", version: "1.0.0" },
  });
  assert.equal(started.serverInfo.name, manifest.name);
  assert.equal(started.serverInfo.version, manifest.version);
  send({ method: "notifications/initialized" });

  const { tools } = await request("tools/list", {});
  assert.ok(tools.some((tool) => tool.name === "jira_find_orphaned_issues"));
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint === true));

  const result = await request("tools/call", {
    name: "jira_find_orphaned_issues",
    arguments: {},
  });
  const report = JSON.parse(result.content[0].text);
  assert.equal(report.count, 1);
  assert.equal(report.findings[0].issueKey, "EX-1");
  assert.equal(mock.seen.authorized, true, "the mock Jira was asked");

  // A host stops the server by closing its input.
  child.stdin.end();
  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.equal(stderr.includes(DUMMY_TOKEN), false);
});
