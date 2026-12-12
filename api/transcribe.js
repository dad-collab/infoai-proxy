// InfoAI voice transcription — turns recorded speech into text through
// the owner's own Cloudflare Workers AI account (Whisper model), so
// voice talk works even where the browser's built-in speech
// recognition fails. Uses the same CF_ACCOUNT_ID / CF_API_TOKEN
// environment variables as the image generator; the token never
// reaches the website.

export const config = { runtime: "edge" };

const ALLOWED_ORIGIN = "https://dad-collab.github.io";
const MODEL = "@cf/openai/whisper";

const RATE_LIMIT = 10; // recordings per minute per IP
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

  if (req.method === "GET") {
    return jsonResponse(
      { ok: true, configured: !!(process.env.CF_ACCOUNT_ID && process.env.CF_API_TOKEN) },
      200
    );
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  if (req.headers.get("origin") !== ALLOWED_ORIGIN) {
    return jsonResponse({ error: "Forbidden." }, 403);
  }

  const accountId = process.env.CF_ACCOUNT_ID;
  const apiToken = process.env.CF_API_TOKEN;
  if (!accountId || !apiToken) {
    return jsonResponse({ error: "Voice is not set up yet." }, 501);
  }

  const ip = (req.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0]
    .trim();
  if (rateLimited(ip)) {
    return jsonResponse({ error: "Too many recordings. Try again in a moment." }, 429);
  }

  const audio = await req.arrayBuffer().catch(() => null);
  if (!audio || audio.byteLength < 1000) {
    return jsonResponse({ error: "Recording was too short." }, 400);
  }
  if (audio.byteLength > 8 * 1024 * 1024) {
    return jsonResponse({ error: "Recording is too long." }, 413);
  }

  let upstream;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    upstream = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" +
        accountId +
        "/ai/run/" +
        MODEL,
      {
        method: "POST",
        headers: {
          "Content-Type": req.headers.get("content-type") || "audio/webm",
          Authorization: "Bearer " + apiToken
        },
        body: audio,
        signal: controller.signal
      }
    ).finally(() => clearTimeout(timer));
  } catch {
    return jsonResponse({ error: "Voice service unavailable. Try again." }, 502);
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error(
      "Cloudflare whisper error " + upstream.status + ": " + detail.slice(0, 300)
    );
    return jsonResponse(
      { error: "Could not understand that. Please try again." },
      upstream.status === 429 ? 429 : 502
    );
  }

  const data = await upstream.json().catch(() => null);
  const text = data && data.result && data.result.text;
  if (!text) {
    return jsonResponse({ error: "Could not hear any words. Please try again." }, 422);
  }

  return jsonResponse({ text: String(text).trim() }, 200);
}
