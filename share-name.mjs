import { Resolver } from "node:dns/promises";
import { setTimeout as delay } from "node:timers/promises";

/** Asks Cloudflare's own name servers, so no resolver on the way remembers a "not found". */
async function cloudflareKnows(name) {
  const limits = { timeout: 2000, tries: 1 };
  const local = new Resolver(limits);
  const servers = await local.resolveNs("trycloudflare.com");
  const answers = await Promise.all(servers.map(async server => {
    const direct = new Resolver(limits);
    direct.setServers(await local.resolve4(server));
    return direct.resolve4(name);
  }));
  return answers.length > 0;
}

/**
 * Waits until a new quick-tunnel name exists: Cloudflare adds it some seconds after the tunnel registers, and a visit
 * before that can leave "not found" cached for a minute. False when `wait` ms pass first, as on a network that blocks DNS.
 */
export async function shareNameReady(name, { wait = 30_000, every = 500, knows = cloudflareKnows } = {}) {
  const deadline = Date.now() + wait;
  while (Date.now() < deadline) {
    if (await knows(name).catch(() => false)) return true;
    await delay(every);
  }
  return false;
}

/** Whether a visit through the tunnel reaches the proxy: it answers /robots.txt without the key. */
export async function shareLinkOpens(address, { tries = 5, every = 1000, visit = fetch } = {}) {
  for (let left = tries; left > 0; left -= 1) {
    const text = await visit(`${address}/robots.txt`, { signal: AbortSignal.timeout(5000) })
      .then(answer => answer.ok ? answer.text() : "")
      .catch(() => ""); // safe to drop: a visit that fails is tried again, and then counts as "does not open"
    if (text.includes("Disallow: /")) return true;
    if (left > 1) await delay(every);
  }
  return false;
}
