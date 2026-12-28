const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function sanitizeRequestId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : "";
}

function getCrypto() {
  if (typeof window !== "undefined" && window.crypto) {
    return window.crypto;
  }
  if (typeof crypto !== "undefined") {
    return crypto;
  }
  return null;
}

export function generateRequestId() {
  const cryptoObj = getCrypto();

  try {
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
      const uuid = sanitizeRequestId(cryptoObj.randomUUID());
      if (uuid) return uuid;
    }
  } catch {
    // Fall through to getRandomValues / non-crypto fallback
  }

  try {
    if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      cryptoObj.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
        ""
      );
      return `req-${hex}`;
    }
  } catch {
    // Fall through to non-crypto fallback
  }

  const fallback = `req-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`.slice(0, 64);
  return sanitizeRequestId(fallback) || "req-fallback";
}

export function extractRequestId(error, fallbackId = "") {
  const headers = error?.response?.headers;
  let headerId = "";
  if (headers) {
    if (typeof headers.get === "function") {
      headerId = sanitizeRequestId(headers.get("x-request-id"));
    }
    if (!headerId) {
      headerId =
        sanitizeRequestId(headers["x-request-id"]) ||
        sanitizeRequestId(headers["X-Request-Id"]);
    }
  }
  if (headerId) return headerId;

  const bodyId = sanitizeRequestId(error?.response?.data?.requestId);
  if (bodyId) return bodyId;

  return sanitizeRequestId(fallbackId);
}

export function formatErrorWithRef(message, error, fallbackId = "") {
  const base = String(message || "Something went wrong. Please try again.");
  const refId = extractRequestId(error, fallbackId);
  if (!refId || base.includes(refId)) return base;
  return `${base} (Ref: ${refId})`;
}
