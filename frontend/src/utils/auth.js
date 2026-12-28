export const DRAFT_PROMPT_KEY = "campus_copilot_draft_prompt";

export function isTokenValid(token) {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return false;

  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) return false;

  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    if (base64.length % 4 === 1) return false;
    const padded = base64.padEnd(
      base64.length + ((4 - (base64.length % 4)) % 4),
      "="
    );
    const binary = atob(padded);
    const jsonStr = decodeURIComponent(
      Array.from(binary, (ch) =>
        `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`
      ).join("")
    );
    const payload = JSON.parse(jsonStr);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return false;
    }
    return payload.exp * 1000 > Date.now();
  } catch {
    return false;
  }
}

export function clearStoredAuth() {
  try {
    localStorage.removeItem("token");
    localStorage.removeItem("user");
  } catch {
    // Ignore storage errors
  }
}

export function saveDraftPrompt(text) {
  try {
    if (typeof text === "string" && text.trim()) {
      sessionStorage.setItem(DRAFT_PROMPT_KEY, text);
    }
  } catch {
    // Ignore storage errors
  }
}

export function consumeDraftPrompt() {
  try {
    const draft = sessionStorage.getItem(DRAFT_PROMPT_KEY);
    if (draft !== null) {
      sessionStorage.removeItem(DRAFT_PROMPT_KEY);
      return draft;
    }
  } catch {
    // Ignore storage errors
  }
  return "";
}
