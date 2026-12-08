// Ask a person to approve a step of a GitHub Actions job, and wait for them.
//
// No dependencies: the runner already has Node, and an action that installs
// packages on every run is slower and has a supply chain. Everything the
// action needs is `fetch` and the files GitHub hands it.
//
// Exported functions are pure where they can be, so ask.test.mjs exercises
// them without a network; `main()` is the only part that talks to Deliverd.

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const POLL_SECONDS = 10;
export const HOSTED = "https://deliverd.dev";
const SETTLED = new Set(["approved", "rejected", "changes_requested", "expired", "cancelled"]);
const RISKS = new Set(["low", "medium", "high", "critical"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One entry per non-empty line, trimmed. Commas also separate, for one-line YAML. */
export function lines(value) {
  return (value ?? "")
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The inputs, read and checked before anything is sent, so a typo raises no
 * request that somebody then has to ignore.
 */
export function readInputs(env) {
  const title = (env.INPUT_TITLE ?? "").trim();
  if (!title) throw new Error("`title` is required: what is being asked, as a headline.");
  const token = (env.INPUT_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "`token` is required: an API token with approvals:write and approvals:read, passed as ${{ secrets.DELIVERD_TOKEN }}."
    );
  }

  const risk = (env.INPUT_RISK ?? "").trim() || undefined;
  if (risk && !RISKS.has(risk)) throw new Error(`\`risk\` is low, medium, high or critical, not "${risk}".`);

  let input;
  if ((env.INPUT_INPUT ?? "").trim()) {
    try {
      input = JSON.parse(env.INPUT_INPUT);
    } catch {
      throw new Error("`input` must be a JSON object, e.g. {\"environment\": \"production\"}.");
    }
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("`input` must be a JSON object, not an array or a single value.");
    }
  }
  const editable = lines(env.INPUT_EDITABLE);
  for (const field of editable) {
    if (!input || !(field in input)) {
      throw new Error(`\`editable\` names "${field}", which is not a field of \`input\`.`);
    }
  }

  const minutes = Number((env.INPUT_TIMEOUT_MINUTES ?? "").trim() || "60");
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error("`timeout-minutes` is a number of minutes greater than zero.");
  }

  const flow = (env.INPUT_FLOW ?? "").trim() || undefined;
  const flowExternalId = (env.INPUT_FLOW_EXTERNAL_ID ?? "").trim() || undefined;
  if (flow && flowExternalId) {
    throw new Error("Pass `flow` or `flow-external-id`, not both: one names the project (flow), the other finds or starts it.");
  }
  if (flow && !UUID.test(flow)) throw new Error(`\`flow\` is a flow id, a UUID, not "${flow}". To name it by your own reference, use \`flow-external-id\`.`);
  if (flowExternalId && flowExternalId.length > 200) throw new Error("`flow-external-id` is at most 200 characters.");

  return {
    title,
    flow,
    flowExternalId,
    flowTitle: (env.INPUT_FLOW_TITLE ?? "").trim().slice(0, 200) || undefined,
    why: (env.INPUT_WHY ?? "").trim() || undefined,
    approvers: lines(env.INPUT_APPROVERS),
    risk,
    input,
    editable,
    timeoutMinutes: minutes,
    ref: (env.INPUT_REF ?? "").trim() || undefined,
    baseUrl: ((env.INPUT_URL ?? "").trim() || HOSTED).replace(/\/+$/, ""),
    token,
    failOnReject: (env.INPUT_FAIL_ON_REJECT ?? "true").trim() !== "false",
  };
}

/**
 * What the approver sees about where the request came from, taken from the
 * variables GitHub sets on every runner. A person asked to approve a deploy
 * wants the run, the commit and who started it one click away, and nobody
 * writing a workflow should have to remember to pass them.
 */
