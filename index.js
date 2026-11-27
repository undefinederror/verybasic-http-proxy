const http = require("http");
const axios = require("axios").default;
const nodeUrl = require("url");

// headers that only describe a single connection and must never be relayed
const hopByHopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

module.exports = function createProxy(port = 5555) {
  return new Promise((resolve, reject) => {
    http
      .createServer(handleRequest)
      .listen(port)
      .on("error", reject)
      .on("listening", () => resolve(port));
  });
};

function handleRequest(req, res) {
  console.log(`${req.method} ${req.url}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, "No Content", preflightHeaders(req));
    res.end();
    return;
  }

  makeRequest(req)
    .then((resp) => {
      sendResponse(
        req,
        res,
        resp.status,
        resp.statusText,
        resp.headers,
        resp.data,
      );
    })
    .catch((err) => {
      console.error(`${req.method} ${req.url} ->`, err.message);
      const resp = Object.keys(err.response || {}).length
        ? err.response
        : {
            status: 500,
            statusText: err.message,
            data: err.config && err.config.stack ? err.config.stack : err.stack,
          };
      sendResponse(
        req,
        res,
        resp.status || 500,
        resp.statusText,
        resp.headers,
        resp.data,
      );
    });
}

function sendResponse(req, res, status, statusText, upstreamHeaders, data) {
  const headers = responseHeaders(req, upstreamHeaders);
  const body = toBuffer(data);
  // status/statusText come from the upstream response or from axios errors, both
  // of which can contain values that are illegal in a status line
  const code =
    Number.isInteger(status) && status >= 100 && status <= 999 ? status : 500;
  const message = String(statusText || "")
    .replace(/[^\t\x20-\x7e\x80-\xff]/g, " ")
    .trim();

  if (code === 204 || code === 304) {
    res.writeHead(code, message, headers);
    res.end();
    return;
  }

  headers["content-length"] = body.length;
  res.writeHead(code, message, headers);
  res.end(body);
}

function corsHeaders(req) {
  return {
    "access-control-allow-origin": req.headers.origin || "*",
    "access-control-allow-credentials": "true",
  };
}

function preflightHeaders(req) {
  return {
    ...corsHeaders(req),
    "access-control-allow-methods":
      req.headers["access-control-request-method"] ||
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers":
      req.headers["access-control-request-headers"] || "*",
    // Chrome's Local Network Access preflight
    "access-control-allow-private-network": "true",
    "access-control-max-age": "600",
    vary: "origin",
  };
}

function responseHeaders(req, upstreamHeaders = {}) {
  const headers = {};
  const vary = [];

  for (const [key, value] of Object.entries(upstreamHeaders)) {
    const name = key.toLowerCase();
    if (hopByHopHeaders.includes(name)) continue;
    // framing/encoding are recomputed below, axios already decompressed the body
    if (name === "content-length" || name === "content-encoding") continue;
    // CORS headers belong to the proxy, not to the upstream
    if (name.startsWith("access-control-")) continue;
    if (name === "vary") {
      vary.push(String(value));
      continue;
    }
    headers[name] = value;
  }

  vary.push("origin");

  return {
    ...headers,
    ...corsHeaders(req),
    vary: vary.join(", "),
  };
}

async function makeRequest(req) {
  const url = getUrl(req);
  const parsedURL = new nodeUrl.URL(url);
  const body = await getBody(req);
  const reqHeaders = omitHeaders(
    tapProps(
      req.headers,
      String.prototype.toLowerCase.call.bind(String.prototype.toLowerCase),
    ),
    [
      // framing/hop-by-hop headers are recomputed, and host/origin/referer are
      // overwritten below to match the upstream api
      ...hopByHopHeaders,
      "content-length",
      "accept-encoding",
      "host",
      "origin",
      "referer",
    ],
  );

  const headers = {
    accept: "*/*",
    connection: "keep-alive",
    "cache-control": "no-cache",
    ...reqHeaders,
    host: parsedURL.host,
    origin: parsedURL.origin,
    referer: parsedURL.origin,
  };

  return axios(url, {
    method: req.method,
    transformResponse: (r) => r,
    responseType: "arraybuffer",
    headers,
    data: body,
  });
}

function getUrl(req) {
  return req.url.replace(/^\//, "");
}

function omitHeaders(obj, names) {
  return Object.keys(obj).reduce((acc, key) => {
    if (names.includes(key.toLowerCase())) return acc;
    return Object.assign(acc, { [key]: obj[key] });
  }, {});
}

function toBuffer(data) {
  if (data === undefined || data === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(JSON.stringify(data));
}

function tapProps(obj, fn) {
  return Object.keys(obj).reduce(
    (acc, key) => Object.assign(acc, { [fn(key)]: obj[key] }),
    {},
  );
}

function getBody(req) {
  return new Promise((rsv, rjt) => {
    let chunks = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      chunks += chunk;
    });
    req.on("end", () => {
      rsv(chunks);
    });
  });
}
