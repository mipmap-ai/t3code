export const WITHHELD = "[withheld]";
// Redacts the secret token segment on local (/api/hooks/<id>/<token>), T3 Connect relay
// (/v1/hooks/<16-hex>/<id>/<token>), and Tailscale/cloud gateway
// (/.well-known/ultra-bots/v1/hooks/<id>/<token> or /v1/hooks/<id>/<token>) URLs.
const WEBHOOK_URL_TOKEN =
  /(\/(?:(?:(?:\.well-known\/ultra-bots\/)?v1\/hooks(?:\/[0-9a-f]{16})?)|api\/hooks)\/[^/\s"'\\?#]+\/)[A-Za-z0-9_%-]+/g;

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Matches the URL as the server prints it, not an escaped or split one.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
