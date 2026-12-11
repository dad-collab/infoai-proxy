// InfoAI proxy — a tiny serverless function that holds the owner's API key
// on the server, so the key never appears in the public website code.
//
// The InfoAI web app (https://dad-collab.github.io/my-chatbot/) sends chat
// requests here. This function adds the secret key from the GEMINI_API_KEY
// environment variable and forwards the request, streaming the reply back.
//
// Deploy: put this file at api/chat.js in a Vercel project and set the
// GEMINI_API_KEY environment variable in the project settings. Never put
// the key in this file or in any repo.

export const config = { runtime: "edge" };

const ALLOWED_ORIGIN = "https://dad-collab.github.io";
const UPSTREAM_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

// Only the four InfoLex 3 tier models may be used through this proxy.
const ALLOWED_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-4-hydrogen"
]);

// How deeply each tier model thinks before answering. The model default
// is medium thinking, which makes even simple replies take many seconds;
// lower tiers answer fast, higher tiers think harder on tough questions.
const REASONING_EFFORT = {
  "gemini-3.5-flash-lite": "minimal",
  "gemini-3.6-flash": "low",
  "gemini-3.8-flash": "medium",
  "gemini-4-hydrogen": "high"
};

const MAX_BODY_BYTES = 3500000;
const MAX_OUTPUT_TOKENS = 8192;

// Best-effort per-IP rate limit. Serverless instances do not share memory,
// so this slows down abuse rather than stopping it completely.
const RATE_LIMIT = 20; // requests per minute per IP
const rateBuckets = new Map();

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin"
  };
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

// Some providers reject histories that end with an assistant turn (the
// web app includes its empty reply placeholder) or that do not alternate
// between user and assistant. Clean the history up before forwarding.
// A turn has usable content when it is a non-empty string, or an array of
// parts (text and/or an attached photo) with at least one real part.
function hasContent(m) {
  if (!m) return false;
  if (typeof m.content === "string") return m.content.trim() !== "";
  if (Array.isArray(m.content)) {
    return m.content.some(
      (part) =>
        part &&
        ((part.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim() !== "") ||
          (part.type === "image_url" &&
            part.image_url &&
            typeof part.image_url.url === "string" &&
            part.image_url.url.indexOf("data:image/") === 0))
    );
  }
  return false;
}

function sanitizeMessages(messages) {
  const system = messages.filter((m) => m && m.role === "system");
  const turns = messages.filter(
    (m) => m && (m.role === "user" || m.role === "assistant") && hasContent(m)
  );
  // Drop leading and trailing assistant turns.
  while (turns.length && turns[0].role === "assistant") turns.shift();
  while (turns.length && turns[turns.length - 1].role === "assistant") {
    turns.pop();
  }
  // Merge consecutive turns with the same role so turns alternate.
  const merged = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.role === turn.role &&
      typeof last.content === "string" &&
      typeof turn.content === "string"
    ) {
      last.content += "\n\n" + turn.content;
    } else {
      merged.push({ role: turn.role, content: turn.content });
    }
  }
  return system.concat(merged);
}

function rateLimited(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || [];
  const fresh = bucket.filter((t) => now - t < 60000);
  if (fresh.length >= RATE_LIMIT) {
    rateBuckets.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  rateBuckets.set(ip, fresh);
  return false;
}

export default async function handler(req) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  // Health check: the web app pings this to show its backend status.
  if (req.method === "GET") {
    return jsonResponse({ ok: true }, 200);
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  // Only the InfoAI website may spend the owner's quota from a browser.
  if (req.headers.get("origin") !== ALLOWED_ORIGIN) {
    return jsonResponse({ error: "Forbidden." }, 403);
  }

  const ip = (req.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0]
    .trim();
  if (rateLimited(ip)) {
    return jsonResponse(
      { error: "Too many requests. Try again in a moment." },
      429
    );
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("GEMINI_API_KEY environment variable is not set.");
    return jsonResponse({ error: "Service is not configured yet." }, 500);
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) {
    return jsonResponse({ error: "Message is too long." }, 413);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ error: "Bad request." }, 400);
  }

  if (!ALLOWED_MODELS.has(body.model)) {
    return jsonResponse({ error: "Model not allowed." }, 400);
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonResponse({ error: "Bad request." }, 400);
  }

  const messages = sanitizeMessages(body.messages);
  if (!messages.some((m) => m.role === "user")) {
    return jsonResponse({ error: "Bad request." }, 400);
  }

  const payload = {
    model: body.model,
    messages,
    stream: true,
    reasoning_effort: REASONING_EFFORT[body.model] || "low",
    max_tokens: Math.min(
      typeof body.max_tokens === "number" ? body.max_tokens : MAX_OUTPUT_TOKENS,
      MAX_OUTPUT_TOKENS
    )
  };

  const callUpstream = (body) =>
    fetch(UPSTREAM_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey
      },
      body: JSON.stringify(body)
    });

  let upstream;
  try {
    upstream = await callUpstream(payload);

    // The free tier allows only a few requests per minute, so a quick
    // burst can earn a brief 429 even when the day's quota is fine.
    // Wait a moment and retry once before giving up, so the visitor
    // almost never sees the slow fallback wait.
    if (upstream.status === 429 || upstream.status >= 500) {
      await upstream.text().catch(() => "");
      await new Promise((resolve) => setTimeout(resolve, 1200));
      upstream = await callUpstream(payload);
    }

    // Free quotas are per model: if this model is still limited, the
    // lightest tier model usually still has room. Answer with it rather
    // than failing.
    if (upstream.status === 429 && payload.model !== "gemini-3.5-flash-lite") {
      await upstream.text().catch(() => "");
      upstream = await callUpstream({
        ...payload,
        model: "gemini-3.5-flash-lite",
        reasoning_effort: REASONING_EFFORT["gemini-3.5-flash-lite"]
      });
    }
  } catch {
    return jsonResponse(
      { error: "Service unavailable. Try again in a moment." },
      502
    );
  }

  if (!upstream.ok) {
    // Log the upstream error (status and message only, never the key or
    // the user's messages) so failures can be diagnosed in Vercel Logs.
    const detail = await upstream.text();
    console.error(
      "Upstream error " + upstream.status + ": " + detail.slice(0, 500)
    );
    return new Response(detail, {
      status: upstream.status,
      headers: {
        ...corsHeaders(),
        "Content-Type":
          upstream.headers.get("content-type") || "application/json",
        "Cache-Control": "no-store"
      }
    });
  }

  // Stream the reply straight back to the browser.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...corsHeaders(),
      "Content-Type":
        upstream.headers.get("content-type") || "text/event-stream",
      "Cache-Control": "no-store"
    }
  });
}
