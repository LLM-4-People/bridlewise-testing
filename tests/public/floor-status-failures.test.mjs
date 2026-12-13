import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ForgeError } from "../../engine/src/workflow/forge/codes.ts";
import { memoryCredential } from "../../engine/src/workflow/forge/credentials.ts";
import { githubClient } from "../../engine/src/workflow/forge/github.ts";
import { fakeGithub } from "../../engine/test/forge/fake-github.ts";
import { mockDoorClock, serve } from "../../engine/test/support/loopback-upstream.ts";
import { buildStatus } from "../../scripts/floor/status.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

async function githubStatus(client) {
  const status = await buildStatus({ root, client, maxPages: 1 });
  assert.equal(status.github.available, false);
  assert.deepEqual(status.github.runs, []);
  return status.github.reason;
}

test("the status page distinguishes a GitHub response from a failed connection", async () => {
  const fake = fakeGithub();
  const client = githubClient(fake.endpoint(), memoryCredential("test", fake.userToken("test")));
  fake.route("GET", /^\/repos\//u, () => ({ status: 503, body: { message: "timed out /private" }, headers: { "retry-after": "60" } }));
  assert.equal(await githubStatus(client), "GitHub returned HTTP 503");
  serve(() => { throw new Error("fixture closes connection"); });
  assert.equal(await githubStatus(client), "The connection to GitHub failed");
});

test("the status page reports an observed deadline and preserves an unknown cause", async (t) => {
  const endpoint = fakeGithub().endpoint();
  mockDoorClock(t);
  const pending = githubStatus(githubClient(endpoint, {
    principal: "test",
    authorization: (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  }));
  t.mock.timers.tick(endpoint.timeoutMs);
  assert.equal(await pending, "The request to GitHub timed out");
  const unclassified = githubClient(endpoint, {
    principal: "test",
    authorization: async () => { throw new ForgeError("github_unavailable", "timed out /private"); },
  });
  assert.equal(await githubStatus(unclassified), "api-error");
});
