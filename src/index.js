/**
 * AI ROOM Cloud Gateway
 * Cloudflare Worker — free-tier provider failover only.
 *
 * Required secrets:
 *   ABK_PROXY_TOKEN
 *   GEMINI_API_KEY
 *   GROQ_API_KEY
 *   OPENROUTER_API_KEY
 *
 * Required non-secret vars:
 *   GEMINI_MODEL
 *   GROQ_MODEL
 *   OPENROUTER_MODEL  (must end with :free)
 */

const FREE_OPENROUTER_MODELS = [
  { id: "nvidia/nemotron-3.5-super-vl:free", name: "Nemotron 3.5 Super VL", purpose: "vision_documents_research", input: ["text", "image", "video"] },
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "Nemotron 3 Ultra", purpose: "reasoning_planning", input: ["text"] },
  { id: "z-ai/glm-5.3:free", name: "GLM 5.3", purpose: "coding_reasoning", input: ["text"] },
  { id: "recursive/flint-v1.1:free", name: "Flint 1.1", purpose: "coding_agents", input: ["text"] },
  { id: "google/gemma-4-26b-a4b-it:free", name: "Gemma 4 26B A4B", purpose: "multilingual_vision", input: ["text", "image", "video"] },
];

const FREE_OPENROUTER_MODEL_IDS = new Set(FREE_OPENROUTER_MODELS.map(model => model.id));

function selectFreeModel(requestedModel, messages) {
  if (requestedModel && FREE_OPENROUTER_MODEL_IDS.has(requestedModel)) return requestedModel;
  const prompt = (messages || []).map(message => String(message.content || "")).join("\\n").toLowerCase();
  if (/flint|coding agent|برمج|كود|مستودع|github/.test(prompt)) return "recursive/flint-v1.1:free";
  if (/صورة|صور|مستند|ملف pdf|فيديو|image|document|video/.test(prompt)) return "nvidia/nemotron-3.5-super-vl:free";
  if (/حلل بعمق|استدلال|خطة|معمار|reason|plan|architect/.test(prompt)) return "z-ai/glm-5.3:free";
  return "nvidia/nemotron-3.5-super-vl:free";
}

const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "content-type": "application/json; charset=utf-8",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, ...extra },
  });
}

