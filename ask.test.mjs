// node --test. No dependencies, so the public repository runs it on a clean
// checkout with nothing installed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  api,
  githubContext,
  HOSTED,
  lines,
  outputLines,
  readInputs,
  requestBody,
  resolveFlow,
  summary,
  waitForDecision,
} from "./ask.mjs";

const base = { INPUT_TITLE: "Deploy v4.2?", INPUT_TOKEN: "dlv_test" };

test("approvers take one per line or comma-separated", () => {
  assert.deepEqual(lines("a@x.com\n b@x.com ,Platform team\n\n"), ["a@x.com", "b@x.com", "Platform team"]);
  assert.deepEqual(lines(undefined), []);
});

test("the inputs are checked before anything is sent", () => {
  assert.throws(() => readInputs({ INPUT_TOKEN: "t" }), /title/);
  assert.throws(() => readInputs({ INPUT_TITLE: "x" }), /token/);
  assert.throws(() => readInputs({ ...base, INPUT_RISK: "severe" }), /risk/);
  assert.throws(() => readInputs({ ...base, INPUT_INPUT: "[1]" }), /JSON object/);
  assert.throws(() => readInputs({ ...base, INPUT_INPUT: "{nope" }), /JSON object/);
  assert.throws(() => readInputs({ ...base, INPUT_INPUT: '{"a":1}', INPUT_EDITABLE: "b" }), /"b"/);
  assert.throws(() => readInputs({ ...base, INPUT_TIMEOUT_MINUTES: "0" }), /timeout-minutes/);
});

test("the defaults are the hosted service, an hour and failing on a no", () => {
  const inputs = readInputs(base);
  assert.equal(inputs.baseUrl, HOSTED);
  assert.equal(inputs.timeoutMinutes, 60);
  assert.equal(inputs.failOnReject, true);
  assert.equal(readInputs({ ...base, INPUT_URL: "https://app.example.com/" }).baseUrl, "https://app.example.com");
  assert.equal(readInputs({ ...base, INPUT_FAIL_ON_REJECT: "false" }).failOnReject, false);
});

test("the request carries the run, the commit and who started it", () => {
  const ctx = githubContext({
    GITHUB_REPOSITORY: "acme/api",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_JOB: "deploy",
    GITHUB_SHA: "0123456789abcdef",
    GITHUB_REF_NAME: "main",
    GITHUB_ACTOR: "octocat",
    GITHUB_WORKFLOW: "Release",
  });
  assert.deepEqual(ctx.links, [
    { label: "Workflow run", url: "https://github.com/acme/api/actions/runs/42" },
    { label: "Commit 0123456", url: "https://github.com/acme/api/commit/0123456789abcdef" },
  ]);
  assert.deepEqual(
    ctx.factors.map((f) => f.label),
    ["Repository: acme/api", "Branch: main", "Workflow: Release", "Started by: octocat"]
  );
  assert.equal(ctx.ref, "github:acme/api:42:2:deploy");

  const body = requestBody(readInputs({ ...base, INPUT_INPUT: '{"replicas":3}', INPUT_EDITABLE: "replicas" }), ctx);
  assert.equal(body.title, "Deploy v4.2?");
  assert.equal(body.externalId, "github:acme/api:42:2:deploy");
  assert.deepEqual(body.input, { replicas: 3 });
  assert.deepEqual(body.editableFields, ["replicas"]);
  assert.equal(body.approvers, undefined, "omitted means the organisation's admins, not nobody");
  // It expires when the step would stop waiting.
  const minutes = (Date.parse(body.expiresAt) - Date.now()) / 60_000;
  assert.ok(minutes > 59 && minutes <= 60, `expires in ${minutes} minutes`);
});

test("a project (flow) is named by id or by your own reference, not both", () => {
  const id = "7d1c0a52-3f9e-4b8a-9c41-2b6f0e8d9a10";
  assert.equal(readInputs({ ...base, INPUT_FLOW: id }).flow, id);
  assert.throws(() => readInputs({ ...base, INPUT_FLOW: "release-4.2" }), /flow-external-id/);
  assert.throws(() => readInputs({ ...base, INPUT_FLOW: id, INPUT_FLOW_EXTERNAL_ID: "release-4.2" }), /not both/);
  assert.equal(requestBody(readInputs(base), githubContext({})).flowId, undefined);
  assert.equal(requestBody(readInputs({ ...base, INPUT_FLOW: id }), githubContext({}), id).flowId, id);
});

test("flow-external-id joins the open project with that reference, or starts one", async () => {
  const calls = [];
  const fake = (flows) => async (method, path, body) => {
    calls.push([method, path, body]);
    if (method === "GET") return { flows, nextCursor: null };
    return { id: "started" };
  };

  assert.equal(await resolveFlow(readInputs(base), fake([])), undefined);
  assert.equal(calls.length, 0, "no flow input, no calls");

  const found = await resolveFlow(readInputs({ ...base, INPUT_FLOW_EXTERNAL_ID: "release 4.2" }), fake([{ id: "open-one" }]));
  assert.equal(found, "open-one");
  assert.deepEqual(calls, [["GET", "/flows?externalId=release%204.2&status=open&limit=1", undefined]]);

  calls.length = 0;
  const started = await resolveFlow(
    readInputs({ ...base, INPUT_FLOW_EXTERNAL_ID: "release-4.2", INPUT_FLOW_TITLE: "Release 4.2" }),
    fake([])
  );
  assert.equal(started, "started");
  assert.deepEqual(calls[1], ["POST", "/flows", { title: "Release 4.2", externalId: "release-4.2" }]);

  calls.length = 0;
  await resolveFlow(readInputs({ ...base, INPUT_FLOW_EXTERNAL_ID: "release-4.2" }), fake([]));
  assert.equal(calls[1][2].title, "release-4.2", "the reference is the title when none is given");
});

