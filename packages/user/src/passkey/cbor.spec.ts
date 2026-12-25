import { describe, expect, it } from "vite-plus/test";

import { UserAuthError } from "../errors";
import { cbor, seeded } from "./__test__/authenticator";
import { decodeCbor, readCbor } from "./cbor";

const hex = (text: string) => Buffer.from(text.replaceAll(" ", ""), "hex");
const refused = (text: string) =>
  expect(() => decodeCbor(hex(text))).toThrow(
    expect.objectContaining({ type: "PASSKEY_INVALID", details: { reason: "format" } }),
  );

describe("decodeCbor", () => {
  it.each<[string, unknown]>([
    ["00", 0],
    ["17", 23],
    ["18 18", 24],
    ["19 03e8", 1000],
    ["1a 000f4240", 1_000_000],
    ["1b 001fffffffffffff", Number.MAX_SAFE_INTEGER],
    ["20", -1],
    ["39 0100", -257],
    ["f4", false],
    ["f5", true],
    ["f6", null],
    ["60", ""],
    ["63 e6b0b4", "水"],
    ["82 01 82 02 03", [1, [2, 3]]],
    ["a0", new Map()],
    [
      "a2 01 02 61 61 80",
      new Map<unknown, unknown>([
        [1, 2],
        ["a", []],
      ]),
    ],
  ])("reads %s", (text, value) => {
    expect(decodeCbor(hex(text))).toEqual(value);
  });

  it("reads byte strings, and says where an item in the middle ends", () => {
    expect(decodeCbor(hex("43 010203"))).toEqual(hex("010203"));
    expect(readCbor(hex("ff 41 aa ff"), 1)).toEqual({ value: hex("aa"), end: 3 });
  });

  it.each([
    ["nothing", ""],
    ["bytes after the item", "00 00"],
    ["a cut length", "19 03"],
    ["a cut byte string", "43 0102"],
    ["a byte string longer than any input", "5b 0000ffffffffffff 00"],
    ["a cut array", "82 01"],
    ["an array of 2^32 items", "9a ffffffff"],
    ["a cut map", "a1 01"],
    ["a number beyond the safe integers", "1b 0020000000000000"],
    ["an indefinite byte string", "5f 41 00 ff"],
    ["an indefinite text", "7f 61 61 ff"],
    ["an indefinite array", "9f 01 ff"],
    ["an indefinite map", "bf 01 02 ff"],
    ["a lone break", "ff"],
    ["reserved lengths", "1c"],
    ["a key twice", "a2 01 02 01 03"],
    ["a key that is a list", "a1 80 01"],
    ["a key that is a byte string", "a1 41 00 01"],
    ["a text that is not UTF-8", "61 ff"],
    ["a tag", "c0 00"],
    ["undefined", "f7"],
    ["another simple value", "f8 20"],
    ["a half float", "f9 3c00"],
    ["a float", "fb 3ff0000000000000"],
  ])("refuses %s", (_name, text) => {
    refused(text);
  });

  it("refuses nesting that is too deep, without a stack overflow", () => {
    expect(decodeCbor(hex("81".repeat(8) + "00"))).toBeDefined();
    refused("81".repeat(9) + "00");
    refused("81".repeat(100_000) + "00");
  });

  // WHY: whatever the bytes, the caller sees the coded error, never a RangeError of a Buffer.
  it("random and damaged input gives a value or the coded error, nothing else", () => {
    const random = seeded(20261225);
    const good = cbor(
      new Map<any, any>([
        ["fmt", "packed"],
        [
          "attStmt",
          new Map<any, any>([
            ["alg", -7],
            ["x5c", [Buffer.alloc(300, 1)]],
          ]),
        ],
        ["authData", Buffer.alloc(200, 7)],
      ]),
    );
    let read = 0;
    for (let i = 0; i < 60_000; i++) {
      let bytes: Buffer;
      if (i % 2) {
        bytes = Buffer.from(Array.from({ length: random(24) }, () => random(256)));
      } else {
        bytes = Buffer.from(good.subarray(0, random(4) ? good.length : random(good.length)));
        for (let n = random(3) + 1; n > 0 && bytes.length; n--) {
          bytes[random(bytes.length)] = random(256);
        }
      }
      try {
        decodeCbor(bytes);
        read++;
      } catch (error) {
        if (!(error instanceof UserAuthError) || error.type !== "PASSKEY_INVALID") throw error;
      }
    }
    expect(read).toBeGreaterThan(100);
  });
});