function bearer(request) {
  const value = request.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

function isAuthorized(request, env) {
  const expected = String(env.ABK_PROXY_TOKEN || "").trim();
  const supplied = bearer(request);
  return Boolean(expected && supplied && supplied === expected);
}

function authorizationFailure() {
  return json({
    error: {
      code: "GATEWAY_TOKEN_MISMATCH",
      stage: "authentication",
      message: "رفض الخادم السحابي المصادقة: رمز الربط المحفوظ في التطبيق لا يطابق رمز ABK_PROXY_TOKEN في بيئة الخادم. لم يتم إرسال طلب إلى أي مزود ذكاء اصطناعي.",
      retryable: false,
      action: "sync_gateway_token",
    },
    ai_room: { gateway_reached: true, authenticated: false, provider_called: false },
  }, 401);
}

function connectionStatus(request, env) {
  if (!isAuthorized(request, env)) return authorizationFailure();
  const providers = providerStatuses(env);
  return json({
    status: "authenticated",
    gateway_reached: true,
    authenticated: true,
    provider_called: false,
    billing_policy: "free-only",
    free_policy_enforced: true,
    policy_version: 2,
    any_provider_eligible: providers.some(provider => provider.eligible),
    providers: providers.map(({ provider, model, configured, freeOnly, modelAllowed, eligible, reason }) => ({
      provider, model, configured, freeOnly, modelAllowed, eligible, reason,
    })),
  });
}

function freeProviderStatus(provider, model, apiKey, allowlistRaw, freeOnlyFlag) {
  const allowlist = String(allowlistRaw || "").split(",").map(value => value.trim()).filter(Boolean);
  const keyConfigured = Boolean(apiKey);
  const modelConfigured = Boolean(model);
  const freeOnly = String(freeOnlyFlag || "").trim().toLowerCase() === "true";
  const modelAllowed = modelConfigured && allowlist.includes(model);
  const eligible = keyConfigured && modelConfigured && freeOnly && modelAllowed;
  let reason = null;
  if (!keyConfigured) reason = "provider API key is not configured";
  else if (!modelConfigured) reason = "provider model is not configured";
  else if (!freeOnly) reason = "free-tier-only confirmation is not enabled";
  else if (!modelAllowed) reason = "model is not present in the explicit free-model allowlist";
  return { provider, model: model || null, configured: keyConfigured && modelConfigured, freeOnly, modelAllowed, eligible, reason };
}

function providerStatuses(env) {
  const gemini = freeProviderStatus("gemini", env.GEMINI_MODEL, env.GEMINI_API_KEY, env.GEMINI_FREE_MODEL_ALLOWLIST, env.GEMINI_FREE_TIER_ONLY);
  const groq = freeProviderStatus("groq", env.GROQ_MODEL, env.GROQ_API_KEY, env.GROQ_FREE_MODEL_ALLOWLIST, env.GROQ_FREE_TIER_ONLY);
  // Chat routing selects only from this fixed catalog; legacy OPENROUTER_MODEL must not block auto mode.
  const model = "abk-auto";
  const keyConfigured = Boolean(env.OPENROUTER_API_KEY);
  const modelAllowed = true;
  const freeOnly = true;
  const eligible = keyConfigured;
  const openrouter = {
    provider: "openrouter", model, configured: keyConfigured,
    freeOnly, modelAllowed, eligible,
    reason: !keyConfigured ? "provider API key is not configured" : null,
  };
  return [gemini, groq, openrouter];
}

function assertFreeProvider(status) {
  if (!status.eligible) throw new Error(`${status.provider} blocked by free-only policy: ${status.reason}`);
}

const WORKSPACE_REPOSITORIES = new Set([
  "waelbarakat1234567890-code/ABK",
  "waelbarakat1234567890-code/My-Experiments",
]);

function isAllowedWorkspacePath(repo, path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.split("/").some(part => part === ".." || part === ".")) return false;
  if (repo === "waelbarakat1234567890-code/ABK") {
    return (path.startsWith("app/src/main/java/com/example/data/") && path.endsWith(".kt"))
      || (path.startsWith("app/src/main/java/com/example/models/") && path.endsWith(".kt"))
      || (path.startsWith("app/src/main/java/com/example/platform/") && path.endsWith(".kt"))
      || path === "app/src/main/java/com/example/ui/AiRoomViewModel.kt"
      || (path.startsWith("app/src/test/java/com/example/") && path.endsWith(".kt"))
      ;
  }
  if (repo === "waelbarakat1234567890-code/My-Experiments") {
    return ["src/index.js", "README.md", "wrangler.toml"].includes(path);
  }
  return false;
}

