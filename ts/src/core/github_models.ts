import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { ProviderProfile } from "./types.js";

const GITHUB_CLIENT_ID = "Ov23liN3W0RVvSR4atqQ"; // from gh CLI source
const DEVICE_CODE_URL = "https://github.com/login/device/code";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const CREDENTIALS_DIR = join(homedir(), ".config", "weave");
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, "github-token.json");

export interface GitHubCredentials {
  token: string;
}

// ── Device flow ──────────────────────────────────────────────────────────────

export async function startGitHubDeviceFlow(): Promise<GitHubCredentials> {
  // Step 1: Request device code
  const deviceRes = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      scope: "read:user",
    }),
  });

  if (!deviceRes.ok) {
    const text = await deviceRes.text();
    throw new Error(`Device code request failed (${deviceRes.status}): ${text}`);
  }

  const deviceData = await deviceRes.json() as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
  };

  // Step 2: Show user the code
  console.log();
  console.log(`Go to ${deviceData.verification_uri} and enter code: ${deviceData.user_code}`);
  console.log();

  // Step 3: Poll for token
  const deadline = Date.now() + deviceData.expires_in * 1000;
  const interval = (deviceData.interval ?? 5) * 1000;

  while (Date.now() < deadline) {
    await sleep(interval);

    const tokenRes = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        device_code: deviceData.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });

    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      throw new Error(`Token request failed (${tokenRes.status}): ${text}`);
    }

    const tokenData = await tokenRes.json() as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };

    if (tokenData.access_token) {
      const creds: GitHubCredentials = { token: tokenData.access_token };
      storeGitHubToken(creds);
      return creds;
    }

    // "authorization_pending" is normal — user hasn't entered code yet
    if (tokenData.error === "slow_down") {
      // Increase interval
    } else if (tokenData.error && tokenData.error !== "authorization_pending") {
      throw new Error(tokenData.error_description ?? tokenData.error);
    }
  }

  throw new Error("Device code expired. Please try again.");
}

// ── Storage ──────────────────────────────────────────────────────────────────

export function storeGitHubToken(creds: GitHubCredentials): void {
  mkdirSync(CREDENTIALS_DIR, { recursive: true });
  writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
}

export function loadGitHubToken(): string | null {
  if (!existsSync(CREDENTIALS_FILE)) return null;
  try {
    const raw = readFileSync(CREDENTIALS_FILE, "utf-8");
    const creds = JSON.parse(raw) as GitHubCredentials;
    return creds.token ?? null;
  } catch {
    return null;
  }
}

export function githubModelsProviderProfile(): ProviderProfile {
  return {
    name: "GitHub Models",
    kind: "openai",
    base_url: "https://models.inference.ai.azure.com",
    model: "gpt-4o-mini",
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
