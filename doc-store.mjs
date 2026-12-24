// Orbit docs (pages) for kit doc: list, read, create, update and add a file. The same guards as the card store
// (ticket-store.mjs): only a lead writes, a dry run sends nothing, text that brings a secret is refused, every write adds
// one line to the write log, and an update sends the version it read and tries once more when someone saved in between (never over a field they changed).
// Nothing here can delete a doc or put one in Orbit's trash.
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { OrbitError, orbitBringsSecret, orbitDocId } from "./orbit-client.mjs";

/** Orbit's limits for a doc (PublicCreateDocBody, checked against Orbit fb37900). */
export const docLimits = { title: 500, icon: 64, markdownBytes: 200_000 };

/** What is wrong with a doc's title, icon or markdown against Orbit's limits, in plain words, or null. */
export function docLimitProblem({ title, icon, markdown }) {
  const length = text => [...String(text)].length;
  if (title !== undefined && length(title) > docLimits.title) return `the title is ${length(title)} characters; Orbit takes at most ${docLimits.title}`;
  if (icon !== undefined && icon !== null && length(icon) > docLimits.icon) return `the icon is ${length(icon)} characters; Orbit takes at most ${docLimits.icon}`;
  if (markdown !== undefined && Buffer.byteLength(markdown) > docLimits.markdownBytes) return `the markdown is ${Buffer.byteLength(markdown)} bytes; Orbit takes at most ${docLimits.markdownBytes} bytes`;
  return null;
}

const types = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm", txt: "text/plain", md: "text/markdown" };
/** The file type Orbit is told, from the file name's ending. */
export const docFileType = name => types[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()] ?? "application/octet-stream";

/** The doc's page in Orbit's web app (the API answer has no link; the app opens a doc at /docs/<id>). */
export const docLink = (origin, id) => `${origin}/docs/${id}`;