function encodeRepoPath(path) {
  return path.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

async function githubApi(env, path, method = "GET", body = undefined) {
  if (!env.GITHUB_TOKEN) throw new Error("GitHub workspace integration is not configured");
  const response = await fetch("https://api.github.com" + path, {
    method,
    headers: {
      authorization: "Bearer " + env.GITHUB_TOKEN,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data.message === "string" ? data.message.slice(0, 240) : "GitHub API request failed";
    throw new Error("GitHub API " + response.status + ": " + message);
  }
  return data;
}

function decodeGitHubText(content) {
  const binary = atob(String(content || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function hasSecretMaterial(value) {
  return /(gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{24,})/.test(value);
}


async function handleWorkspaceTree(request, env) {
  if (!isAuthorized(request, env)) return authorizationFailure();
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") || "";
  if (!WORKSPACE_REPOSITORIES.has(repo) || (url.searchParams.get("ref") || "main") !== "main") {
    return json({ error: { message: "Repository or ref is outside the workspace allowlist" } }, 403);
  }
  const branchRef = await githubApi(env, "/repos/" + repo + "/git/ref/heads/main");
  const commit = await githubApi(env, "/repos/" + repo + "/git/commits/" + branchRef.object.sha);
  const tree = await githubApi(env, "/repos/" + repo + "/git/trees/" + commit.tree.sha + "?recursive=1");
  if (tree.truncated) return json({ error: { message: "Repository tree was truncated; use narrower directory inspection" } }, 413);
  const files = (tree.tree || [])
    .filter(item => item.type === "blob" && isAllowedWorkspacePath(repo, item.path))
    .map(item => ({ path: item.path, blob_sha: item.sha, size: item.size || 0 }));
  return json({ repo, ref: "main", base_sha: branchRef.object.sha, files });
}

async function handleWorkspaceFile(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") || "";
  const path = url.searchParams.get("path") || "";
  const ref = url.searchParams.get("ref") || "main";
  if (!WORKSPACE_REPOSITORIES.has(repo) || !isAllowedWorkspacePath(repo, path) || ref !== "main") {
    return json({ error: { message: "Repository, path, or ref is outside the workspace allowlist" } }, 403);
  }
  const file = await githubApi(env, "/repos/" + repo + "/contents/" + encodeRepoPath(path) + "?ref=main");
  if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
    return json({ error: { message: "Requested workspace item is not a supported text file" } }, 415);
  }
  const currentRef = await githubApi(env, "/repos/" + repo + "/git/ref/heads/main");
  return json({ repo, path, ref, base_sha: currentRef.object.sha, blob_sha: file.sha, size: file.size, content: decodeGitHubText(file.content) });
}

async function handleWorkspacePatch(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ error: { message: "Invalid JSON body" } }, 400); }
  const repo = String(body.repo || "");
  const baseBranch = String(body.base_branch || "main");
  const baseSha = String(body.base_sha || "");
  const requestId = String(body.request_id || "").toLowerCase();
  const taskId = String(body.task_id || "").slice(0, 80);
  const title = String(body.title || "AI ROOM workspace change").trim().slice(0, 100);
  const summary = String(body.summary || "").trim().slice(0, 2000);
  const approvedPaths = Array.isArray(body.approved_paths) ? body.approved_paths : [];
  const operations = Array.isArray(body.operations) ? body.operations : [];
  if (!WORKSPACE_REPOSITORIES.has(repo) || baseBranch !== "main") return json({ error: { message: "Repository or base branch is not allowed" } }, 403);
  if (!/^[0-9a-f]{40}$/i.test(baseSha) || !/^[0-9a-f-]{16,64}$/i.test(requestId) || !taskId || !title || !summary) {
    return json({ error: { message: "Missing or invalid request metadata" } }, 400);
  }
  if (operations.length < 1 || operations.length > 10) return json({ error: { message: "A patch must contain between 1 and 10 file operations" } }, 400);
  const seenPaths = new Set();
  const currentRef = await githubApi(env, "/repos/" + repo + "/git/ref/heads/main");
  if (currentRef.object.sha !== baseSha) return json({ error: { message: "Base branch changed; refresh files and prepare the patch again", current_base_sha: currentRef.object.sha } }, 409);
  const baseCommit = await githubApi(env, "/repos/" + repo + "/git/commits/" + baseSha);
  const treeEntries = [];
  let totalBytes = 0;
  for (const operation of operations) {
    const path = String(operation.path || "");
    const oldText = typeof operation.old_text === "string" ? operation.old_text : "";
    const newText = typeof operation.new_text === "string" ? operation.new_text : "";
    const expectedBlobSha = String(operation.expected_blob_sha || "");
    if (!isAllowedWorkspacePath(repo, path) || !approvedPaths.includes(path) || seenPaths.has(path)) {
      return json({ error: { message: "Path is not approved or allowed: " + path.slice(0, 120) } }, 403);
    }
    if (!oldText || !/^[0-9a-f]{40}$/i.test(expectedBlobSha)) return json({ error: { message: "Invalid exact-replacement operation for " + path } }, 400);
    if (hasSecretMaterial(oldText) || hasSecretMaterial(newText)) return json({ error: { message: "Patch rejected because it appears to contain credential material" } }, 400);
    seenPaths.add(path);
    const file = await githubApi(env, "/repos/" + repo + "/contents/" + encodeRepoPath(path) + "?ref=main");
    if (file.type !== "file" || file.encoding !== "base64" || file.sha !== expectedBlobSha) {
      return json({ error: { message: "File changed or is not a supported text file: " + path } }, 409);
    }
    const original = decodeGitHubText(file.content);
    const first = original.indexOf(oldText);
    if (first < 0 || original.indexOf(oldText, first + oldText.length) >= 0) {
      return json({ error: { message: "Exact source snippet must occur exactly once: " + path } }, 409);
    }
    const updated = original.slice(0, first) + newText + original.slice(first + oldText.length);
    totalBytes += new TextEncoder().encode(updated).length;
    if (totalBytes > 350000) return json({ error: { message: "Patch exceeds the 350 KB total text limit" } }, 413);
    const blob = await githubApi(env, "/repos/" + repo + "/git/blobs", "POST", { content: updated, encoding: "utf-8" });
    treeEntries.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const tree = await githubApi(env, "/repos/" + repo + "/git/trees", "POST", { base_tree: baseCommit.tree.sha, tree: treeEntries });
  const planId = String(body.plan_id || "unspecified").slice(0, 80);
  const commitMessage = ("AI ROOM: " + title + "\n\nTask: " + taskId + "\nPlan: " + planId + "\n\n" + summary).slice(0, 5000);
  const commit = await githubApi(env, "/repos/" + repo + "/git/commits", "POST", {
    message: commitMessage,
    tree: tree.sha,
    parents: [baseSha],
  });
  const branchName = "ai-room/" + requestId.slice(0, 32);
  const branchRefPath = "/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(branchName);
  let branchExists = false;
  try {
    await githubApi(env, branchRefPath);
    branchExists = true;
  } catch (error) {
    if (!String(error?.message || error).includes("GitHub API 404")) throw error;
  }
  const owner = repo.split("/")[0];
  const existingPulls = await githubApi(
    env,
    "/repos/" + repo + "/pulls?state=all&head=" + encodeURIComponent(owner + ":" + branchName) + "&base=" + baseBranch + "&per_page=20"
  );
  const existingPull = Array.isArray(existingPulls) ? existingPulls[0] : null;
  if (existingPull && (existingPull.merged || existingPull.state === "closed")) {
    return json({ error: { message: "The review request for this task was already closed or merged; create a new owner-approved task for further changes." } }, 409);
  }
  const changedPaths = Array.from(seenPaths);
  const pullBody = [
    "## AI ROOM change",
    "",
    summary,
    "",
    "- Task: " + taskId,
    "- Plan: " + planId,
    "- Base: " + baseSha,
    "- Changed files:",
    ...changedPaths.map(path => "- " + path),
    "",
    "This change is submitted as a reviewable pull request. It is not merged automatically.",
  ].join("\n");
  if (branchExists) {
    await githubApi(env, "/repos/" + repo + "/git/refs/heads/" + encodeURIComponent(branchName), "PATCH", { sha: commit.sha, force: true });
  } else {
    await githubApi(env, "/repos/" + repo + "/git/refs", "POST", { ref: "refs/heads/" + branchName, sha: commit.sha });
  }
  const pull = existingPull
    ? await githubApi(env, "/repos/" + repo + "/pulls/" + existingPull.number, "PATCH", { title, body: pullBody })
    : await githubApi(env, "/repos/" + repo + "/pulls", "POST", { title, head: branchName, base: baseBranch, body: pullBody });
  return json({ success: true, repo, branch: branchName, commit_sha: commit.sha, pull_request: { number: pull.number, url: pull.html_url, state: pull.state }, changed_files: changedPaths, execution_state: "proposed_for_review" }, existingPull ? 200 : 201);
}

async function handleWorkspaceWorkflowDispatch(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const body = await request.json();
  const repo = String(body.repository || "");
  const workflow = String(body.workflow_id || "");
  const ref = String(body.ref || "");
  const taskId = String(body.task_id || "");
  const planId = String(body.plan_id || "");
  const publishRelease = body.publish_release === true;
  if (repo !== "waelbarakat1234567890-code/ABK" || workflow !== "build-abk-apk.yml" || ref !== "main" ||
      body.owner_approved !== true || !taskId || !planId) {
    return json({ error: { message: "Only an owner-approved ABK build workflow on main is permitted" } }, 403);
  }
  const workflowPath = "/repos/" + repo + "/actions/workflows/" + workflow;
  const runTitle = "AI ROOM task " + taskId.slice(0, 120) + " | release=" + String(publishRelease);
  const before = await githubApi(env, workflowPath + "/runs?branch=main&event=workflow_dispatch&per_page=100");
  const existingRun = (before.workflow_runs || []).find(item => item.display_title === runTitle);
  if (existingRun) {
    return json({
      success: true,
      run_id: Number(existingRun.id),
      run_number: existingRun.run_number,
      status: existingRun.status,
      url: existingRun.html_url,
      requested_at: existingRun.created_at,
      publish_release: publishRelease,
      task_id: taskId,
      plan_id: planId,
      reused: true,
    }, 202);
  }
  const beforeId = Math.max(0, ...(before.workflow_runs || []).map(item => Number(item.id) || 0));
  const requestedAt = new Date().toISOString();
  await githubApi(env, workflowPath + "/dispatches", "POST", {
    ref: "main",
    inputs: {
      publish_release: publishRelease ? "true" : "false",
      task_id: taskId.slice(0, 120),
      plan_id: planId.slice(0, 120),
    },
  });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1250));
    const latest = await githubApi(env, workflowPath + "/runs?branch=main&event=workflow_dispatch&per_page=100");
    const run = (latest.workflow_runs || [])
      .filter(item => Number(item.id) > beforeId && item.display_title === runTitle)
      .sort((a, b) => Number(b.id) - Number(a.id))[0];
    if (run) {
      return json({
        success: true,
        run_id: Number(run.id),
        run_number: run.run_number,
        status: run.status,
        url: run.html_url,
        requested_at: requestedAt,
        publish_release: publishRelease,
        task_id: taskId,
        plan_id: planId,
        reused: false,
      }, 202);
    }
  }
  return json({
    success: true,
    run_id: null,
    requested_at: requestedAt,
    publish_release: publishRelease,
    task_id: taskId,
    plan_id: planId,
    message: "Workflow dispatch accepted; run ID is not visible yet.",
  }, 202);
}

