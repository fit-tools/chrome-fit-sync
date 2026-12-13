/**
 * Recognises a FIT written by the Freediver Garmin app (freediver-garmin, Connect IQ).
 *
 * Same rule as the API (cloud-api dive-import spec, "Freediver app files" → Recognition,
 * `isFreediverAppFit`): a file is an app file iff one developer data index describes both a
 * `pressure` and a `dive` field on the record message. Not by the activity name, which the
 * athlete can rename in Garmin Connect, and not by developer_data_id.application_id, which
 * shipped files leave all-zero. Production, beta and staging builds all write the same names.
 *
 * Only the header and the field_description messages (global 206) are read; every other
 * message is skipped by size. No dependencies, so it runs in the service worker.
 */

const FIELD_DESCRIPTION_MESG = 206;
const RECORD_MESG = 20;
// field_description field numbers (FIT profile).
const FD_DEVELOPER_DATA_INDEX = 0;
const FD_FIELD_NAME = 3;
const FD_NATIVE_MESG_NUM = 14;

/**
 * @param {Uint8Array} bytes the whole FIT file
 * @returns {boolean} true when the Freediver app wrote it; false for any other or unreadable file
 */
export function isFreediverAppFit(bytes) {
  try {
    return recordFieldsByDeveloper(bytes).some(
      (names) => names.has("pressure") && names.has("dive"),
    );
  } catch {
    return false;
  }
}

/** Developer field names described for the record message, grouped by developer data index. */
function recordFieldsByDeveloper(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = bytes[0];
  if (headerSize !== 12 && headerSize !== 14) throw new Error("not a FIT header");
  if (String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== ".FIT") {
    throw new Error("not a FIT file");
  }
  const dataSize = view.getUint32(4, true);
  const end = Math.min(headerSize + dataSize, bytes.length);

  /** local message type → { global, littleEndian, fields: [{num, size}], devSize } */
  const definitions = new Map();
  /** developer data index → Set of field names on the record message */
  const byDeveloper = new Map();
  let offset = headerSize;

  while (offset < end) {
    const header = bytes[offset++];

    if (header & 0x80) {
      // Compressed timestamp header: a data message of local type bits 5–6.
      const definition = definitions.get((header >> 5) & 0x03);
      if (!definition) throw new Error("data before definition");
      offset += definition.size;
      continue;
    }

    const local = header & 0x0f;
    if (header & 0x40) {
      // Definition message.
      const littleEndian = bytes[offset + 1] === 0;
      const global = view.getUint16(offset + 2, littleEndian);
      const fieldCount = bytes[offset + 4];
      offset += 5;
      const fields = [];
      let size = 0;
      for (let i = 0; i < fieldCount; i++) {
        const field = { num: bytes[offset], size: bytes[offset + 1] };
        fields.push(field);
        size += field.size;
        offset += 3;
      }
      if (header & 0x20) {
        const devCount = bytes[offset++];
        for (let i = 0; i < devCount; i++) {
          size += bytes[offset + 1];
          offset += 3;
        }
      }
      definitions.set(local, { global, littleEndian, fields, size });
      continue;
    }

    const definition = definitions.get(local);
    if (!definition) throw new Error("data before definition");
    if (definition.global === FIELD_DESCRIPTION_MESG) {
      readFieldDescription(bytes, view, offset, definition, byDeveloper);
    }
    offset += definition.size;
  }

  return [...byDeveloper.values()];
}

function readFieldDescription(bytes, view, start, definition, byDeveloper) {
  let developerIndex = null;
  let name = null;
  let nativeMesg = null;
  let at = start;
  for (const { num, size } of definition.fields) {
    if (num === FD_DEVELOPER_DATA_INDEX && size >= 1) developerIndex = bytes[at];
    else if (num === FD_FIELD_NAME) name = readString(bytes, at, size);
    else if (num === FD_NATIVE_MESG_NUM && size >= 2) {
      nativeMesg = view.getUint16(at, definition.littleEndian);
    }
    at += size;
  }
  if (developerIndex === null || !name || nativeMesg !== RECORD_MESG) return;
  if (!byDeveloper.has(developerIndex)) byDeveloper.set(developerIndex, new Set());
  byDeveloper.get(developerIndex).add(name);
}

/** FIT strings are UTF-8, null-terminated within their fixed size. */
function readString(bytes, start, size) {
  let stop = start;
  while (stop < start + size && bytes[stop] !== 0) stop++;
  return new TextDecoder().decode(bytes.subarray(start, stop)).trim();
}
