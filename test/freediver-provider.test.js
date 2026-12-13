import assert from "node:assert/strict";
import test from "node:test";

import { freediverProvider } from "../src/providers/freediver.js";
import { config } from "../src/config.js";
import { ProviderError } from "../src/lib/errors.js";

const base = config.providers.freediver.apiBase;
const TOKEN = "A".repeat(43);

function mockFetch(respond) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = respond(url, init);
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}

test("begin starts a device link and returns its poll token", async () => {
  const calls = mockFetch(() => ({
    body: {
      data: {
        link_code: "123456",
        link_code_expiry_date: "2026-12-13T18:30:00.000Z",
        redirect_url: "https://app.example/device/123456",
        poll_token: TOKEN,
      },
      error: null,
    },
  }));

  const pairing = await freediverProvider.auth.begin("Fit Sync (Chrome)");

  assert.equal(calls[0].url, `${base}/connections/device-link`);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    device_name: "Fit Sync (Chrome)",
    integration_type: "fit_sync_extension",
  });
  assert.deepEqual(pairing, {
    linkCode: "123456",
    pollToken: TOKEN,
    expiresAt: Date.parse("2026-12-13T18:30:00.000Z"),
    redirectUrl: "https://app.example/device/123456",
  });
});

test("begin refuses a response without a poll token", async () => {
  mockFetch(() => ({
    body: { data: { link_code: "123456", link_code_expiry_date: "2026-12-13T18:30:00Z" } },
  }));
  await assert.rejects(freediverProvider.auth.begin("x"), ProviderError);
});

test("poll sends the token in X-Link-Poll-Token, never the code in the URL", async () => {
  const calls = mockFetch(() => ({
    body: { data: { api_key: null, api_key_expiry_date: null, device_name: "Fit Sync (Chrome)" } },
  }));

  assert.equal(await freediverProvider.auth.poll(TOKEN), null);
  assert.equal(calls[0].url, `${base}/connections/device-link/api-key`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["X-Link-Poll-Token"], TOKEN);
  assert.equal(calls[0].init.headers["x-api-key"], undefined);
});

test("poll returns the key once it is claimed", async () => {
  mockFetch(() => ({
    body: {
      data: {
        api_key: "k".repeat(256),
        api_key_expiry_date: "2027-12-13T18:00:00.000Z",
        device_name: "Fit Sync (Chrome)",
      },
    },
  }));

  assert.deepEqual(await freediverProvider.auth.poll(TOKEN), {
    apiKey: "k".repeat(256),
    expiresAt: Date.parse("2027-12-13T18:00:00.000Z"),
    deviceName: "Fit Sync (Chrome)",
  });
});

test("poll surfaces a 404 (delivered, expired or bad token) as a ProviderError", async () => {
  mockFetch(() => ({ status: 404, body: { data: null, error: "Not found" } }));
  await assert.rejects(freediverProvider.auth.poll(TOKEN), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 404);
    return true;
  });
});