async function handleWorkspaceWorkflowRun(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") || "";
  const runId = Number(url.searchParams.get("run_id"));
  if (repo !== "waelbarakat1234567890-code/ABK" || !Number.isInteger(runId) || runId < 1) {
    return json({ error: { message: "Invalid ABK workflow run reference" } }, 400);
  }
  const [run, jobs, artifacts] = await Promise.all([
    githubApi(env, "/repos/" + repo + "/actions/runs/" + runId),
    githubApi(env, "/repos/" + repo + "/actions/runs/" + runId + "/jobs?per_page=50"),
    githubApi(env, "/repos/" + repo + "/actions/runs/" + runId + "/artifacts?per_page=100"),
  ]);
  if (run.path !== ".github/workflows/build-abk-apk.yml" || run.event !== "workflow_dispatch" || run.head_branch !== "main") {
    return json({ error: { message: "Only the allowlisted ABK build workflow run can be inspected." } }, 403);
  }
  const commitStatus = run.head_sha
    ? await githubApi(env, "/repos/" + repo + "/commits/" + run.head_sha + "/status")
    : { statuses: [] };
  const verification = (commitStatus.statuses || []).find(item => item.context === "abk/release-verification") || null;
  const buildJob = (jobs.jobs || []).find(item => item.name === "build") || (jobs.jobs || [])[0] || null;
  return json({
    id: run.id,
    run_number: run.run_number,
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    created_at: run.created_at,
    head_sha: run.head_sha,
    verification: verification ? { state: verification.state, description: verification.description, target_url: verification.target_url } : null,
    job: buildJob ? {
      name: buildJob.name,
      status: buildJob.status,
      conclusion: buildJob.conclusion,
      outputs: buildJob.outputs || {},
      steps: (buildJob.steps || []).map(step => ({ name: step.name, status: step.status, conclusion: step.conclusion })),
    } : null,
    artifacts: (artifacts.artifacts || []).map(item => ({ name: item.name, expired: item.expired, size_in_bytes: item.size_in_bytes })),
  });
}

