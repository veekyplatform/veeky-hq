// Veeky HQ — the 24/7 tick.
// Cloudflare Pages has no cron, so this tiny Worker wakes every 5 minutes and
// asks the app to do the next cheap thing. It holds no keys except the shared
// cron secret, and it never talks to a model itself.
export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(tick(env).catch(() => {}));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, service: "veeky-hq-cron" }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/run") return await tick(env);
    return new Response("veeky-hq-cron", { status: 200 });
  },
};

async function tick(env) {
  const res = await fetch(env.TARGET.replace(/\/$/, "") + "/api/cron", {
    method: "POST",
    headers: { "x-veeky-cron": env.CRON_KEY || "" },
  });
  const text = await res.text();
  return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
}
