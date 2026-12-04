const cookieName = "__Host-prism-session";
const sessionSeconds = 8 * 60 * 60;
const encoder = new TextEncoder();
const dashboardPages = new Set(["/", "/index.html", "/policy-lab", "/policy-lab/", "/policy-lab/index.html"]);

const loginPage = `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PRISM 대시보드 로그인</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px system-ui, sans-serif; background: #0f172a; color: #f8fafc; }
  main { width: min(22rem, 85vw); }
  label, input, button { display: block; }
  input, button { box-sizing: border-box; width: 100%; margin-top: .75rem;
    padding: .75rem; font: inherit; border: 0; border-radius: .4rem; }
  button { background: #93c5fd; color: #0f172a; cursor: pointer; }
</style>
<main>
  <h1>PRISM 대시보드</h1>
  <form method="post">
    <label for="password">접속 비밀번호</label>
    <input id="password" name="password" type="password" required autofocus
      autocomplete="current-password" maxlength="256">
    <button type="submit">입장</button>
  </form>
  <!-- error -->
</main>
</html>`;

function loginResponse(invalid = false) {
  const body = invalid
    ? loginPage.replace("<!-- error -->", '<p role="alert">비밀번호가 올바르지 않습니다.</p>')
    : loginPage;
  return new Response(body, {
    status: invalid ? 401 : 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function authenticate(value, expected, key) {
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(expected));
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(value));
}

async function validSession(cookie, now, key) {
  const match = cookie.match(/^(\d{10,12})\.([A-Za-z0-9+/]{43}=)$/);
  if (!match || Number(match[1]) <= now) return false;
  const signature = Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0));
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(`session:${match[1]}`));
}

export default async function dashboardAccess(request, context) {
  const settings = Netlify.env.get("PRISM_DASHBOARD_ACCESS");
  if (!settings) {
    return new Response("Dashboard access is unavailable.", {
      status: 503,
      headers: { "cache-control": "no-store" },
    });
  }

  const { password, sessionKey } = JSON.parse(settings);
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(sessionKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );
  const now = Math.floor(Date.now() / 1000);
  const cookie = (request.headers.get("cookie") ?? "").split(/;\s*/)
    .find((entry) => entry.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? "";
  if (await validSession(cookie, now, key)) {
    const response = await context.next();
    response.headers.set("cache-control", "private, no-store");
    response.headers.set("netlify-cdn-cache-control", "no-store");
    return response;
  }

  const url = new URL(request.url);
  if (!dashboardPages.has(url.pathname)) {
    return new Response("Dashboard login required.", {
      status: 401,
      headers: { "cache-control": "no-store" },
    });
  }
  if (request.method === "GET" || request.method === "HEAD") return loginResponse();
  if (request.method !== "POST" ||
      request.headers.get("origin") !== url.origin ||
      !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  }

  const submitted = new URLSearchParams(await request.text()).get("password");
  if (!submitted || submitted.length > 256 || !await authenticate(submitted, password, key)) {
    return loginResponse(true);
  }

  const expires = now + sessionSeconds;
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`session:${expires}`));
  const token = `${expires}.${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
  return new Response(null, {
    status: 303,
    headers: {
      location: `${url.pathname}${url.search}`,
      "cache-control": "no-store",
      "set-cookie": `${cookieName}=${token}; Max-Age=${sessionSeconds}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

export const config = { path: "/*" };
