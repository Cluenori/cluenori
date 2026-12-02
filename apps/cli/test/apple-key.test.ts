import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect"

import { AppleId, appleKeyOf } from "../src/apple-key.ts"

// Deliberately made-up base64: this tests the PEM envelope, not Web Crypto's key validation.
const pem = "-----BEGIN PRIVATE KEY-----\n  dGVz\ndA+/==\n-----END PRIVATE KEY-----\n"
const file = "keys/AuthKey_A1B2C3D4E5.p8"
const files = (text: string) =>
  Layer.mergeAll(Path.layer, FileSystem.layerNoop({ readFileString: () => Effect.succeed(text) }))

describe("Apple key files", () => {
  it.effect("accepts only a whole ten-character ID made of capital letters and digits", () =>
    Effect.gen(function* () {
      for (const id of ["A1B2C3D4E5", "0123456789", "ABCDEFGHIJ"]) {
        assert.strictEqual(yield* Schema.decodeEffect(AppleId)(id), id)
      }
      for (const id of [
        "",
        "A",
        "A1B2C3D4E",
        "A1B2C3D4E56",
        "!A1B2C3D4E5",
        "A1B2C3D4E5!",
        "a1B2C3D4E5",
        "!!!!!!!!!!",
      ]) {
        const refused = yield* Schema.decodeEffect(AppleId)(id).pipe(Effect.flip)
        assert.strictEqual(refused._tag, "SchemaError")
      }
    }),
  )

  it.effect("takes the ID from the basename unless overridden, and removes PEM whitespace", () =>
    Effect.gen(function* () {
      for (const text of [pem, ` \n${pem}\t `, pem.replaceAll("\n", "\r\n")]) {
        for (const [name, keyId, expected] of [
          [file, Option.none(), "A1B2C3D4E5"],
          [file, Option.some("Z9Y8X7W6V5"), "Z9Y8X7W6V5"],
          ["keys/custom.p8", Option.some("Z9Y8X7W6V5"), "Z9Y8X7W6V5"],
        ] as const) {
          const key = yield* appleKeyOf(name, keyId).pipe(Effect.provide(files(text)))
          assert.deepStrictEqual(key, { id: expected, key: "dGVzdA+/==" })
        }
      }
    }),
  )

  it.effect("refuses ambiguous filenames, invalid explicit IDs, and anything but a whole PEM private key", () =>
    Effect.gen(function* () {
      for (const name of [
        "key.p8",
        "prefixAuthKey_A1B2C3D4E5.p8",
        "AuthKey_A1B2C3D4E5.p8.backup",
        "AuthKey_A1B2C3D4E.p8",
        "AuthKey_a1B2C3D4E5.p8",
        "AuthKey_A1B2C3D4E5Xp8",
      ]) {
        const refused = yield* appleKeyOf(name, Option.none()).pipe(Effect.flip, Effect.provide(files(pem)))
        assert.include(refused.message, "--key-id")
      }
      for (const id of ["", "a1B2C3D4E5", "A1B2C3D4E56"]) {
        const refused = yield* appleKeyOf(file, Option.some(id)).pipe(Effect.flip, Effect.provide(files(pem)))
        assert.strictEqual(refused._tag, "Refused")
      }
      for (const text of [
        "",
        `unexpected\n${pem}`,
        `${pem}unexpected`,
        `${pem.trim()}unexpected`,
        pem.replaceAll("PRIVATE KEY", "PUBLIC KEY"),
        "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----",
        pem.replace("dGVz", "!invalid!"),
        pem.replace("KEY-----\n  ", "KEY-----"),
        pem.replace("==\n-----END", "==-----END"),
      ]) {
        const refused = yield* appleKeyOf(file, Option.none()).pipe(Effect.flip, Effect.provide(files(text)))
        assert.include(refused.message, "no private key in PEM")
      }
      const unreadable = yield* appleKeyOf(file, Option.none()).pipe(
        Effect.flip,
        Effect.provide(Layer.mergeAll(Path.layer, FileSystem.layerNoop({}))),
      )
      assert.strictEqual(unreadable.message, `Couldn't read ${file}.`)
    }),
  )
})
