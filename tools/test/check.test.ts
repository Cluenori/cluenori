import { BunServices } from "@effect/platform-bun"
import { assert, describe, it } from "@effect/vitest"
import { Console, Effect, FileSystem, Path, Result, Schema } from "effect"
import { Command } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import { check, CheckFailed } from "../src/check.ts"

// Use the committed outputs as independent fixtures: the check must compare them with what the
// current API generates, not accept fixtures computed by that same generator.
const generatedPaths = [
  "apps/worker/openapi.json",
  "apps/ios/CluenoriApp/Sources/CluenoriClient/CluenoriAPI.swift",
  "sdks/swift/openapi.json",
  "sdks/swift/Sources/CluenoriIngest/CluenoriIngestAPI.swift",
]

const workspace = Effect.fn("checkWorkspace")(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const repository = yield* path.fromFileUrl(new URL("../../", import.meta.url))
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.writeFileString(`${root}/package.json`, '{"private":true,"workspaces":["tools"]}')
  yield* fs.makeDirectory(`${root}/tools`)
  yield* fs.writeFileString(`${root}/tools/package.json`, '{"name":"@cluenori/tools","private":true}')
  for (const file of generatedPaths) {
    yield* fs.makeDirectory(path.dirname(`${root}/${file}`), { recursive: true })
    yield* fs.copyFile(path.join(repository, file), `${root}/${file}`)
  }
  // Markdown may discuss forbidden comments; ignored files must not count either.
  const forbidden = ["// @ts", "ignore\n"].join("-")
  yield* fs.writeFileString(`${root}/README.md`, forbidden)
  yield* fs.writeFileString(`${root}/.gitignore`, "ignored.ts\n")
  yield* fs.writeFileString(`${root}/ignored.ts`, forbidden)
  for (const args of [
    ["init", "--quiet"],
    ["add", "."],
  ]) {
    assert.strictEqual(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd: root })), 0)
  }
  const rootedFs: FileSystem.FileSystem = {
    ...fs,
    exists: (file) => fs.exists(path.resolve(root, file)),
    readFileString: (file, encoding) => fs.readFileString(path.resolve(root, file), encoding),
    readLink: (file) => fs.readLink(path.resolve(root, file)),
    stat: (file) => fs.stat(path.resolve(root, file)),
    readDirectory: (file) => fs.readDirectory(path.resolve(root, file)),
  }
  const rootedSpawner = ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setCwd(command, root)))
  const run = Effect.fn("runCheck")(function* () {
    const output: Array<unknown> = []
    const errors: Array<unknown> = []
    const result = yield* Command.runWith(check, { version: "test", renderErrors: false })([]).pipe(
      Effect.provideService(FileSystem.FileSystem, rootedFs),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rootedSpawner),
      Effect.provideService(Console.Console, {
        ...console,
        log: (value) => output.push(value),
        error: (value) => errors.push(value),
      }),
      Effect.result,
    )
    return {
      result,
      output: yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(output),
      errors: yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(errors),
    }
  })
  return { root, repository, run }
})

describe("check command", () => {
  it.effect("accepts current generated files and rejects each stale or missing output", () =>
    Effect.gen(function* () {
      const { root, repository, run } = yield* workspace()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const clean = yield* run()
      assert.isTrue(Result.isSuccess(clean.result))
      assert.deepStrictEqual(clean.errors, [])
      assert.strictEqual(clean.output.length, 1)
      for (const file of generatedPaths) {
        for (const missing of [false, true]) {
          if (missing) {
            yield* fs.remove(`${root}/${file}`)
          } else {
            yield* fs.writeFileString(`${root}/${file}`, "stale generated output\n")
          }
          const answer = yield* run()
          assert.isTrue(Result.isFailure(answer.result))
          if (Result.isFailure(answer.result)) {
            assert.instanceOf(answer.result.failure, CheckFailed)
            if (Schema.is(CheckFailed)(answer.result.failure)) {
              assert.strictEqual(answer.result.failure.problems, 1)
            }
          }
          assert.deepStrictEqual(answer.output, [])
          assert.strictEqual(answer.errors.length, 2)
          assert.include(answer.errors[0], file)
          assert.include(answer.errors[0], "bun run generate")
          yield* fs.copyFile(path.join(repository, file), `${root}/${file}`)
        }
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.effect("counts dependency violations, tracked and untracked suppressions, and stale outputs together", () =>
    Effect.gen(function* () {
      const { root, run } = yield* workspace()
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* fs.writeFileString(`${root}/tools/package.json`, '{"name":"wrong-name","private":true}')
      yield* fs.writeFileString(`${root}/tracked.ts`, ["// @ts", "ignore\n"].join("-"))
      assert.strictEqual(yield* spawner.exitCode(ChildProcess.make("git", ["add", "tracked.ts"], { cwd: root })), 0)
      yield* fs.writeFileString(`${root}/untracked.ts`, ["// eslint", "disable-next-line\n"].join("-"))
      yield* fs.writeFileString(`${root}/apps/worker/openapi.json`, "stale\n")
      const answer = yield* run()
      assert.isTrue(Result.isFailure(answer.result))
      if (Result.isFailure(answer.result)) {
        assert.instanceOf(answer.result.failure, CheckFailed)
        if (Schema.is(CheckFailed)(answer.result.failure)) {
          assert.strictEqual(answer.result.failure.problems, 4)
        }
      }
      assert.deepStrictEqual(answer.output, [])
      assert.strictEqual(answer.errors.length, 5)
      for (const prefix of ["tools:", "tracked.ts:1:", "untracked.ts:1:", "apps/worker/openapi.json:"]) {
        assert.isTrue(answer.errors.some((line) => line.startsWith(prefix)))
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
