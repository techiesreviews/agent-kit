// A connection asks for one browser run. The check cannot supply a command, a path or a lock name to its parent.
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function withBrowserRequests(take, run) {
  const temp = tmpdir();
  const dir = mkdtempSync(join(Buffer.byteLength(temp) < 80 ? temp : "/tmp", "kit-slot-"));
  const path = join(dir, "run"), clients = new Map();
  const server = createServer({ allowHalfOpen: true }, socket => {
    const cancel = new AbortController();
    let slot;
    const finished = new Promise(done => {
      socket.on("error", () => socket.destroy());
      socket.once("end", done);
      socket.once("close", done);
      socket.resume();
    }).then(() => { if (!slot) cancel.abort(); });
    const serve = async () => {
      try {
        slot = await take(cancel.signal);
        socket.write(slot.missing ? "missing\n" : slot.env.KIT_BROWSER_HOLDER + "\n");
        await finished;
      } catch (error) {
        if (!cancel.signal.aborted) console.error(`kit pr: cannot reserve the browser: ${error.message}`);
      } finally {
        await slot?.release();
        socket.end(); // Confirm release before the check continues.
        clients.delete(socket);
      }
    };
    clients.set(socket, serve());
  });
  try {
    server.listen(path);
    await once(server, "listening");
    return await run({ KIT_BROWSER_SOCKET: path });
  } finally {
    server.close();
    for (const socket of clients.keys()) socket.destroy();
    await Promise.all(clients.values());
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function requestBrowser(path, lock) {
  const socket = connect(path);
  const lost = new AbortController();
  let releasing = false;
  const closed = new Promise(done => socket.once("close", () => {
    if (!releasing) lost.abort();
    done();
  }));
  socket.on("error", () => socket.destroy());
  let reply = "";
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    reply += chunk;
    if (reply.includes("\n")) break;
  }
  const holder = reply.trim();
  if (!/^(missing|[1-9]\d*)$/.test(holder)) {
    socket.destroy();
    throw new Error("the parent could not reserve the browser");
  }
  socket.resume();
  return {
    lost: lost.signal,
    path: lock, missing: holder === "missing", env: holder === "missing" ? {} : { KIT_BROWSER_HOLDER: holder },
    async release() {
      releasing = true;
      socket.end();
      await closed;
    },
  };
}
