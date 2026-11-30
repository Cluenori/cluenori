import type { ComponentKey } from "@cluenori/foundation"
import {
  ComponentKey as ComponentKeySchema,
  EnvironmentKey,
  InstallationId,
  Period,
  ReleaseVersion,
  SessionId,
} from "@cluenori/foundation"
import { SdkKey } from "@cluenori/projects"
import type { AppHealth, AppSignal } from "@cluenori/signals"
import { AppSignalId, AppSignals } from "@cluenori/signals"
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { analyticsModule, compareHealth, healthVerdictOf } from "../src/index.ts"
import { inProject } from "./in-object.ts"

// Thursday 2026-10-22, noon UTC.
const now = 1792670400000
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const ios: ComponentKey = ComponentKeySchema.make("notes-ios")
const key = SdkKey.make("cluenori-sdk.notes.notes-ios.R2d2C3poBb8Wq0Lk5Xz7Aa")

const uuidAt = (millis: number, n: number) => {
  const time = millis.toString(16).padStart(12, "0")
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}`
}

/**
 * One release's batch: `sessions` sessions and `launches` cold launches of `launchMs` each, spread
 * from `from` to `to`, and a MetricKit report with `crashes` crashes of it.
 */
const releaseBatch = (
  release: string,
  installation: number,
  shape: {
    readonly from: number
    readonly to: number
    readonly sessions: number
    readonly launches: number
    readonly launchMs: number
    readonly crashes: number
  },
) => {
  const [version, build] = release.split("+")
  const step = (count: number) => (shape.to - shape.from) / Math.max(1, count - 1)
  const signals: Array<AppSignal> = []
  for (let n = 0; n < shape.sessions; n += 1) {
    const at = Math.round(shape.from + n * step(shape.sessions))
    signals.push({
      _tag: "session.started",
      id: AppSignalId.make(uuidAt(at, n)),
      at: DateTime.makeUnsafe(at),
      session: SessionId.make(uuidAt(at, 10_000 + n)),
    })
  }
  for (let n = 0; n < shape.launches; n += 1) {
    const at = Math.round(shape.from + n * step(shape.launches))
    signals.push({
      _tag: "app.launched",
      id: AppSignalId.make(uuidAt(at, 20_000 + n)),
      at: DateTime.makeUnsafe(at),
      session: SessionId.make(uuidAt(at, 10_000 + n)),
      start: "cold",
      prewarmed: false,
      firstFrameMs: shape.launchMs,
    })
  }
  signals.push({
    _tag: "metrickit",
    id: AppSignalId.make(uuidAt(shape.to, 30_000)),
    at: DateTime.makeUnsafe(shape.to),
    report: "diagnostics",
    payload: {
      appVersion: version,
      metaData: { appBuildVersion: build },
      crashDiagnostics: Array.from({ length: shape.crashes }, () => ({
        diagnosticMetaData: { appVersion: version, appBuildVersion: build, signal: 11 },
      })),
    },
  })
  return {
    installation: InstallationId.make(uuidAt(now - 400 * day, installation)),
    environment: EnvironmentKey.make("production"),
    release: ReleaseVersion.make(release),
    device: {
      model: "iPhone17,2",
      platform: "iOS" as const,
      osVersion: "27.2",
      locale: "en-US",
      timeZone: "Europe/Warsaw",
    },
    sdk: { name: "cluenori-swift", version: "0.1.0" },
    sentAt: DateTime.makeUnsafe(now),
    signals,
  }
}

const lastWeek = new Period({ from: DateTime.makeUnsafe(now - 7 * day), to: DateTime.makeUnsafe(now + minute) })

describe("app health", () => {
  it.effect("compares each release with the one before it: slower launches and more crashes are worse", () =>
    inProject(
      "health-verdicts",
      now,
      Effect.gen(function* () {
        const apps = yield* AppSignals
        const sender = { component: ios, key }
        yield* apps.record(
          sender,
          releaseBatch("0.2.0+10", 1, {
            from: now - 3 * day,
            to: now - day - hour,
            sessions: 250,
            launches: 60,
            launchMs: 800,
            crashes: 1,
          }),
        )
        yield* apps.record(
          sender,
          releaseBatch("0.3.0+20", 2, {
            from: now - day,
            to: now - 2 * hour,
            sessions: 250,
            launches: 60,
            launchMs: 1400,
            crashes: 8,
          }),
        )
        yield* apps.record(
          sender,
          releaseBatch("0.3.1+21", 3, {
            from: now - 90 * minute,
            to: now - 10 * minute,
            sessions: 250,
            launches: 60,
            launchMs: 700,
            crashes: 0,
          }),
        )
        yield* apps.record(
          sender,
          releaseBatch("0.4.0+30", 4, {
            from: now - 20 * minute,
            to: now - 5 * minute,
            sessions: 250,
            launches: 60,
            launchMs: 700,
            crashes: 0,
          }),
        )

        const { releases } = yield* analyticsModule.queries.appHealth.run({ period: lastWeek })
        assert.deepStrictEqual<unknown>(
          releases.map((row) => [row.release.release, row.release.previous, row.verdict, row.worse, row.better]),
          [
            ["0.4.0+30", "0.3.1+21", "tooEarly", [], []],
            ["0.3.1+21", "0.3.0+20", "better", [], ["coldLaunch", "crashes"]],
            ["0.3.0+20", "0.2.0+10", "worse", ["coldLaunch", "crashes"], []],
            ["0.2.0+10", undefined, "first", [], []],
          ],
        )
        const worse = releases[2]
        assert.strictEqual(worse?.crashesPerThousand, 32)
        assert.strictEqual(worse?.previousCrashesPerThousand, 4)
        assert.strictEqual(worse?.hangsPerThousand, 0)
        assert.strictEqual(worse?.previousHangsPerThousand, 0)
        assert.strictEqual(worse?.health.cold?.launches, 60)
        assert.closeTo(worse?.health.cold?.firstFrameP95Ms ?? 0, 1400, 28)
        assert.closeTo(worse?.previousHealth?.cold?.firstFrameP95Ms ?? 0, 800, 16)
      }),
    ),
  )

  it.effect("omits unknown rates when diagnostics or sessions are missing, including the previous release's", () =>
    inProject(
      "health-unknown-rates",
      now,
      Effect.gen(function* () {
        const apps = yield* AppSignals
        for (const [release, installation, daysAgo, sessions, crashes, reported] of [
          ["0.1.0+1", 1, 3, 2, 0, false],
          ["0.2.0+2", 2, 2, 0, 3, true],
          ["0.3.0+3", 3, 1, 250, 5, true],
        ] as const) {
          const batch = releaseBatch(release, installation, {
            from: now - daysAgo * day,
            to: now - daysAgo * day + 2 * hour,
            sessions,
            launches: 0,
            launchMs: 0,
            crashes,
          })
          yield* apps.record(
            { component: ios, key },
            {
              ...batch,
              signals: reported ? batch.signals : batch.signals.filter((signal) => signal._tag !== "metrickit"),
            },
          )
        }
        const { releases } = yield* analyticsModule.queries.appHealth.run({ period: lastWeek })
        assert.deepStrictEqual<unknown>(
          releases.map(({ release, health: _health, previousHealth: _previousHealth, ...comparison }) => [
            release.release,
            comparison,
          ]),
          [
            ["0.3.0+3", { verdict: "tooEarly", worse: [], better: [], crashesPerThousand: 20, hangsPerThousand: 0 }],
            ["0.2.0+2", { verdict: "unmeasured", worse: [], better: [] }],
            ["0.1.0+1", { verdict: "first", worse: [], better: [] }],
          ],
        )
      }),
    ),
  )
})

const health = (overrides: Partial<AppHealth>): AppHealth => ({
  sessions: 300,
  people: 50,
  prewarmed: 0,
  ...overrides,
})
const memory = (peakMegabytes: number, samples = 60) => ({
  samples,
  peakP95Bytes: peakMegabytes * 1_000_000,
  footprintP95Bytes: peakMegabytes * 800_000,
})

const launch = (launches: number, firstFrameP95Ms: number) => ({
  launches,
  firstFrameP50Ms: firstFrameP95Ms / 2,
  firstFrameP95Ms,
})

describe("health rules", () => {
  it("compares each launch kind only once both releases have 50 launches", () => {
    for (const kind of ["cold", "warm"] as const) {
      const measure = kind === "cold" ? "coldLaunch" : "warmLaunch"
      for (const [current, previous, compared, moved] of [
        [undefined, launch(50, 200), 0, false],
        [launch(50, 300), undefined, 0, false],
        [launch(49, 300), launch(50, 200), 0, false],
        [launch(50, 300), launch(49, 200), 0, false],
        [launch(50, 300), launch(50, 200), 1, true],
        [launch(50, 299), launch(50, 200), 1, false],
      ] as const) {
        const currentHealth = health(current === undefined ? {} : { [kind]: current })
        const before = health(previous === undefined ? {} : { [kind]: previous })
        assert.deepStrictEqual(compareHealth(currentHealth, before), {
          worse: moved ? [measure] : [],
          better: [],
          compared,
        })
        assert.deepStrictEqual(compareHealth(before, currentHealth), {
          worse: [],
          better: moved ? [measure] : [],
          compared,
        })
      }
    }
  })

  it("compares peak memory in both directions with enough samples and both thresholds met", () => {
    for (const [current, previous, compared, moved] of [
      [undefined, memory(200), 0, false],
      [memory(250), undefined, 0, false],
      [memory(250, 49), memory(200), 0, false],
      [memory(250), memory(200, 49), 0, false],
      [memory(250, 50), memory(200, 50), 1, true],
      [memory(500), memory(400), 1, true], // Exactly 1.25 times, over 50 MB more.
      [memory(110), memory(60), 1, true], // Exactly 50 MB more, over 1.25 times.
      [memory(490), memory(400), 1, false], // Enough bytes, not enough proportionally.
      [memory(90), memory(60), 1, false], // Enough proportionally, not enough bytes.
    ] as const) {
      const currentHealth = health(current === undefined ? {} : { memory: current })
      const before = health(previous === undefined ? {} : { memory: previous })
      assert.deepStrictEqual(compareHealth(currentHealth, before), {
        worse: moved ? ["memory"] : [],
        better: [],
        compared,
      })
      assert.deepStrictEqual(compareHealth(before, currentHealth), {
        worse: [],
        better: moved ? ["memory"] : [],
        compared,
      })
    }
  })

  it("judges crashes and hangs by their rates, requiring all three thresholds in either direction", () => {
    for (const kind of ["crashes", "hangs"] as const) {
      for (const [count, sessions, before, beforeSessions, moved] of [
        [5, 1000, 2, 1000, true], // Exactly five reports.
        [4, 1000, 0, 1000, false], // Too few reports despite the large rate change.
        [8, 1000, 4, 1000, true], // Exactly twice the rate.
        [7, 1000, 4, 1000, false], // More than two per thousand, but less than twice.
        [6, 2000, 1, 1000, true], // Exactly two per thousand more.
        [5, 2000, 1, 1000, false], // More than twice, but less than two per thousand more.
        [6, 1000, 8, 4000, true], // Fewer reports, but a higher rate.
        [8, 4000, 3, 1000, false], // More reports, but a lower rate and no significant move.
      ] as const) {
        const currentHealth = health({
          sessions,
          diagnostics: { reports: 1, crashes: 0, hangs: 0, cpuExceptions: 0, diskWriteExceptions: 0, [kind]: count },
        })
        const earlier = health({
          sessions: beforeSessions,
          diagnostics: { reports: 1, crashes: 0, hangs: 0, cpuExceptions: 0, diskWriteExceptions: 0, [kind]: before },
        })
        assert.deepStrictEqual(compareHealth(currentHealth, earlier), {
          worse: moved ? [kind] : [],
          better: [],
          compared: 2,
        })
        assert.deepStrictEqual(compareHealth(earlier, currentHealth), {
          worse: [],
          better: moved ? [kind] : [],
          compared: 2,
        })
      }
    }
  })

  it("requires diagnostics and 200 sessions from each release before comparing rates", () => {
    const diagnostics = { reports: 1, crashes: 9, hangs: 7, cpuExceptions: 0, diskWriteExceptions: 0 }
    for (const [current, previous, compared] of [
      [health({}), health({ diagnostics }), 0],
      [health({ diagnostics }), health({}), 0],
      [health({ sessions: 199, diagnostics }), health({ diagnostics }), 0],
      [health({ diagnostics }), health({ sessions: 199, diagnostics }), 0],
      [health({ sessions: 200, diagnostics }), health({ sessions: 200, diagnostics }), 2],
    ] as const) {
      assert.deepStrictEqual(compareHealth(current, previous), { worse: [], better: [], compared })
    }
  })

  it("distinguishes unmeasured, first, early and mature verdicts, with regressions taking precedence", () => {
    const same = { worse: [], better: [], compared: 1 }
    const better = { worse: [], better: ["memory"], compared: 1 } as const
    const worse = { worse: ["hangs"], better: ["memory"], compared: 2 } as const
    const oneLaunch = launch(1, 200)
    for (const [current, comparison, ranMs, verdict] of [
      [health({ sessions: 0 }), undefined, hour, "unmeasured"],
      [health({ sessions: 0 }), worse, hour, "unmeasured"],
      [health({ sessions: 0, cold: oneLaunch }), undefined, hour, "first"],
      [health({ sessions: 0, warm: oneLaunch }), undefined, hour, "first"],
      [health({}), undefined, hour, "first"],
      [health({}), worse, 0, "worse"],
      [health({}), better, hour - 1, "tooEarly"],
      [health({}), { worse: [], better: [], compared: 0 }, 2 * hour, "tooEarly"],
      [health({}), better, hour, "better"],
      [health({}), same, hour, "same"],
    ] as const) {
      assert.strictEqual(healthVerdictOf(current, comparison, ranMs), verdict)
    }
  })
})
