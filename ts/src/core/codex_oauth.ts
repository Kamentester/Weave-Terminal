import { getCodexModels } from "./models.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { createHash, randomBytes } from "crypto";
import http from "http";
import { execSync } from "child_process";

/**
 * Codex OAuth — browser sign-in flow for ChatGPT credentials.
 *
 * Verified constants from openai/codex source (codex-rs/login/src/):
 * - Issuer: https://auth.openai.com
 * - Client ID: app_EMoamEEZ73f0CkXaXp7hrann
 * - Default callback port: 1455 (fallback 1457)
 */

const ISSUER = "https://auth.openai.com";
const CLIENT_ID = process.env.CODEX_APP_SERVER_LOGIN_CLIENT_ID ?? "app_EMoamEEZ73f0CkXaXp7hrann";
const DEFAULT_PORT = 1455;
const FALLBACK_PORT = 1457;
const TOKEN_URL = `${ISSUER}/oauth/token`;
const AUTHORIZE_URL = `${ISSUER}/oauth/authorize`;
const CHATGPT_BACKEND = "https://chatgpt.com/backend-api/";

// OpenAI's auth server validates the `originator` parameter. The Codex CLI
// uses "codex_cli_rs", but Pi (and Archon, which mirrors Pi) uses "pi" and
// that is the verified-working value. We use "pi" for compatibility.
const CODEX_ORIGINATOR = "pi";
// Scope matches Pi's verified-working construction. The extra api.connectors
// scopes we previously sent may cause the auth server to reject the request.
const CODEX_SCOPE = "openid profile email offline_access";
const CODEX_USER_AGENT = `${CODEX_ORIGINATOR}/0.1.0 (Weave/0.1.0)`;

const CREDENTIALS_DIR = join(homedir(), ".config", "weave");
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, "codex-token.json");

export interface CodexCredentials {
  /** OAuth access token — used directly as the bearer credential.
   *  The openai-api-key exchange is not needed and fails for accounts
   *  without an explicit API organisation; pi-ai proves the access token
   *  itself works against the ChatGPT backend. */
  api_key: string;
  refresh_token: string;
  id_token: string;
  /** ChatGPT account id parsed from the ID token JWT; sent as
   *  chatgpt-account-id on backend requests. */
  account_id?: string;
  expires_at: number;
}

// ── PKCE helpers ─────────────────────────────────────────────────────────────

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function generateState(): string {
  return base64url(randomBytes(32));
}

// ── Local callback server ────────────────────────────────────────────────────

function waitForCallback(port: number, state: string): Promise<{code:Promise<string>}> {
  return new Promise((ready, failed) => {
    let resolve!: (value:string) => void;
    let reject!: (reason:Error) => void;
    const codePromise = new Promise<string>((ok,fail)=>{resolve=ok;reject=fail;});
    let timer:ReturnType<typeof setTimeout>;
    const server = http.createServer((req: any, res: any) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      if (url.pathname === "/auth/callback") {
        const code = url.searchParams.get("code");
        const returnedState = url.searchParams.get("state");

        if (returnedState !== state) {
          res.writeHead(400);
          res.end("State mismatch");
          return;
        }

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><h1>Sign-in complete!</h1><p>You can close this tab.</p></body></html>");
        clearTimeout(timer);
        server.close();
        resolve(code ?? "");
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    server.once("error", failed);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", failed);
      server.once("error", reject);
      timer=setTimeout(() => {
        server.close();
        reject(new Error("OAuth callback timeout"));
      }, 5 * 60 * 1000);
      ready({code:codePromise});
    });
  });
}

// ── Browser opener ───────────────────────────────────────────────────────────

function openBrowser(url: string): void {
  const { platform } = process;
  try {
    if (platform === "darwin") {
      execSync(`open "${url}"`);
    } else if (platform === "win32") {
      execSync(`start "${url}"`);
    } else {
      execSync(`xdg-open "${url}"`);
    }
  } catch {
    // If browser can't open, caller should print the URL
  }
}

// ── Token exchange ───────────────────────────────────────────────────────────

