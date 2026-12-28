import {
  isTokenValid,
  clearStoredAuth,
  saveDraftPrompt,
  consumeDraftPrompt,
} from "./auth";
import {
  generateRequestId,
  extractRequestId,
  formatErrorWithRef,
} from "./http";

function makeJwt(payload) {
  const b64 = (obj) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

describe("frontend auth & http utils", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  test("isTokenValid validates JWT structure and exp timestamp", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;

    expect(isTokenValid(makeJwt({ userId: 1, exp: futureExp }))).toBe(true);
    expect(isTokenValid(makeJwt({ userId: 1, exp: pastExp }))).toBe(false);
    expect(isTokenValid(makeJwt({ userId: 1 }))).toBe(false);
    expect(isTokenValid("undefined")).toBe(false);
    expect(isTokenValid("not.a.jwt")).toBe(false);
    expect(isTokenValid("")).toBe(false);
    expect(isTokenValid(null)).toBe(false);
  });

  test("clearStoredAuth and draft prompt helpers work cleanly", () => {
    localStorage.setItem("token", "abc");
    localStorage.setItem("user", "{}");
    clearStoredAuth();
    expect(localStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("user")).toBeNull();

    saveDraftPrompt("What is my schedule?");
    expect(consumeDraftPrompt()).toBe("What is my schedule?");
    expect(consumeDraftPrompt()).toBe("");
  });

  test("request ID helpers generate, extract, and format safe references", () => {
    const id = generateRequestId();
    expect(id).toMatch(/^[A-Za-z0-9._-]{1,64}$/);

    const err = {
      response: {
        headers: { "x-request-id": "req-abc-123" },
        data: {},
      },
    };
    expect(extractRequestId(err, "fallback")).toBe("req-abc-123");
    expect(formatErrorWithRef("Failed", err, "fallback")).toBe(
      "Failed (Ref: req-abc-123)"
    );
    expect(
      formatErrorWithRef("Failed (Ref: req-abc-123)", err, "fallback")
    ).toBe("Failed (Ref: req-abc-123)");
  });
});
