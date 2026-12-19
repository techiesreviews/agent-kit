// The small server between a Cloudflare quick tunnel and a local app (kit share): it asks for the link's key, keeps
// search engines out and passes everything else on, WebSockets too.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";

const cookieName = "kit_share", keyName = "kit";
const digest = value => createHash("sha256").update(value).digest();
const robots = "noindex, nofollow, noarchive";

function cookies(header = "") {
  return header.split(";").map(part => part.trim()).filter(Boolean);
}

/** A proxy server for the app on localhost:`port`; only requests with `key` (in the link once, then a cookie) reach it. */
export function shareProxy({ port, key }) {
  const expected = digest(key), local = `localhost:${port}`;
  const right = value => typeof value === "string" && timingSafeEqual(digest(value), expected);
  const hasCookie = req => cookies(req.headers.cookie).some(part => part.startsWith(`${cookieName}=`) && right(part.slice(cookieName.length + 1)));

  // The app sees its own address, so its host and origin checks work as they do locally. Only an origin that is this
  // link itself is renamed: another site's origin stays what it is.
  function appHeaders(req) {
    const headers = { ...req.headers, host: local };
    const shared = req.headers.host;
    if (req.headers.origin && [`https://${shared}`, `http://${shared}`].includes(req.headers.origin)) headers.origin = `http://${local}`;
    // The app gets no copy of the key.
    const rest = cookies(req.headers.cookie).filter(part => !part.startsWith(`${cookieName}=`));
    if (rest.length) headers.cookie = rest.join("; "); else delete headers.cookie;
    return headers;
  }
  const toApp = req => request({ host: "localhost", port, method: req.method, path: req.url, headers: appHeaders(req) });

  const server = createServer((req, res) => {
    const plain = (status, text, headers = {}) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": robots, "referrer-policy": "no-referrer", ...headers });
      res.end(text);
    };
    const [path, query = ""] = req.url.split(/\?(.*)/s);
    if (path === "/robots.txt") return plain(200, "User-agent: *\nDisallow: /\n");
    const given = new URLSearchParams(query).get(keyName);
    if (right(given) && (req.method === "GET" || req.method === "HEAD")) {
      const rest = query.split("&").filter(part => part.split("=")[0] !== keyName).join("&");
      // One leading slash: "//other.site" would send the visitor away.
      return plain(302, "", { location: `${path.replace(/^[/\\]*/, "/")}${rest ? `?${rest}` : ""}`, "set-cookie": `${cookieName}=${key}; Path=/; HttpOnly; Secure; SameSite=Lax` });
    }
    if (!hasCookie(req)) return plain(404, "Nothing here. Open the full link you were given, with its key.\n");
    const up = toApp(req);
    up.on("response", answer => {
      const headers = { ...answer.headers, "x-robots-tag": robots };
      const back = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(?=[/?#]|$)/.exec(headers.location ?? "");
      if (back && Number(back[1]) === Number(port)) headers.location = headers.location.slice(back[0].length).replace(/^[/\\]*/, "/");
      res.writeHead(answer.statusCode, headers);
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    });
    up.on("error", () => res.headersSent ? res.destroy() : plain(502, "The app behind this link does not answer.\n"));
    res.on("close", () => up.destroy());
    req.pipe(up);
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    if (!hasCookie(req)) return socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    const up = toApp(req);
    const answerHead = answer => {
      const lines = [];
      for (let index = 0; index < answer.rawHeaders.length; index += 2) lines.push(`${answer.rawHeaders[index]}: ${answer.rawHeaders[index + 1]}`);
      return `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\n${lines.join("\r\n")}\r\n\r\n`;
    };
    up.on("upgrade", (answer, appSocket, appHead) => {
      appSocket.on("error", () => socket.destroy());
      appSocket.on("close", () => socket.destroy());
      socket.on("close", () => appSocket.destroy());
      socket.write(answerHead(answer));
      if (appHead.length) socket.write(appHead);
      if (head.length) appSocket.write(head);
      appSocket.pipe(socket).pipe(appSocket);
    });
    // The app said no to the upgrade.
    up.on("response", answer => { answer.resume(); socket.end(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); });
    up.on("error", () => socket.destroy());
    up.end();
  });
  return server;
}