async function handleWorkspaceWorkflowRuns(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") || "";
  const since = url.searchParams.get("since") || "";
  if (repo !== "waelbarakat1234567890-code/ABK" || !Number.isFinite(Date.parse(since))) {
    return json({ error: { message: "Invalid workflow search reference" } }, 400);
  }
  const result = await githubApi(env, "/repos/" + repo + "/actions/workflows/build-abk-apk.yml/runs?branch=main&event=workflow_dispatch&per_page=20");
  const runs = (result.workflow_runs || [])
    .filter(item => Date.parse(item.created_at || "") >= Date.parse(since) - 5000)
    .map(item => ({ id: item.id, run_number: item.run_number, status: item.status, conclusion: item.conclusion, url: item.html_url, created_at: item.created_at }));
  return json({ runs });
}

async function handleWorkspacePullRequestStatus(request, env) {
  if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
  if (!env.GITHUB_TOKEN) return json({ error: { message: "GitHub workspace integration is not configured" } }, 503);
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") || "";
  const number = Number(url.searchParams.get("number"));
  if (!WORKSPACE_REPOSITORIES.has(repo) || !Number.isInteger(number) || number < 1) {
    return json({ error: { message: "Invalid repository or pull request number" } }, 400);
  }
  const pull = await githubApi(env, "/repos/" + repo + "/pulls/" + number);
  const headSha = pull.head && pull.head.sha;
  let checks = { check_runs: [] };
  let status = { state: "pending", statuses: [] };
  let files = [];
  if (headSha) {
    const results = await Promise.all([
      githubApi(env, "/repos/" + repo + "/commits/" + headSha + "/check-runs?per_page=100"),
      githubApi(env, "/repos/" + repo + "/commits/" + headSha + "/status"),
      githubApi(env, "/repos/" + repo + "/pulls/" + number + "/files?per_page=20"),
    ]);
    checks = results[0];
    status = results[1];
    files = results[2];
  }
  const checkRuns = checks.check_runs || [];
  const statusContexts = status.statuses || [];
  const checksComplete = checkRuns.length > 0 && checkRuns.every(item =>
    item.status === "completed" && item.conclusion === "success"
  );
  const statusContextsPass = statusContexts.every(item => item.state === "success");
  const allChecksPassed = checksComplete && statusContextsPass;
  return json({
    repo,
    number,
    url: pull.html_url,
    state: pull.state,
    merged: Boolean(pull.merged),
    head_sha: headSha || null,
    base_sha: pull.base && pull.base.sha || null,
    all_checks_passed: allChecksPassed,
    checks: checkRuns.map(item => ({ name: item.name, status: item.status, conclusion: item.conclusion, html_url: item.html_url })),
    combined_status: status.state || "pending",
    statuses: statusContexts.map(item => ({ context: item.context, state: item.state, description: item.description, target_url: item.target_url })),
    changed_files: (files || []).slice(0, 20).map(item => ({
      filename: item.filename,
      status: item.status,
      additions: item.additions,
      deletions: item.deletions,
      patch: String(item.patch || "").slice(0, 8000),
    })),
  });
}

