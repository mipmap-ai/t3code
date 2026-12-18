import { describe, expect, it } from "vite-plus/test";

import { WITHHELD, withoutWebhookUrlToken } from "./webhookUrlToken.ts";

describe("withoutWebhookUrlToken", () => {
  it("withholds the token on Tailscale gateway cloud webhook URLs including encoded and hex task IDs", () => {
    expect(
      withoutWebhookUrlToken(
        "Hook: https://mini.tail-example.ts.net:9443/.well-known/ultra-bots/v1/hooks/scheduled-task%3Aabc-123/secretToken_99-xyz",
      ),
    ).toBe(
      `Hook: https://mini.tail-example.ts.net:9443/.well-known/ultra-bots/v1/hooks/scheduled-task%3Aabc-123/${WITHHELD}`,
    );

    // 16-hex task ID under tailnet prefix must still redact the final secret segment.
    expect(
      withoutWebhookUrlToken(
        "https://mini.tail-example.ts.net:9443/.well-known/ultra-bots/v1/hooks/0123456789abcdef/secretToken_99-xyz?source=gh",
      ),
    ).toBe(
      `https://mini.tail-example.ts.net:9443/.well-known/ultra-bots/v1/hooks/0123456789abcdef/${WITHHELD}?source=gh`,
    );

    // Bare /v1/hooks/<encoded-id>/<secret> path without host or prefix.
    expect(withoutWebhookUrlToken("POST /v1/hooks/task%2Fencoded%3A1/tok_secret%2B1 failed.")).toBe(
      `POST /v1/hooks/task%2Fencoded%3A1/${WITHHELD} failed.`,
    );
  });

  it("preserves redaction for T3 Connect relay and local /api/hooks URLs without corrupting other paths", () => {
    expect(
      withoutWebhookUrlToken(
        "Relay https://relay.example/v1/hooks/0123456789abcdef/task%3A1/relayTok_123 and local /api/hooks/task%3A2/localTok_456.",
      ),
    ).toBe(
      `Relay https://relay.example/v1/hooks/0123456789abcdef/task%3A1/${WITHHELD} and local /api/hooks/task%3A2/${WITHHELD}.`,
    );

    expect(withoutWebhookUrlToken("https://example.com/v1/users/123/profile")).toBe(
      "https://example.com/v1/users/123/profile",
    );
  });
});
