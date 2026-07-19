import { describe, expect, it } from "vitest";
import { hasExactRequestOrigin } from "../src/server/realtime-security";

describe("realtime BFF origin", () => {
  it("accepts only an exact same-origin WebSocket request", () => {
    expect(
      hasExactRequestOrigin(
        new Request("https://web.example/api/realtime/doc", {
          headers: { origin: "https://web.example" },
        }),
      ),
    ).toBe(true);
    expect(
      hasExactRequestOrigin(
        new Request("https://web.example/api/realtime/doc", {
          headers: { origin: "https://evil.example" },
        }),
      ),
    ).toBe(false);
    expect(hasExactRequestOrigin(new Request("https://web.example/api/realtime/doc"))).toBe(false);
  });
});