async function exchangeCode(
  code: string,
  codeVerifier: string,
  port: number,
  originator = CODEX_ORIGINATOR
): Promise<{ id_token: string; access_token: string; refresh_token: string; expires_in: number }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: `http://localhost:${port}/auth/callback`,
    client_id: CLIENT_ID,
    code_verifier: codeVerifier,
  });

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": originator + "/0.1.0",
      "originator": originator,
    },
    redirect: "error", signal: AbortSignal.timeout(30000),
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`Token exchange failed (${res.status})`);
  }

  return res.json() as Promise<{ id_token: string; access_token: string; refresh_token: string; expires_in: number }>;
}

/**
 * Parse the ChatGPT account id out of an ID token JWT. Mirrors pi-ai's
 * parseJwtAccountId: the claim lives at
 * `"https://api.openai.com/auth".chatgpt_account_id` (or organisations[0]).
 * Returns undefined on any malformed input — the header is optional.
 */
function parseJwtAccountId(idToken: string): string | undefined {
  try {
    const parts = idToken.split(".");
    if (parts.length !== 3 || !parts[1]) return undefined;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    const auth = payload["https://api.openai.com/auth"];
    return auth?.chatgpt_account_id ?? auth?.organizations?.[0]?.id ?? undefined;
  } catch {
    return undefined;
  }
}

// ── Token refresh ────────────────────────────────────────────────────────────

