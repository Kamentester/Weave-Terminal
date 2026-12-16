import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";

/**
 * User profile system — personalises the agent to each user.
 */

export interface UserProfile {
  /** What to call the user */
  name: string;
  /** Preferred language (e.g., "British English", "Bahasa Indonesia") */
  language: string;
  /** What they call the agent */
  agent_name: string;
  /** Whether to address the user by name in every response. */
  address_user_by_name?: boolean;
  /** Concise vs. discursive, direct vs. exploratory */
  working_style: string;
  /** Formatting, length, things to avoid */
  preferences: string[];
  /** Directories the safety guard should protect */
  protected_paths: string[];
  /** When this profile was created */
  created_at: string;
  /** When this profile was last updated */
  updated_at: string;
  /** What the user corrected (learned preferences) */
  corrections: Correction[];
}

export interface Correction {
  /** What the user said */
  user_said: string;
  /** What the agent did wrong */
  what_wrong: string;
  /** What to do instead */
  do_instead: string;
  /** When this correction was made */
  timestamp: string;
}

const PROFILE_DIR = process.env.WEAVE_PROFILE_DIR ?? join(homedir(), ".config", "weave");
const PROFILE_FILE = join(PROFILE_DIR, "user-profile.json");

/** Load user profile from disk */
export function loadUserProfile(): UserProfile | null {
  if (!existsSync(PROFILE_FILE)) return null;
  try {
    const raw = readFileSync(PROFILE_FILE, "utf-8");
    return JSON.parse(raw) as UserProfile;
  } catch {
    return null;
  }
}

/** Save user profile to disk */
export function saveUserProfile(profile: UserProfile): void {
  mkdirSync(PROFILE_DIR, { recursive: true });
  writeFileSync(PROFILE_FILE, JSON.stringify(profile, null, 2), "utf-8");
}

/** Create a default (empty) profile */
export function createDefaultProfile(): UserProfile {
  const now = new Date().toISOString();
  return {
    name: "",
    language: "British English",
    agent_name: "weave",
    working_style: "concise",
    preferences: [],
    protected_paths: [],
    created_at: now,
    updated_at: now,
    corrections: [],
  };
}

/** Record a user correction */
export function recordCorrection(
  profile: UserProfile,
  userSaid: string,
  whatWrong: string,
  doInstead: string
): UserProfile {
  const updated = {
    ...profile,
    updated_at: new Date().toISOString(),
    corrections: [
      ...profile.corrections.slice(-19), // Keep last 20 corrections
      {
        user_said: userSaid,
        what_wrong: whatWrong,
        do_instead: doInstead,
        timestamp: new Date().toISOString(),
      },
    ],
  };
  saveUserProfile(updated);
  return updated;
}

/** Format profile as system prompt context */
export function profileToContext(profile: UserProfile): string {
  const parts: string[] = [];

  // Identity is highest priority — always include if set
  const addressByName = profile.address_user_by_name !== false;
  if (profile.name && profile.agent_name) {
    const address = addressByName ? ` Always address ${profile.name} by name in every response.` : "";
    parts.push(`You are ${profile.agent_name}. The user is ${profile.name}.${address}`);
  } else if (profile.agent_name) {
    parts.push(`You are ${profile.agent_name}.`);
  } else if (profile.name) {
    const address = addressByName ? " Always address them by name." : "";
    parts.push(`The user is ${profile.name}.${address}`);
  }

  if (profile.language) parts.push(`Language: ${profile.language}`);
  if (profile.working_style) parts.push(`Working style: ${profile.working_style}`);
  if (profile.preferences.length > 0) {
    parts.push(`Preferences:\n${profile.preferences.map(p => `- ${p}`).join("\n")}`);
  }
  if (profile.protected_paths.length > 0) {
    parts.push(`Protected paths:\n${profile.protected_paths.map(p => `- ${p}`).join("\n")}`);
  }
  if (profile.corrections.length > 0) {
    const recent = profile.corrections.slice(-5);
    parts.push(`Recent corrections to remember:\n${recent.map(c => `- ${c.do_instead}`).join("\n")}`);
  }

  if (parts.length === 0) return "";
  return `[User Profile]\n${parts.join("\n")}`;
}
