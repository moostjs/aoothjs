import { passkeyInvalid } from "./refusal";

/** What {@link readCbor} gives back. A byte string is a view of the input. */
export type CborValue =
  | number
  | string
  | boolean
  | null
  | Buffer
  | CborValue[]
  | Map<number | string, CborValue>;

/** Lists and maps inside each other; the deepest real one (a "compound" attestation) has 5. */
const MAX_DEPTH = 8;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Read one CBOR item of `bytes` at `start`; `end` is the offset after it.
 *
 * Knows what WebAuthn uses: integers, byte strings, texts, lists, maps with
 * integer or text keys, `true`, `false` and `null`. Everything else (indefinite
 * lengths, tags, floats, a key twice, an integer beyond
 * `Number.MAX_SAFE_INTEGER`, nesting deeper than 8) throws `PASSKEY_INVALID`,
 * as does input that ends early. A length that could be written shorter is
 * read: nothing here compares encodings.
 */
export function readCbor(bytes: Buffer, start = 0): { value: CborValue; end: number } {
  let at = start;

  function take(length: number): Buffer {
    if (length > bytes.length - at) throw passkeyInvalid("format");
    return bytes.subarray(at, (at += length));
  }

  /** The number of an item's head: its value, or its length. */
  function argument(info: number): number {
    if (info < 24) return info;
    if (info === 24) return take(1)[0];
    if (info === 25) return take(2).readUInt16BE();
    if (info === 26) return take(4).readUInt32BE();
    if (info === 27) {
      const value = Number(take(8).readBigUInt64BE());
      if (Number.isSafeInteger(value)) return value;
    }
    throw passkeyInvalid("format");
  }

  function item(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw passkeyInvalid("format");
    const [byte] = take(1);
    if (byte === 0xf4 || byte === 0xf5) return byte === 0xf5;
    if (byte === 0xf6) return null;
    const count = argument(byte & 0x1f);
    switch (byte >> 5) {
      case 0:
        return count;
      case 1:
        return -1 - count;
      case 2:
        return take(count);
      case 3:
        return decodeUtf8(take(count));
      case 4: {
        // Every item takes a byte: a false count ends with the input.
        const list: CborValue[] = [];
        for (let i = 0; i < count; i++) list.push(item(depth + 1));
        return list;
      }
      case 5: {
        const map = new Map<number | string, CborValue>();
        for (let i = 0; i < count; i++) {
          const key = item(depth + 1);
          if ((typeof key !== "number" && typeof key !== "string") || map.has(key)) {
            throw passkeyInvalid("format");
          }
          map.set(key, item(depth + 1));
        }
        return map;
      }
      default:
        throw passkeyInvalid("format");
    }
  }

  return { value: item(0), end: at };
}

/** The one CBOR item that `bytes` consists of: nothing may follow it. */
export function decodeCbor(bytes: Buffer): CborValue {
  const { value, end } = readCbor(bytes);
  if (end !== bytes.length) throw passkeyInvalid("format");
  return value;
}

/** `bytes` as text; `PASSKEY_INVALID` when they are not UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw passkeyInvalid("format");
  }
}