export async function refreshCodexTokens(creds: CodexCredentials): Promise<CodexCredentials | null> {
  try {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": CODEX_USER_AGENT,
        "originator": CODEX_ORIGINATOR,
      },
      body: JSON.stringify({
        client_id: CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: creds.refresh_token,
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const error = (data as any).error;
      if (
        error === "refresh_token_expired" ||
        error === "refresh_token_reused" ||
        error === "refresh_token_invalidated"
      ) {
        return null; // user must re-login
      }
      return null;
    }

    const data = await res.json() as {
      id_token?: string;
      access_token?: string;
      expires_in?: number;
      refresh_token?: string;
    };

    if (!data.access_token) return null;
    const idToken = data.id_token ?? creds.id_token;
    const refreshToken = data.refresh_token ?? creds.refresh_token;

    // The access token is the credential — no api-key exchange.
    return {
      api_key: data.access_token ?? creds.api_key,
      refresh_token: refreshToken,
      id_token: idToken,
      account_id: data.id_token ? parseJwtAccountId(data.id_token) : creds.account_id,
      expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
  } catch {
    return null;
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function startCodexOAuth(): Promise<CodexCredentials> {
  const { verifier, challenge } = generatePKCE();
  const state = generateState();

  let port = DEFAULT_PORT;
  let callbackPromise: Promise<string>;

  try {
    callbackPromise = (await waitForCallback(port, state)).code;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    port = FALLBACK_PORT;
    callbackPromise = (await waitForCallback(port, state)).code;
  }

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: `http://localhost:${port}/auth/callback`,
    scope: CODEX_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    state,
    originator: CODEX_ORIGINATOR,
  });

  const authUrl = `${AUTHORIZE_URL}?${params.toString()}`;

  if (process.platform === "darwin" && process.env.WEAVE_NATIVE_PALETTE === "1") {
    process.stdout.write(`\x1b]0;weave-login:${port}:${state}:${challenge}\x07`);
    console.log("\nChoose Open Browser in Weave to sign in with ChatGPT.");
  } else {
    openBrowser(authUrl);
  }
  console.log(`If your browser didn't open, visit:\n${authUrl}\n`);

  const code = await callbackPromise;

  // Exchange code for tokens
  const tokens = await exchangeCode(code, verifier, port);

  // Use the access token directly as the credential. The openai-api-key
  // exchange requires an API organisation on the account and 401s without
  // one; the access token works against the ChatGPT backend (as pi-ai
  // demonstrates).
  const creds: CodexCredentials = {
    api_key: tokens.access_token,
    refresh_token: tokens.refresh_token,
    id_token: tokens.id_token,
    account_id: parseJwtAccountId(tokens.id_token),
    expires_at: Date.now() + tokens.expires_in * 1000,
  };

  storeCodexCredentials(creds);
  return creds;
}

export function storeCodexCredentials(creds: CodexCredentials): void {
  mkdirSync(CREDENTIALS_DIR, { recursive: true });
  writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
}

let refreshing: Promise<CodexCredentials | null> | undefined;
export async function loadCodexCredentials(): Promise<CodexCredentials | null> {
  refreshing ??= readOrRefresh().finally(() => { refreshing = undefined; });
  return refreshing;
}

async function readOrRefresh(): Promise<CodexCredentials | null> {
  if (!existsSync(CREDENTIALS_FILE)) return null;

  try {
    const raw = readFileSync(CREDENTIALS_FILE, "utf-8");
    const creds = JSON.parse(raw) as CodexCredentials;

    // Check if expired
    if (creds.expires_at && creds.expires_at < Date.now()) {
      if (!creds.refresh_token) return null;
      const next = await refreshCodexTokens(creds);
      if (!next || readFileSync(CREDENTIALS_FILE,"utf-8") !== raw) return null;
      storeCodexCredentials(next);
      return next;
    }

    return creds;
  } catch {
    return null;
  }
}

export function codexProviderProfile(): import("./types.js").ProviderProfile {
  return {
    name: "Codex",
    kind: "codex",
    base_url: CHATGPT_BACKEND,
    model: getCodexModels()[0].id,
  };
}
/** Desktop authorization belongs to one running Weave instance. */
export async function beginBrowserLogin() {
  const {verifier,challenge}=generatePKCE();
  const state=generateState();
  let port=DEFAULT_PORT;
  let settle!: (value:CodexCredentials|null)=>void;
  const result=new Promise<CodexCredentials|null>(resolve=>{settle=resolve;});
  let used=false;
  const server=http.createServer(async (req,res)=>{
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Type","text/plain; charset=utf-8");
    const url=new URL("http://localhost"+(req.url?.startsWith("/")?req.url:"/"));
    if (used || req.method!=="GET" || req.headers.host!=="localhost:"+port ||
        url.pathname!=="/auth/callback" || url.searchParams.get("state")!==state) {
      res.writeHead(400).end("Invalid sign-in request.");return;
    }
    used=true;
    const code=url.searchParams.get("code");
    try {
      if(!code || url.searchParams.has("error"))throw Error();
      const reply=await exchangeCode(code,verifier,port,"weave");
      if(!reply.access_token || !reply.id_token)throw Error();
      const creds:CodexCredentials={api_key:reply.access_token,account_id:parseJwtAccountId(reply.id_token),
        expires_at:Date.now()+(Number(reply.expires_in)||3600)*1000,
        id_token:reply.id_token,refresh_token:reply.refresh_token};
      res.end("Signed in. Close this tab and return to Weave.");
      finish(creds);
    } catch {
      res.writeHead(400).end("Sign-in did not finish. Return to Weave to try again.");
      finish(null);
    }
  });
  function listen(){
    return new Promise<void>((ok,fail)=>{
      server.once("error",fail);
      server.listen(port,"127.0.0.1",()=>{server.off("error",fail);ok()});
    });
  }
  try { await listen(); }
  catch(e) {
    if((e as NodeJS.ErrnoException).code!=="EADDRINUSE")throw e;
    port=FALLBACK_PORT;await listen();
  }
  const timer=setTimeout(()=>finish(null),300000);
  function finish(value:CodexCredentials|null){
    used=true;clearTimeout(timer);server.close();settle(value);
  }
  const params=new URLSearchParams({response_type:"code",client_id:CLIENT_ID,
    redirect_uri:"http://localhost:"+port+"/auth/callback",scope:"openid profile email",
    code_challenge:challenge,code_challenge_method:"S256",state,originator:"weave",
    id_token_add_organizations:"true",codex_cli_simplified_flow:"true"});
  return {url:AUTHORIZE_URL+"?"+params,result,cancel:()=>finish(null)};
}
