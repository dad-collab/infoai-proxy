// InfoAI image proxy — generates images through the owner's own
// Cloudflare Workers AI account, so pictures carry no other service's
// name and no per-visitor rate limit. The API token lives only in the
// CF_API_TOKEN environment variable on the server, never in the website.
//
// Setup (one time, by the owner):
//   1. Create a free Cloudflare account.
//   2. Dashboard -> Workers AI -> Use REST API -> Create a Workers AI
//      API Token.
//   3. In this Vercel project, add environment variables:
//        CF_ACCOUNT_ID = your Cloudflare account ID
//        CF_API_TOKEN  = the token from step 2
//   4. Redeploy. Images then come from your own account.
//
// If the variables are missing or the free daily limit is reached, this
// endpoint answers with an error and the app falls back to its free
// image route automatically.

export const config = { runtime: "edge" };

const ALLOWED_ORIGIN = "https://dad-collab.github.io";
const MODEL = "@cf/black-forest-labs/flux-1-schnell";

// Best-effort per-IP limit so one visitor cannot drain the day's quota.
const RATE_LIMIT = 6; // images per minute per IP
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

  // Health check: tells the app whether the owner's generator is set up.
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
    return jsonResponse({ error: "Image generator is not set up yet." }, 501);
  }

  const ip = (req.headers.get("x-forwarded-for") || "unknown")
    .split(",")[0]
    .trim();
  if (rateLimited(ip)) {
    return jsonResponse(
      { error: "Too many images. Try again in a moment." },
      429
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Bad request." }, 400);
  }

  const prompt =
    typeof body.prompt === "string" ? body.prompt.trim().slice(0, 1200) : "";
  if (!prompt) {
    return jsonResponse({ error: "Bad request." }, 400);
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
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiToken
        },
        body: JSON.stringify({ prompt, steps: 4 }),
        signal: controller.signal
      }
    ).finally(() => clearTimeout(timer));
  } catch {
    return jsonResponse(
      { error: "Image generator unavailable. Try again in a moment." },
      502
    );
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error(
      "Cloudflare image error " + upstream.status + ": " + detail.slice(0, 300)
    );
    // Daily free limit reached or another upstream problem: the app
    // falls back to its free image route on any error from here.
    return jsonResponse(
      { error: "Image generator is busy. Try again later." },
      upstream.status === 429 ? 429 : 502
    );
  }

  const data = await upstream.json().catch(() => null);
  const base64 = data && data.result && data.result.image;
  if (!base64) {
    return jsonResponse(
      { error: "Image generator returned no image." },
      502
    );
  }

  const binary = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new Response(binary, {
    status: 200,
    headers: {
      ...corsHeaders(),
      "Content-Type": "image/jpeg",
      "Cache-Control": "no-store"
    }
  });
}
