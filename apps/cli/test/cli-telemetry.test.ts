import { assert, describe, it } from "@effect/vitest"

import { commandOf } from "../src/cli-telemetry.ts"
import { cluenori } from "../src/cluenori.ts"

describe("CLI telemetry", () => {
  it("names only commands, stopping at arguments even when they name other commands", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<string>]> = [
      [[], []],
      [["--help"], []],
      [["not-a-command", "project", "create"], []],
      [["project", "--help"], ["project"]],
      [
        ["--local", "project", "--help", "create", "folio", "--name", "Private project"],
        ["project", "create"],
      ],
      [["project", "unknown-project", "create"], ["project"]],
      [["operations", "folio", "project", "create"], ["operations"]],
      [
        ["component", "sdk-keys", "folio", "notes-api", "--rotate"],
        ["component", "sdk-keys"],
      ],
    ]
    for (const [args, expected] of cases) {
      assert.deepStrictEqual(commandOf(cluenori, args), expected)
    }
  })
})
