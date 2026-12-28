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
  const expected = env.ABK_PROXY_TOKEN;
  const supplied = bearer(request);
  return Boolean(expected && supplied && supplied === expected);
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
  const model = env.OPENROUTER_MODEL || "";
  const keyConfigured = Boolean(env.OPENROUTER_API_KEY);
  const freeOnly = String(env.OPENROUTER_FREE_TIER_ONLY || "").trim().toLowerCase() === "true";
  const modelAllowed = model.endsWith(":free");
  const eligible = keyConfigured && Boolean(model) && freeOnly && modelAllowed;
  const openrouter = {
    provider: "openrouter", model: model || null, configured: keyConfigured && Boolean(model),
    freeOnly, modelAllowed, eligible,
    reason: !keyConfigured ? "provider API key is not configured" : !model ? "provider model is not configured" : !freeOnly ? "free-tier-only confirmation is not enabled" : !modelAllowed ? "model must end with :free" : null,
  };
  return [gemini, groq, openrouter];
}

function assertFreeProvider(status) {
  if (!status.eligible) throw new Error(`${status.provider} blocked by free-only policy: ${status.reason}`);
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
  const attempts = [
    ["gemini", () => {
      assertFreeProvider(statusByName.gemini);
      return callGemini(body, env);
    }],
    ["groq", () => {
      assertFreeProvider(statusByName.groq);
      return callOpenAiCompatible("Groq", "https://api.groq.com/openai/v1/chat/completions", env.GROQ_API_KEY, env.GROQ_MODEL, body);
    }],
    ["openrouter", () => {
      assertFreeProvider(statusByName.openrouter);
      return callOpenAiCompatible("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", env.OPENROUTER_API_KEY, env.OPENROUTER_MODEL, body, { "http-referer": "https://airoom.app", "x-title": "AI ROOM" });
    }],
  ];

  const failures = [];
  for (const [provider, run] of attempts) {
    try {
      const result = await run();
      return json({
        ...result,
        ai_room: {
          provider,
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
      message: "All configured free providers failed",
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

    if (request.method === "GET" && url.pathname === "/v1/providers/status") {
      if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
      const providers = providerStatuses(env);
      return json({ billing_policy: "free-only", free_policy_enforced: true, policy_version: 2, any_provider_eligible: providers.some(provider => provider.eligible), providers });
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      if (!isAuthorized(request, env)) return json({ error: { message: "Unauthorized" } }, 401);
      return json({
        object: "list",
        data: [{ id: "abk-auto", object: "model", owned_by: "ai-room" }],
      });
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      return handleChat(request, env);
    }

    return json({ error: { message: "Not found" } }, 404);
  },
};
