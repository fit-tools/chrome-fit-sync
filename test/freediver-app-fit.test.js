import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { isFreediverAppFit } from "../src/lib/freediver-app-fit.js";

// Copied from cloud-api apps/api/tests/e2e/support/fixtures: a Freediver Garmin app session
// recorded on a Descent G2, and a Garmin-native apnea dive from the same kind of watch.
const fixture = (name) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

test("a Freediver Garmin app session is recognised", () => {
  assert.equal(isFreediverAppFit(fixture("freediver-app-2dives.fit")), true);
});

test("a Garmin-native freedive is not an app session", () => {
  // It has a real depth profile and no developer fields at all: the depth path's file.
  assert.equal(isFreediverAppFit(fixture("garmin-apnea-3fim.fit")), false);
});

test("anything that is not a FIT file is refused, never thrown", () => {
  assert.equal(isFreediverAppFit(new Uint8Array(0)), false);
  assert.equal(isFreediverAppFit(new TextEncoder().encode("PK\x03\x04 not a fit")), false);
  assert.equal(isFreediverAppFit(new Uint8Array(64)), false);
});

/** A minimal FIT: header, then the given messages, no CRC (the reader does not check it). */
function fitWith(messages) {
  const body = messages.flat();
  const header = [14, 0x20, 0, 0, ...u32(body.length), 0x2e, 0x46, 0x49, 0x54, 0, 0];
  return new Uint8Array([...header, ...body]);
}
const u16 = (n) => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const str = (s, size) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...bytes, ...new Array(size - bytes.length).fill(0)];
};

// Local type 0 = field_description (206): developer_data_index (0), field_definition_number (1),
// field_name (3, 16 bytes), native_mesg_num (14).
const DESCRIPTION_DEFINITION = [
  0x40, 0, 0, ...u16(206), 4,
  0, 1, 2,
  1, 1, 2,
  3, 16, 7,
  14, 2, 0x84,
];
const describe = (devIndex, fieldNum, name, nativeMesg) => [
  0x00, devIndex, fieldNum, ...str(name, 16), ...u16(nativeMesg),
];

test("pressure and dive must be described by the same developer, on the record message", () => {
  assert.equal(
    isFreediverAppFit(
      fitWith([DESCRIPTION_DEFINITION, describe(0, 1, "pressure", 20), describe(0, 2, "dive", 20)]),
    ),
    true,
  );
  // Two different Connect IQ apps, one writing each name: not the Freediver app.
  assert.equal(
    isFreediverAppFit(
      fitWith([DESCRIPTION_DEFINITION, describe(0, 1, "pressure", 20), describe(1, 2, "dive", 20)]),
    ),
    false,
  );
  // The right names on the session message instead of the record message.
  assert.equal(
    isFreediverAppFit(
      fitWith([DESCRIPTION_DEFINITION, describe(0, 1, "pressure", 18), describe(0, 2, "dive", 18)]),
    ),
    false,
  );
  // Only one of the two names.
  assert.equal(
    isFreediverAppFit(fitWith([DESCRIPTION_DEFINITION, describe(0, 1, "pressure", 20)])),
    false,
  );
});
