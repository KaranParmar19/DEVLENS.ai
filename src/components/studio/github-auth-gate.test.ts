import { describe, it, expect } from "vitest";
import {
  buildStudioAccessSetCookie,
  constantTimeEqual,
  parseCookieValue,
  signStudioAccessToken,
  STUDIO_ACCESS_COOKIE,
  verifyStudioAccessToken,
} from "@/lib/studio-access";

describe("GitHubAuthGate logic and repo parsing", () => {
  function parseCleanRepo(repoUrl: string) {
    const cleanRepo = repoUrl
      .replace(/^https?:\/\/(www\.)?github\.com\//, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");

    const parts = cleanRepo.split("/");
    if (parts.length >= 2) {
      return { owner: parts[0], repoName: parts.slice(1).join("/"), cleanRepo };
    }
    return { owner: "github", repoName: cleanRepo || "repository", cleanRepo };
  }

  it("correctly parses standard GitHub URL", () => {
    const result = parseCleanRepo("https://github.com/vercel/next.js");
    expect(result.owner).toBe("vercel");
    expect(result.repoName).toBe("next.js");
    expect(result.cleanRepo).toBe("vercel/next.js");
  });

  it("correctly parses repo URL with .git extension and trailing slash", () => {
    const result = parseCleanRepo("https://github.com/facebook/react.git/");
    expect(result.owner).toBe("facebook");
    expect(result.repoName).toBe("react");
    expect(result.cleanRepo).toBe("facebook/react");
  });

  it("handles shorthand repo identifiers", () => {
    const result = parseCleanRepo("fastapi/fastapi");
    expect(result.owner).toBe("fastapi");
    expect(result.repoName).toBe("fastapi");
    expect(result.cleanRepo).toBe("fastapi/fastapi");
  });

  it("handles deep or nested repo paths", () => {
    const result = parseCleanRepo("https://github.com/tailwindlabs/tailwindcss/tree/main");
    expect(result.owner).toBe("tailwindlabs");
    expect(result.repoName).toBe("tailwindcss/tree/main");
  });

  it("correctly interpolates winTitle and loseTitle placeholders", () => {
    function fillTemplate(text: string, vars: Record<string, string | number>) {
      return Object.keys(vars).reduce(
        (out, key) => out.split(`{${key}}`).join(String(vars[key])),
        text,
      );
    }

    const vars = { made: 3, total: 5, needed: 0, left: 0, threshold: 3 };
    const winTitle = "Nice shot. {made} of {total} made.";
    const loseTitle = "{made} of {total} made.";

    expect(fillTemplate(winTitle, vars)).toBe("Nice shot. 3 of 5 made.");
    expect(fillTemplate(loseTitle, vars)).toBe("3 of 5 made.");
  });

  it("signs, verifies, and rejects tampered or expired Studio passcode cookies", async () => {
    const secret = "owner-demo-secret-42";
    const now = 1_800_000_000_000;
    const token = await signStudioAccessToken(secret, now + 60_000);

    expect(await verifyStudioAccessToken(token, secret, now)).toBe(true);
    expect(await verifyStudioAccessToken(token, "wrong-secret", now)).toBe(false);
    expect(await verifyStudioAccessToken(`${token}a`, secret, now)).toBe(false);
    expect(await verifyStudioAccessToken(token, secret, now + 120_000)).toBe(false);
    expect(await constantTimeEqual("my-pass", "my-pass")).toBe(true);
    expect(await constantTimeEqual("my-pass", "my-pass-2")).toBe(false);

    const setCookie = buildStudioAccessSetCookie(token, true);
    expect(setCookie).toContain(`${STUDIO_ACCESS_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");

    const parsed = parseCookieValue(`other=1; ${STUDIO_ACCESS_COOKIE}=${encodeURIComponent(token)}`, STUDIO_ACCESS_COOKIE);
    expect(parsed).toBe(token);
  });
});
