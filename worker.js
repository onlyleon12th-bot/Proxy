export default {
  async fetch(request) {
    const reqUrl = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const target = reqUrl.searchParams.get("url");
    if (!target) {
      return new Response(JSON.stringify({ status: "ok", proxy: "ready" }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders() },
      });
    }

    try {
      const customUA =
        reqUrl.searchParams.get("ua") ||
        (target.includes("jio.com") || target.includes("jiotv")
          ? "plaYtv/7.1.5 (Linux;Android 13) ExoPlayerLib/2.11.6"
          : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36");
      const customRef = reqUrl.searchParams.get("ref") || "";
      const customOrigin = reqUrl.searchParams.get("origin") || "";
      const rawFlag = reqUrl.searchParams.get("raw") === "1";
      const extraHeadersParam = reqUrl.searchParams.get("headers") || "";

      let extraHeaders = {};
      if (extraHeadersParam) {
        try { extraHeaders = JSON.parse(extraHeadersParam); } catch (_) {}
      }

      let cookieMap = parseCookies(reqUrl.searchParams.get("cookie") || "");
      const bodyBuffer =
        request.method !== "GET" && request.method !== "HEAD"
          ? await request.arrayBuffer()
          : undefined;

      let currentUrl = target;
      let upstream = null;

      for (let hop = 0; hop < 6; hop++) {
        const outHeaders = new Headers();
        outHeaders.set("User-Agent", customUA);
        outHeaders.set("Accept", "*/*");

        if (customRef) outHeaders.set("Referer", customRef);
        if (customOrigin) outHeaders.set("Origin", customOrigin);

        const cookieHeader = serializeCookies(cookieMap);
        if (cookieHeader) outHeaders.set("Cookie", cookieHeader);

        for (const [k, v] of Object.entries(extraHeaders)) {
          if (k && v != null) {
            const lower = k.toLowerCase();
            if (!["host", "content-length", "accept-encoding"].includes(lower)) {
              outHeaders.set(k, String(v));
            }
          }
        }

        const range = request.headers.get("range");
        if (range) outHeaders.set("Range", range);

        const reqCT = request.headers.get("content-type");
        if (reqCT && bodyBuffer) outHeaders.set("Content-Type", reqCT);

        upstream = await fetch(currentUrl, {
          method: request.method,
          headers: outHeaders,
          body: bodyBuffer,
          redirect: "manual",
        });

        mergeSetCookies(cookieMap, upstream.headers);

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          const loc = upstream.headers.get("location");
          if (!loc) break;
          currentUrl = new URL(loc, currentUrl).href;
          continue;
        }
        break;
      }

      const contentType = upstream.headers.get("content-type") || "";
      const lowerCT = contentType.toLowerCase();
      const lowerUrl = currentUrl.toLowerCase();
      const finalCookieStr = serializeCookies(cookieMap);

      const mightBeHls =
        !rawFlag &&
        (lowerCT.includes("mpegurl") ||
          lowerCT.includes("x-mpegurl") ||
          lowerUrl.includes(".m3u8"));

      if (mightBeHls && upstream.ok) {
        const text = await upstream.text();
        if (text.includes("#EXT-X-")) {
          const rewritten = rewriteHlsManifest(text, currentUrl, reqUrl.origin, {
            ua: reqUrl.searchParams.get("ua") || "",
            ref: customRef,
            origin: customOrigin,
            cookie: finalCookieStr,
            headers: extraHeadersParam,
          });
          const h = new Headers({
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Final-URL": currentUrl,
            ...corsHeaders(),
          });
          if (finalCookieStr) h.set("X-Set-Cookie", finalCookieStr);
          return new Response(rewritten, { status: upstream.status, headers: h });
        }

        const h = new Headers({
          "Content-Type": contentType || "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Final-URL": currentUrl,
          ...corsHeaders(),
        });
        if (finalCookieStr) h.set("X-Set-Cookie", finalCookieStr);
        return new Response(text, { status: upstream.status, headers: h });
      }

      const resHeaders = new Headers(corsHeaders());
      if (contentType) resHeaders.set("Content-Type", contentType);
      for (const name of ["content-range", "accept-ranges", "cache-control"]) {
        const val = upstream.headers.get(name);
        if (val) resHeaders.set(name, val);
      }
      if (!upstream.headers.get("content-encoding")) {
        const len = upstream.headers.get("content-length");
        if (len) resHeaders.set("Content-Length", len);
      }
      resHeaders.set("X-Final-URL", currentUrl);
      if (finalCookieStr) resHeaders.set("X-Set-Cookie", finalCookieStr);

      return new Response(upstream.body, {
        status: upstream.status,
        headers: resHeaders,
      });
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "Proxy fetch failed", details: String(err?.message || err) }),
        { status: 502, headers: { "Content-Type": "application/json", ...corsHeaders() } }
      );
    }
  },
};

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "X-Final-URL, X-Set-Cookie, Content-Type, Content-Length, Content-Range, Accept-Ranges",
  };
}

function buildProxyUrl(workerOrigin, targetUrl, opts) {
  const u = new URL(workerOrigin);
  u.searchParams.set("url", targetUrl);
  if (opts.ua) u.searchParams.set("ua", opts.ua);
  if (opts.ref) u.searchParams.set("ref", opts.ref);
  if (opts.origin) u.searchParams.set("origin", opts.origin);
  if (opts.cookie) u.searchParams.set("cookie", opts.cookie);
  if (opts.headers) u.searchParams.set("headers", opts.headers);
  return u.toString();
}

function rewriteHlsManifest(manifest, baseUrl, workerOrigin, opts) {
  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (match, uri) => {
          try {
            return `URI="${buildProxyUrl(workerOrigin, new URL(uri, baseUrl).href, opts)}"`;
          } catch (_) { return match; }
        });
      }
      try {
        return buildProxyUrl(workerOrigin, new URL(trimmed, baseUrl).href, opts);
      } catch (_) { return line; }
    })
    .join("\n");
}

function parseCookies(str) {
  const map = new Map();
  if (!str) return map;
  for (const part of str.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) map.set(k, v);
    }
  }
  return map;
}

function mergeSetCookies(map, headers) {
  let list = [];
  if (typeof headers.getSetCookie === "function") list = headers.getSetCookie();
  else {
    const single = headers.get("set-cookie");
    if (single) list = [single];
  }
  for (const raw of list) {
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) {
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (k) map.set(k, v);
    }
  }
}

function serializeCookies(map) {
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
}