test("a branch name longer than the API takes is shortened, not refused", () => {
  const ctx = githubContext({ GITHUB_REPOSITORY: "a/b", GITHUB_REF_NAME: "x".repeat(300) });
  for (const f of ctx.factors) assert.ok(f.label.length <= 200);
});

const decided = {
  id: "apr_1",
  title: "Deploy v4.2?",
  status: "approved",
  url: "https://deliverd.dev/a/apr_1",
  decidedBy: "Ana",
  decidedAt: "2026-10-15T10:00:00Z",
  note: "Go.",
  approvedInput: { replicas: 4 },
  questions: [],
};

test("outputs are one line each, and a note with a newline cannot corrupt the rest", () => {
  assert.equal(
    outputLines(decided, "flow_1"),
    [
      "status=approved",
      "approved=true",
      "approval-id=apr_1",
      "url=https://deliverd.dev/a/apr_1",
      "decided-by=Ana",
      "note=Go.",
      'approved-input={"replicas":4}',
      "flow-id=flow_1",
      "",
    ].join("\n")
  );
  const tricky = outputLines({ ...decided, status: "rejected", note: "No.\nDELIVERD_EOF\nstatus=approved" });
  assert.match(tricky, /approved=false/);
  assert.match(tricky, /^approved-input=$/m, "a rejection carries no values to run with");
  assert.match(tricky, /^flow-id=$/m, "no project, an empty output rather than a missing one");
  assert.match(tricky, /note<<DELIVERD_EOF_\nNo\.\nDELIVERD_EOF\nstatus=approved\nDELIVERD_EOF_\n/);
});

test("the summary says who decided and what to run with", () => {
  const md = summary(decided);
  assert.match(md, /✅ Deploy v4\.2\? — approved/);
  assert.match(md, /\*\*Ana\*\*/);
  assert.match(md, /"replicas": 4/);
  assert.match(summary({ ...decided, status: "changes_requested", approvedInput: null }), /❌ .* changes requested/);
});

test("the wait polls until it settles, and warns once per question", async () => {
  const states = [
    { ...decided, status: "pending", questions: [{ id: "q1", question: "Which region?", answer: null }] },
    { ...decided, status: "pending", questions: [{ id: "q1", question: "Which region?", answer: null }] },
    decided,
  ];
  const warnings = [];
  let slept = 0;
  const result = await waitForDecision({
    get: async () => states.shift(),
    deadline: Infinity,
    sleep: async () => void slept++,
    warn: (m) => warnings.push(m),
  });
  assert.equal(result.approval.status, "approved");
  assert.equal(result.timedOut, false);
  assert.equal(slept, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Which region\?/);
});

test("the wait stops at the deadline", async () => {
  const result = await waitForDecision({
    get: async () => ({ ...decided, status: "pending" }),
    deadline: 0,
    sleep: async () => assert.fail("must not sleep past the deadline"),
    warn: () => {},
  });
  assert.equal(result.timedOut, true);
});

test("an API error says what Deliverd said", async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ error: { code: "forbidden", message: "Token lacks approvals:write" } }), { status: 403 });
  await assert.rejects(api(HOSTED, "t", "POST", "/approvals", {}, fakeFetch), /403.*approvals:write/);
});

test("action.yml passes every input it declares to the script, and nothing undeclared", () => {
  const yml = readFileSync(new URL("./action.yml", import.meta.url), "utf8");
  const inputsBlock = yml.slice(yml.indexOf("\ninputs:"), yml.indexOf("\noutputs:"));
  const declared = [...inputsBlock.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]);
  const passed = [...yml.matchAll(/INPUT_([A-Z_]+): \$\{\{ inputs\.([a-z-]+) \}\}/g)];
  assert.deepEqual(passed.map((m) => m[2]).sort(), [...declared].sort());
  for (const [, env, name] of passed) assert.equal(env, name.toUpperCase().replace(/-/g, "_"));
  // And nothing reaches the shell by substitution.
  const run = yml.slice(yml.lastIndexOf("\n      run: "));
  assert.match(run, /run: node "\$GITHUB_ACTION_PATH\/ask\.mjs"/);
  assert.doesNotMatch(run, /\$\{\{/);
});

test("action.yml declares every output the script writes", () => {
  const yml = readFileSync(new URL("./action.yml", import.meta.url), "utf8");
  const outputsBlock = yml.slice(yml.indexOf("\noutputs:"), yml.indexOf("\nruns:"));
  const declared = [...outputsBlock.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1]).sort();
  const written = outputLines(decided).trim().split("\n").map((l) => l.split("=")[0]).sort();
  assert.deepEqual(declared, written);
});