function errorMessage(data, fallback) {
  return data?.error?.message || data?.message || fallback;
}

function openAiPayload(body, model) {
  return {
    ...body,
    model,
    stream: false,
  };
}

function toGeminiContents(messages) {
  const contents = [];
  let systemText = [];

  for (const message of messages || []) {
    const role = String(message.role || "user");
    const text = typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map(part => part?.text || "").join("\n")
        : "";

    if (role === "system" || role === "developer") {
      systemText.push(text);
      continue;
    }

    if (!text.trim()) continue;
    const geminiRole = role === "assistant" ? "model" : "user";
    const previous = contents[contents.length - 1];
    if (previous && previous.role === geminiRole) {
      previous.parts.push({ text });
    } else {
      contents.push({ role: geminiRole, parts: [{ text }] });
    }
  }

  return {
    contents,
    systemInstruction: systemText.length
      ? { parts: [{ text: systemText.join("\n\n") }] }
      : undefined,
  };
}

async function callGemini(body, env) {
  if (!env.GEMINI_API_KEY || !env.GEMINI_MODEL) {
    throw new Error("Gemini is not configured");
  }

  const converted = toGeminiContents(body.messages);
  const generationConfig = {};
  if (body.temperature !== undefined) generationConfig.temperature = body.temperature;
  if (body.max_tokens !== undefined) generationConfig.maxOutputTokens = body.max_tokens;
  if (body.top_p !== undefined) generationConfig.topP = body.top_p;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...converted,
        generationConfig,
      }),
    },
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Gemini HTTP ${response.status}: ${errorMessage(data, "request failed")}`);
  }

  const text = (data.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "")
    .join("");
  if (!text) throw new Error("Gemini returned an empty response");

  return {
    id: data.responseId || `gemini-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: env.GEMINI_MODEL,
    choices: [{
      index: 0,
      message: { role: "assistant", content: text },
      finish_reason: data.candidates?.[0]?.finishReason || "stop",
    }],
    usage: data.usageMetadata ? {
      prompt_tokens: data.usageMetadata.promptTokenCount || 0,
      completion_tokens: data.usageMetadata.candidatesTokenCount || 0,
      total_tokens: data.usageMetadata.totalTokenCount || 0,
    } : undefined,
    provider: "gemini",
  };
}