export function githubContext(env) {
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) return { links: [], factors: [], metadata: {}, ref: undefined };
  const sha = env.GITHUB_SHA ?? "";
  const runUrl = env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  const links = [];
  if (runUrl) links.push({ label: "Workflow run", url: runUrl });
  if (sha) links.push({ label: `Commit ${sha.slice(0, 7)}`, url: `${server}/${repo}/commit/${sha}` });

  const factors = [{ label: `Repository: ${repo}`, status: "info" }];
  const branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
  if (branch) factors.push({ label: `Branch: ${branch}`, status: "info" });
  if (env.GITHUB_WORKFLOW) factors.push({ label: `Workflow: ${env.GITHUB_WORKFLOW}`, status: "info" });
  if (env.GITHUB_ACTOR) factors.push({ label: `Started by: ${env.GITHUB_ACTOR}`, status: "info" });

  // Truncated, not refused: the API takes 200 characters, and a long branch
  // name must not stop a deploy from being asked about.
  for (const f of factors) f.label = f.label.slice(0, 200);

  return {
    links,
    factors,
    metadata: {
      github: {
        repository: repo,
        runId: env.GITHUB_RUN_ID,
        runAttempt: env.GITHUB_RUN_ATTEMPT,
        workflow: env.GITHUB_WORKFLOW,
        job: env.GITHUB_JOB,
        sha,
        ref: env.GITHUB_REF,
        actor: env.GITHUB_ACTOR,
        event: env.GITHUB_EVENT_NAME,
      },
    },
    // Searchable afterwards with `deliverd approvals list --ref …`.
    ref: env.GITHUB_RUN_ID
      ? ["github", repo, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT ?? "1", env.GITHUB_JOB].filter(Boolean).join(":").slice(0, 200)
      : undefined,
  };
}

/**
 * The project (flow) the approval joins, if any: the id as given, or the open
 * flow started with `flow-external-id`, started now when there is none. Found
 * before it is started, so every job of a release that names the same
 * reference lands in one project rather than one each.
 *
 * Two jobs starting at the same moment can each find nothing and each start
 * one. That is a second project with the same reference, not a lost approval,
 * and the next run finds the newer of the two.
 */
export async function resolveFlow(inputs, call) {
  if (inputs.flow) return inputs.flow;
  if (!inputs.flowExternalId) return undefined;
  const query = `?externalId=${encodeURIComponent(inputs.flowExternalId)}&status=open&limit=1`;
  const found = await call("GET", `/flows${query}`);
  const existing = found?.flows?.[0];
  if (existing) return existing.id;
  const started = await call("POST", "/flows", {
    title: inputs.flowTitle ?? inputs.flowExternalId,
    externalId: inputs.flowExternalId,
  });
  return started.id;
}

/** The body of POST /api/v1/approvals. */
export function requestBody(inputs, context, flowId) {
  const expiresAt = new Date(Date.now() + inputs.timeoutMinutes * 60_000).toISOString();
  return {
    title: inputs.title,
    description: inputs.why,
    approvers: inputs.approvers.length > 0 ? inputs.approvers : undefined,
    risk: inputs.risk,
    input: inputs.input,
    editableFields: inputs.editable.length > 0 ? inputs.editable : undefined,
    externalId: inputs.ref ?? context.ref,
    flowId,
    links: context.links.length > 0 ? context.links : undefined,
    factors: context.factors.length > 0 ? context.factors : undefined,
    metadata: context.metadata,
    // The request expires when the step stops waiting, so nobody approves a
    // deploy that is no longer going to happen.
    expiresAt,
  };
}

/**
 * The step's outputs, one `name=value` per line except where a value could
 * hold a newline: those use GitHub's heredoc form, with a delimiter the value
 * cannot contain, or a note with a newline in it would corrupt every output
 * after it.
 */
export function outputLines(approval, flowId) {
  const values = {
    status: approval.status,
    approved: String(approval.status === "approved"),
    "approval-id": approval.id,
    url: approval.url,
    "decided-by": approval.decidedBy ?? "",
    note: approval.note ?? "",
    // Only on an approval: never hand a later step values nobody agreed to.
    "approved-input":
      approval.status === "approved" && approval.approvedInput ? JSON.stringify(approval.approvedInput) : "",
    "flow-id": flowId ?? "",
  };
  const out = [];
  for (const [name, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value)) {
      let delimiter = "DELIVERD_EOF";
      while (value.includes(delimiter)) delimiter += "_";
      out.push(`${name}<<${delimiter}`, value, delimiter);
    } else {
      out.push(`${name}=${value}`);
    }
  }
  return out.join("\n") + "\n";
}

/** Markdown for the run's summary page. */
export function summary(approval) {
  const mark = approval.status === "approved" ? "✅" : "❌";
  const words = approval.status.replace("_", " ");
  let md = `### ${mark} ${approval.title} — ${words}\n\n`;
  if (approval.decidedBy) md += `Decided by **${approval.decidedBy}**${approval.decidedAt ? ` at ${approval.decidedAt}` : ""}.\n\n`;
  if (approval.note) md += `> ${approval.note.replace(/\n/g, "\n> ")}\n\n`;
  if (approval.status === "approved" && approval.approvedInput) {
    md += "Run with:\n\n```json\n" + JSON.stringify(approval.approvedInput, null, 2) + "\n```\n\n";
  }
  md += `[The request on Deliverd](${approval.url})\n`;
  return md;
}

