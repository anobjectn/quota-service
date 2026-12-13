// Antigravity stores step usage and generation labels in protobuf blobs.
// Decode only the requested fields. Skip nested payloads (including prompts)
// by length and discard truncated or unsupported messages.
type Fields = Map<number, number | Uint8Array>;

export function fields(bytes: Uint8Array | undefined, wanted: number[]): Fields {
  const result: Fields = new Map();
  if (!bytes) return result;
  let offset = 0;
  function integer(): number {
    let value = 0;
    for (let i = 0; i < 10; i++) {
      const byte = bytes?.[offset++];
      if (byte === undefined) break;
      value += (byte & 127) * 2 ** (7 * i);
      if (byte < 128) return value;
    }
    throw Error("Invalid varint");
  }
  try {
    while (offset < bytes.length) {
      const tag = integer();
      const key = Math.floor(tag / 8);
      if (key < 1 || key > 536_870_911) return new Map();
      switch (tag % 8) {
        case 0: {
          const value = integer();
          if (wanted.includes(key) && Number.isSafeInteger(value)) result.set(key, value);
          break;
        }
        case 1: offset += 8; break;
        case 2: {
          const len = integer();
          if (wanted.includes(key)) result.set(key, bytes.subarray(offset, offset + len));
          offset += len;
          break;
        }
        case 5: offset += 4; break;
        default: return new Map();
      }
    }
  } catch { return new Map(); }
  return offset === bytes.length ? result : new Map();
}

export function blob(message: Fields, key: number) {
  const value = message.get(key);
  return value instanceof Uint8Array ? value : undefined;
}

export function count(message: Fields, key: number) {
  const value = message.get(key);
  return typeof value === "number" ? value : 0;
}

const decoder = new TextDecoder();
export function label(message: Fields, key: number) {
  const value = blob(message, key);
  return value && value.length <= 512 ? decoder.decode(value).trim() : "";
}