async function callOpenAiCompatible(provider, endpoint, apiKey, model, body, extraHeaders = {}) {
  if (!apiKey || !model) throw new Error(`${provider} is not configured`);

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(openAiPayload(body, model)),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${provider} HTTP ${response.status}: ${errorMessage(data, "request failed")}`);
  }
  if (!data.choices?.length) throw new Error(`${provider} returned no choices`);
  return { ...data, provider };
}

async function handleChat(request, env) {
  if (!isAuthorized(request, env)) {
    return json({ error: { message: "Unauthorized" } }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: { message: "Invalid JSON body" } }, 400);
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return json({ error: { message: "messages must be a non-empty array" } }, 400);
  }
  if (body.stream === true) {
    return json({ error: { message: "Streaming is not enabled on this gateway yet" } }, 400);
  }
  if (body.tools?.length) {
    return json({ error: { message: "Tool calling is not enabled in this gateway version" } }, 400);
  }

  // Fail closed: a provider is called only when its model is explicitly allowlisted as free.
  const statuses = providerStatuses(env);
  const statusByName = Object.fromEntries(statuses.map(item => [item.provider, item]));
  const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
  if (requestedModel && requestedModel !== "abk-auto" && !FREE_OPENROUTER_MODEL_IDS.has(requestedModel)) {
    return json({ error: { message: "Requested model is not in the free-only model catalog; paid models are blocked." } }, 400);
  }
  const selectedModel = selectFreeModel(requestedModel, body.messages);
  const openRouterKeyReady = Boolean(env.OPENROUTER_API_KEY);
  const attempts = [
    ...FREE_OPENROUTER_MODELS
      .filter(model => model.id === selectedModel)
      .map(model => ["openrouter", () => {
        if (!openRouterKeyReady) throw new Error("OpenRouter API key is not configured");
        const requestBody = {
          ...body,
          provider: { allow_fallbacks: false },
        };
        return callOpenAiCompatible(
          "OpenRouter", "https://openrouter.ai/api/v1/chat/completions",
          env.OPENROUTER_API_KEY, model.id, requestBody,
          { "http-referer": "https://airoom.app", "x-title": "AI ROOM" },
        );
      }]),
  ];

  const failures = [];
  for (const [provider, run] of attempts) {
    try {
      const result = await run();
      return json({
        ...result,
        ai_room: {
          provider,
          selected_model: selectedModel,
          response_model: result.model || selectedModel,
          fallback_used: failures.length > 0,
          failed_providers: failures,
          billing_policy: "free-only",
          free_policy_enforced: true,
          policy_version: 2,
        },
      });
    } catch (error) {
      failures.push({ provider, reason: String(error?.message || error).slice(0, 300) });
    }
  }

  return json({
    error: {
      message: "The selected free OpenRouter model failed or is unavailable. No paid model fallback was attempted.",
      providers: failures,
    },
    ai_room: { billing_policy: "free-only", free_policy_enforced: true, policy_version: 2 },
  }, 503);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ status: "ok", service: "AI ROOM Cloud Gateway", billing_policy: "free-only" });
    }


    if (request.method === "GET" && url.pathname === "/v1/github/tree") {
      try { return await handleWorkspaceTree(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "GET" && url.pathname === "/v1/github/file") {
      try { return await handleWorkspaceFile(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "POST" && url.pathname === "/v1/github/patch") {
      try { return await handleWorkspacePatch(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "POST" && url.pathname === "/v1/github/workflow/dispatch") {
      try { return await handleWorkspaceWorkflowDispatch(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "GET" && url.pathname === "/v1/github/workflow-run") {
      try { return await handleWorkspaceWorkflowRun(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "GET" && url.pathname === "/v1/github/workflow-runs") {
      try { return await handleWorkspaceWorkflowRuns(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }
    if (request.method === "GET" && url.pathname === "/v1/github/pull-request") {
      try { return await handleWorkspacePullRequestStatus(request, env); }
      catch (error) { return json({ error: { message: String(error?.message || error).slice(0, 400) } }, 502); }
    }

    if (request.method === "GET" && url.pathname === "/v1/connection/status") {
      return connectionStatus(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/providers/status") {
      if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
      const providers = providerStatuses(env);
      return json({ billing_policy: "free-only", free_policy_enforced: true, policy_version: 2, any_provider_eligible: providers.some(provider => provider.eligible), providers });
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
      return json({
        object: "list",
        data: [
          { id: "abk-auto", object: "model", owned_by: "ai-room", free: true },
          ...FREE_OPENROUTER_MODELS.map(model => ({
            id: model.id, object: "model", owned_by: "openrouter",
            name: model.name, purpose: model.purpose, input: model.input,
            free: true, pricing: { prompt: "0", completion: "0" },
          })),
        ],
      });
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      return handleChat(request, env);
    }

    return json({ error: { message: "Not found" } }, 404);
  },
};