const oneLine = text => String(text ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();

export function orbitDocs({ client, origin, role, who, logPath, redact = text => text, secrets = [], dryRun = false }) {
  const requireLead = () => { if (!dryRun && role !== "lead") throw new OrbitError("only a lead may write to Orbit: set ORBIT_ROLE=lead (helpers only read)"); };
  const checkLog = () => {
    try {
      mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
      closeSync(openSync(logPath, "a", 0o600));
      chmodSync(logPath, 0o600);
    } catch { throw new OrbitError(`the write log ${logPath} cannot be written, so nothing was sent`); }
  };
  const logLine = ({ card, action, fields, result }) =>
    appendFileSync(logPath, `${redact(`${new Date().toISOString()} card=${card} action=${action} fields=${fields.join(",")} who=${oneLine(who)} result=${result}`)}\n`, { mode: 0o600 });
  /** Sends the write and logs its outcome once; with `retries`, a stale version waits for the retry's outcome. */
  const sent = async (entry, send, { retries = false } = {}) => {
    let answer;
    try { answer = await send(); }
    catch (error) {
      if (!(retries && error?.staleVersion)) { try { logLine({ ...entry, card: entry.card ?? "new-doc", result: `fail:${error?.code ?? error?.status ?? "error"}` }); } catch { /* The failure itself is reported. */ } }
      if (error?.noAnswer) {
        const next = entry.action === "doc-create" ? "the doc may or may not have been made: look for its title in `kit doc list` before trying again" : entry.action === "doc-upload" ? "the file may or may not have been added: look at the doc's files in Orbit before trying again" : `the change may or may not have gone through: read the doc with \`kit doc get ${entry.card}\` before trying again`;
        throw new OrbitError(`Orbit gave no clear answer; ${next}.`, { status: error.status, code: error.code, noAnswer: true });
      }
      if (error?.code === "page_locked") throw new OrbitError("the doc is locked in Orbit, so nothing was changed; unlock it in Orbit first", { status: error.status, code: error.code });
      throw error;
    }
    const card = entry.card ?? answer?.id;
    try { logLine({ ...entry, card, result: "ok" }); }
    catch { throw new OrbitError(`Orbit saved the change to doc ${card}, but the write log ${logPath} could not be written; add the line by hand`); }
    return answer;
  };
  const refuseSecrets = (text, before = "") => {
    if (text !== undefined && text !== null && orbitBringsSecret(text, before, secrets)) throw new OrbitError("that text holds a secret (an Orbit token or the Cloudflare pass), so it was not sent; take it out");
  };
  const withLink = doc => ({ ...doc, link: docLink(origin, doc.id) });

  return {
    list: ({ project, limit = 1000 } = {}) => client.docs(project ? { project_id: project } : {}, limit),
    get: async id => withLink(await client.doc(orbitDocId(id))),

    /** A new doc: at the top, or under `parent`; `private` is for a top doc only (Orbit's rule). */
    async create({ title, markdown, icon, parent, private: hidden }) {
      for (const text of [title, markdown, icon]) refuseSecrets(text);
      const body = { title };
      if (markdown !== undefined) body.markdown = markdown;
      if (icon !== undefined) body.icon = icon;
      if (parent !== undefined) body.parent_id = orbitDocId(parent);
      if (hidden) body.private = true;
      requireLead();
      const dry = { method: "POST", path: client.pathOf.docs, body };
      if (dryRun) return { dry };
      checkLog();
      const doc = await sent({ action: "doc-create", fields: Object.keys(body) }, () => client.createDoc(body));
      return { doc: withLink(doc), fields: Object.keys(body) };
    },

    /** Changes the title, markdown (Orbit merges it onto the page) or icon (null clears it) of the version just read. */
    async update(id, change) {
      const key = orbitDocId(id);
      const fields = ["title", "markdown", "icon"].filter(name => change[name] !== undefined);
      requireLead();
      const bodyFor = before => {
        for (const name of fields) refuseSecrets(change[name], before[name]);
        return { expected_version: before.version, ...Object.fromEntries(fields.map(name => [name, change[name]])) };
      };
      if (dryRun) return { dry: { method: "PATCH", path: client.pathOf.doc(key), body: bodyFor(await client.doc(key)) } };
      checkLog();
      let first;
      for (let round = 1; ; round++) {
        // The first stale answer is not logged, so a failed second read logs the refused write.
        const before = await client.doc(key).catch(error => {
          if (round === 2) { try { logLine({ card: key, action: "doc-update", fields, result: `fail:${error?.code ?? error?.status ?? "error"}` }); } catch { /* The failure itself is reported. */ } }
          throw error;
        });
        first ??= before;
        // The retry only goes ahead when nobody else changed a field this write sets.
        const taken = fields.find(name => JSON.stringify(before[name] ?? null) !== JSON.stringify(first[name] ?? null));
        if (taken) {
          try { logLine({ card: key, action: "doc-update", fields, result: "fail:conflict" }); } catch { /* The refusal itself is reported. */ }
          throw new OrbitError(`someone changed the ${taken} of doc ${key} while saving, so it was not overwritten; read the doc and try again`, { status: 409, code: "conflict" });
        }
        const body = bodyFor(before);
        try {
          const doc = await sent({ card: key, action: "doc-update", fields }, () => client.patchDoc(key, body), { retries: round === 1 });
          return { doc: withLink(doc), fields };
        } catch (error) {
          if (!error?.staleVersion) throw error;
          if (round === 2) throw new OrbitError(`doc ${key} changed again while saving, so nothing was saved; read it and try again`, { status: 409, code: "conflict" });
        }
      }
    },

    /** Adds one file to the doc and gives Orbit's answer: its url goes in the doc's markdown to show it. */
    async upload(id, { name, bytes }) {
      const key = orbitDocId(id);
      const file = { name, type: docFileType(name), bytes };
      refuseSecrets(name);
      refuseSecrets(Buffer.from(bytes).toString("latin1"));
      requireLead();
      if (dryRun) return { dry: { method: "POST", path: client.pathOf.docFiles(key) }, file };
      checkLog();
      const stored = await sent({ card: key, action: "doc-upload", fields: ["file"] }, () => client.uploadDocFile(key, file));
      return { file: stored, key };
    },
  };
}