export async function api(baseUrl, token, method, path, body, fetchImpl = fetch) {
  const response = await fetchImpl(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "deliverd-approve-action",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Deliverd answered ${response.status} with something that is not JSON: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    const message = json?.error?.message ?? `Request failed (${response.status})`;
    throw new Error(`Deliverd refused the request (${response.status}): ${message}`);
  }
  return json;
}

/**
 * Poll until the request settles or the deadline passes. Ten seconds apart:
 * a person reading a request and deciding takes minutes, so anything tighter
 * is load without an answer any sooner.
 *
 * A question from an approver is printed once as a warning and the wait goes
 * on: the request is waiting on whoever owns the workflow, and the run's log
 * is where they will look.
 */
export async function waitForDecision({ get, deadline, sleep, now = Date.now, log = console.log, warn }) {
  const seen = new Set();
  let approval = await get();
  while (!SETTLED.has(approval.status)) {
    for (const q of approval.questions ?? []) {
      if (!q.answer && !seen.has(q.id)) {
        seen.add(q.id);
        warn(
          `An approver asked: "${q.question}". Answer it on ${approval.url} or with: ` +
            `npx deliverd approvals answer ${approval.id} --question ${q.id} --answer "…"`
        );
      }
    }
    if (now() >= deadline) return { approval, timedOut: true };
    await sleep(POLL_SECONDS * 1000);
    approval = await get();
  }
  return { approval, timedOut: false };
}

/** GitHub's workflow commands, escaped as GitHub documents. */
function command(name, message) {
  const escaped = String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::${name}::${escaped}`);
}

export async function main(env = process.env) {
  const inputs = readInputs(env);
  const context = githubContext(env);
  const call = (method, path, body) => api(inputs.baseUrl, inputs.token, method, path, body);

  const flowId = await resolveFlow(inputs, call);
  if (flowId && inputs.flowExternalId) console.log(`In project (flow) ${flowId}`);
  let approval = await call("POST", "/approvals", requestBody(inputs, context, flowId));
  console.log(`Asked: ${approval.title}`);
  console.log(`Waiting for a decision on ${approval.url}`);
  // Visible on the run's page while the job waits, not only in the log.
  command("notice", `Waiting for approval: ${approval.url}`);

  // A cancelled run must not leave a request somebody can still approve.
  let settled = false;
  const withdraw = async (signal) => {
    if (!settled) {
      try {
        await call("POST", `/approvals/${encodeURIComponent(approval.id)}/cancel`, {});
        console.log("The run was cancelled, so the request was withdrawn.");
      } catch {
        // Best effort: the request still expires when the wait would have ended.
      }
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", () => void withdraw("SIGINT"));
  process.once("SIGTERM", () => void withdraw("SIGTERM"));

  const result = await waitForDecision({
    get: () => call("GET", `/approvals/${encodeURIComponent(approval.id)}`),
    deadline: Date.now() + inputs.timeoutMinutes * 60_000,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    warn: (message) => command("warning", message),
  });
  approval = result.approval;

  if (result.timedOut) {
    try {
      approval = await call("POST", `/approvals/${encodeURIComponent(approval.id)}/cancel`, {});
    } catch {
      // It may have been decided in the last moment; read what it is now.
      approval = await call("GET", `/approvals/${encodeURIComponent(approval.id)}`);
    }
  }
  settled = true;

  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, outputLines(approval, flowId));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(approval));

  if (approval.status === "approved") {
    console.log(`Approved${approval.decidedBy ? ` by ${approval.decidedBy}` : ""}.`);
    return 0;
  }
  const why = result.timedOut && approval.status === "cancelled"
    ? `Nobody decided within ${inputs.timeoutMinutes} minutes, so the request was withdrawn.`
    : `${approval.status.replace("_", " ")}${approval.decidedBy ? ` by ${approval.decidedBy}` : ""}${approval.note ? `: ${approval.note}` : "."}`;
  if (inputs.failOnReject) {
    command("error", `Not approved — ${why}`);
    return 1;
  }
  console.log(`Not approved — ${why}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      command("error", error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  );
}
