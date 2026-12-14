const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveMiniAppUrl } = require("../lib/mini-app-url");

test("uses a configured HTTPS Mini App URL", () => {
  assert.deepEqual(
    resolveMiniAppUrl("https://game.example/app", "https://service.onrender.com", "https://fallback.example"),
    { url: "https://game.example/app", invalidConfigured: false }
  );
});

test("falls back to the Render URL when the configured URL is invalid", () => {
  assert.deepEqual(
    resolveMiniAppUrl("not-a-url", "https://service.onrender.com", "https://fallback.example"),
    { url: "https://service.onrender.com/", invalidConfigured: true }
  );
});

test("falls back to the default HTTPS URL when no configured or Render URL is valid", () => {
  assert.deepEqual(
    resolveMiniAppUrl("http://insecure.example", "bad-render-url", "https://fallback.example"),
    { url: "https://fallback.example/", invalidConfigured: true }
  );
});
