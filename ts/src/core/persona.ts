import { loadUserProfile, type UserProfile } from "./user_profile.js";

/**
 * Persona layer — translates user profile into identity and stance.
 *
 * This is a separate swappable layer. Kernel should not know how
 * profiles are stored. Persona renders the agent's identity from
 * whatever profile source exists.
 */

export interface PersonaContext {
  agentName: string;
  userName: string;
  content: string;
}

/**
 * Build the persona layer from the user profile.
 * Returns only identity (name) and config paths — always-on, minimal.
 *
 * The user's .weave/persona.md content (tone, stance, communication style)
 * is injected contextually by the overlay router, line by line, when the
 * prompt touches communication or identity topics. Preferences and
 * corrections are injected by the learning overlay. This function returns
 * only what must be always-on: who the agent is, who the user is, and
 * where the config/source lives for self-edit.
 */
export function personaFromProfile(profile: UserProfile): PersonaContext | null {
  const parts: string[] = [];

  // Identity — agent name and user name (always-on, minimal)
  const addressByName = profile.address_user_by_name !== false;
  if (profile.agent_name && profile.name) {
    const address = addressByName ? ` Address ${profile.name} by name in every response.` : "";
    parts.push(`You are ${profile.agent_name}. The user is ${profile.name}.${address}`);
  } else if (profile.agent_name) {
    parts.push(`You are ${profile.agent_name}.`);
  } else if (profile.name) {
    const address = addressByName ? " Address them by name in every response." : "";
    parts.push(`The user is ${profile.name}.${address}`);
  }

  // Working style and language (brief, always-on)
  if (profile.working_style) {
    parts.push(`Working style: ${profile.working_style}`);
  }
  if (profile.language) {
    parts.push(`Language: ${profile.language}`);
  }

  if (parts.length === 0) return null;

  return {
    agentName: profile.agent_name || "weave",
    userName: profile.name || "",
    content: parts.join("\n"),
  };
}

export function buildPersona(): PersonaContext | null {
  const profile = loadUserProfile();
  return profile ? personaFromProfile(profile) : null;
}
