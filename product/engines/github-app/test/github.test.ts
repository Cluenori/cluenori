import type { Actor } from "@cluenori/foundation"
import { ActivityLog, MemberId, ProjectKey } from "@cluenori/foundation"
import { GitHub, Repository } from "@cluenori/github"
import type { Access } from "@cluenori/members"
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Redacted, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"

import {
  GitHubAccount,
  GitHubConnection,
  GitHubStatus,
  ManifestCode,
  gitHubAsApp,
  gitHubThroughConnection,
} from "../src/index.ts"
import { inWorkspace } from "./in-workspace.ts"

// 2026-10-21T10:00:00Z.
const start = 1792576800000
const hour = 3_600_000

const owner: Actor = { _tag: "Member", id: MemberId.make("0199f7a2-5c1e-7d3a-9b2f-4e8a1c6d0f53") }
const everything: Access = { _tag: "Everything" }
const someProjects: Access = { _tag: "Projects", projects: [ProjectKey.make("notes")] }
const deployment = "https://example.cluenori.dev"
const reached = Repository.make("octo-org/notes-api")
const elsewhere = Repository.make("someone/else")
// A repository GitHub rate-limits the app on, asking it to wait two minutes.
const limited = Repository.make("octo-org/rate-limited")

// An RSA key, as GitHub generates for an app, in PKCS #8 PEM.
const privateKeyPem = Effect.gen(function* () {
  const pair = yield* Effect.promise(() =>
    crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    ),
  )
  if (!("privateKey" in pair)) {
    return yield* Effect.die("generateKey made no key pair")
  }
  const exported = yield* Effect.promise(() => crypto.subtle.exportKey("pkcs8", pair.privateKey))
  if (!(exported instanceof ArrayBuffer)) {
    return yield* Effect.die("exportKey made no PKCS #8")
  }
  const lines = Base64.encode(new Uint8Array(exported)).match(/.{1,64}/g) ?? []
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`
})

const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

// GitHub as the manifest flow and the app's tokens need it: one code it converts, one installation
// on octo-org, which reaches octo-org/notes-api. `asked` lists each request as `METHOD path`.
const fakeGitHub = (pem: string, asked: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const path = url.pathname
        asked.push(`${request.method} ${path}`)
        const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
          jsonText(body).pipe(
            Effect.orDie,
            Effect.map((text) =>
              HttpClientResponse.fromWeb(
                request,
                new Response(text, { status, headers: { "content-type": "application/json", ...headers } }),
              ),
            ),
          )
        const installation = {
          id: 77,
          account: { login: "octo-org" },
          target_type: "Organization",
          repository_selection: "selected",
          html_url: "https://github.com/organizations/octo-org/settings/installations/77",
        }
        if (request.method === "POST" && path === "/app-manifests/good-code/conversions") {
          return yield* json(201, {
            id: 4242,
            slug: "cluenori-example",
            name: "Cluenori example",
            html_url: "https://github.com/apps/cluenori-example",
            client_id: "Iv23liExample",
            client_secret: "client-secret",
            webhook_secret: null,
            pem,
          })
        }
        if (request.method === "GET" && path === "/app/installations") {
          return yield* json(200, [installation])
        }
        if (request.method === "GET" && path === `/repos/${limited}/installation`) {
          return yield* json(429, { message: "API rate limit exceeded" }, { "retry-after": "120" })
        }
        if (request.method === "GET" && path === `/repos/${reached}/installation`) {
          return yield* json(200, installation)
        }
        if (request.method === "POST" && path === "/app/installations/77/access_tokens") {
          if (request.body._tag === "Uint8Array") {
            asked.push(`  with ${new TextDecoder().decode(request.body.body)}`)
          }
          return yield* json(201, {
            token: "ghs_installationtoken",
            expires_at: DateTime.formatIso(DateTime.makeUnsafe(start + hour)),
          })
        }
        return yield* json(404, { message: "Not Found" })
      }),
    ),
  )

// The state GitHub sends back: the one in the form's action.
const stateOf = (action: string) => new URL(action).searchParams.get("state") ?? ""

describe("GitHub's connection", () => {
  it.effect("accepts GitHub logins and manifest codes only as whole, bounded values", () =>
    Effect.gen(function* () {
      for (const login of ["a", "9", "octo-org", "A".repeat(39)]) {
        assert.strictEqual(yield* Schema.decodeEffect(GitHubAccount)(login), login)
      }
      for (const login of ["", "-octo", "octo-", "!octo", "octo!", "a".repeat(40)]) {
        const decoded = yield* Schema.decodeEffect(GitHubAccount)(login).pipe(Effect.result)
        assert.strictEqual(decoded._tag, "Failure", login)
      }
      for (const code of ["a", "Code_9-", "a".repeat(200)]) {
        assert.strictEqual(yield* Schema.decodeEffect(ManifestCode)(code), code)
      }
      for (const code of ["", "!code", "code!", "a".repeat(201)]) {
        const decoded = yield* Schema.decodeEffect(ManifestCode)(code).pipe(Effect.result)
        assert.strictEqual(decoded._tag, "Failure", code)
      }
    }),
  )

  it.effect("reuses each project's repository token until exactly five minutes before expiry", () =>
    Effect.gen(function* () {
      const sent: Array<readonly [string, string | undefined]> = []
      let issued = 0
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) => {
          sent.push([url.pathname, request.headers["authorization"]])
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('{"default_branch":"main"}', { headers: { "content-type": "application/json" } }),
            ),
          )
        }),
      )
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const github = yield* GitHub
        assert.strictEqual(yield* github.defaultBranch(reached), "main")
        yield* TestClock.setTime(start + hour - 300_001)
        assert.strictEqual(yield* github.defaultBranch(reached), "main")
        assert.strictEqual(yield* github.defaultBranch(elsewhere), "main")
        yield* TestClock.setTime(start + hour - 300_000)
        assert.strictEqual(yield* github.defaultBranch(reached), "main")
        yield* TestClock.setTime(start + hour - 299_999)
        assert.strictEqual(yield* github.defaultBranch(reached), "main")
      }).pipe(
        Effect.provide(
          gitHubAsApp((repository) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now
              issued += 1
              return {
                token: Redacted.make(`${repository}-${issued}`),
                expiresAt: DateTime.addDuration(now, "1 hour"),
              }
            }),
          ).pipe(Layer.provide(http)),
        ),
      )
      assert.deepStrictEqual(sent, [
        [`/repos/${reached}`, `Bearer ${reached}-1`],
        [`/repos/${reached}`, `Bearer ${reached}-1`],
        [`/repos/${elsewhere}`, `Bearer ${elsewhere}-2`],
        [`/repos/${reached}`, `Bearer ${reached}-3`],
        [`/repos/${reached}`, `Bearer ${reached}-3`],
      ])
    }),
  )

  it.effect("connects in one step: a form for GitHub, then its code, once, for an owner", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      const asked: Array<string> = []
      yield* inWorkspace(
        "connect",
        start,
        fakeGitHub(pem, asked),
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const before = yield* connection.status(everything)
          const form = yield* connection.startConnecting(owner, everything, deployment, GitHubAccount.make("octo-org"))
          const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(form.manifest)
          const app = yield* connection.finishConnecting(ManifestCode.make("good-code"), stateOf(form.action))
          const reused = yield* connection
            .finishConnecting(ManifestCode.make("good-code"), stateOf(form.action))
            .pipe(Effect.flip)
          const status = yield* connection.status(everything)
          const again = yield* connection.startConnecting(owner, everything, deployment, undefined).pipe(Effect.flip)
          const log = yield* ActivityLog
          const [connected] = yield* log.latest

          assert.isUndefined(before.app)
          assert.isTrue(form.action.startsWith("https://github.com/organizations/octo-org/settings/apps/new?state="))
          assert.deepInclude(manifest, {
            name: "Cluenori example",
            url: deployment,
            redirect_url: `${deployment}/api/github/connected`,
            setup_url: `${deployment}/github`,
            public: true,
            default_permissions: {
              contents: "write",
              secrets: "write",
              pull_requests: "read",
              actions: "write",
              metadata: "read",
              organization_self_hosted_runners: "read",
            },
          })
          assert.deepInclude(app, {
            name: "Cluenori example",
            slug: "cluenori-example",
            url: "https://github.com/apps/cluenori-example",
            installUrl: "https://github.com/apps/cluenori-example/installations/new",
            organization: GitHubAccount.make("octo-org"),
          })
          assert.strictEqual(reused._tag, "ConnectRejected")
          assert.deepStrictEqual(status.installations, [
            {
              account: "octo-org",
              accountType: "Organization",
              repositories: "selected",
              url: "https://github.com/organizations/octo-org/settings/installations/77",
            },
          ])
          assert.strictEqual(again._tag, "GitHubAlreadyConnected")
          assert.strictEqual(connected?.name, "github_app.connected")
          assert.deepStrictEqual(connected?.actor, owner)
          // The private key never leaves: not in activity, nor in what an owner sees.
          const seen = yield* jsonText([connected?.attrs, yield* Schema.encodeEffect(GitHubStatus)(status)])
          assert.notInclude(seen, "PRIVATE KEY")
        }),
      )
    }),
  )

  it.effect("lets only an owner connect, disconnect, or see it, and refuses a state it didn't start", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      yield* inWorkspace(
        "owners",
        start,
        fakeGitHub(pem, []),
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const seen = yield* connection.status(someProjects).pipe(Effect.flip)
          const started = yield* connection
            .startConnecting(owner, someProjects, deployment, undefined)
            .pipe(Effect.flip)
          const disconnected = yield* connection.disconnect(owner, someProjects).pipe(Effect.flip)
          const forged = yield* connection.finishConnecting(ManifestCode.make("good-code"), "made-up").pipe(Effect.flip)

          assert.strictEqual(seen._tag, "NotAllowed")
          assert.strictEqual(started._tag, "NotAllowed")
          assert.strictEqual(disconnected._tag, "NotAllowed")
          assert.strictEqual(forged._tag, "ConnectRejected")
          assert.isUndefined((yield* connection.status(everything)).app)
        }),
      )
    }),
  )

  it.effect("keeps only the five newest open connections", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      yield* inWorkspace(
        "open-connections",
        start,
        fakeGitHub(pem, []),
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const states: Array<string> = []
          for (let index = 0; index < 6; index += 1) {
            yield* TestClock.setTime(start + index)
            const form = yield* connection.startConnecting(owner, everything, deployment, undefined)
            states.push(stateOf(form.action))
          }
          for (const [index, state] of states.entries()) {
            const connected = yield* connection
              .finishConnecting(ManifestCode.make("good-code"), state)
              .pipe(Effect.result)
            if (index === 0) {
              assert.strictEqual(connected._tag, "Failure")
            } else {
              assert.strictEqual(connected._tag, "Success")
              if (connected._tag === "Success") {
                assert.strictEqual(connected.success.slug, "cluenori-example")
              }
              yield* connection.disconnect(owner, everything)
            }
          }
        }),
      )
    }),
  )

  it.effect("expires a state at exactly an hour", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      yield* inWorkspace(
        "expired",
        start,
        fakeGitHub(pem, []),
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const form = yield* connection.startConnecting(owner, everything, deployment, undefined)
          yield* TestClock.setTime(start + hour)
          const late = yield* connection
            .finishConnecting(ManifestCode.make("good-code"), stateOf(form.action))
            .pipe(Effect.flip)

          assert.isTrue(form.action.startsWith("https://github.com/settings/apps/new?state="))
          assert.strictEqual(late._tag, "ConnectRejected")
        }),
      )
    }),
  )

  it.effect("hands out tokens for the repositories its app reaches, and says what to do elsewhere", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      const asked: Array<string> = []
      yield* inWorkspace(
        "tokens",
        start,
        fakeGitHub(pem, asked),
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const unconnected = yield* connection.tokenFor(reached).pipe(Effect.flip)
          const form = yield* connection.startConnecting(owner, everything, deployment, undefined)
          yield* connection.finishConnecting(ManifestCode.make("good-code"), stateOf(form.action))
          const issued = yield* connection.tokenFor(reached)
          const uninstalled = yield* connection.tokenFor(elsewhere).pipe(Effect.flip)
          const rateLimited = yield* connection.tokenFor(limited).pipe(Effect.flip)
          yield* connection.disconnect(owner, everything)
          const forgotten = yield* connection.tokenFor(reached).pipe(Effect.flip)

          assert.include(unconnected.reason, "isn't connected to GitHub")
          assert.strictEqual(Redacted.value(issued.token), "ghs_installationtoken")
          assert.include(uninstalled.reason, "install it")
          assert.strictEqual(rateLimited._tag, "GitHubUnavailable")
          assert.deepStrictEqual(
            rateLimited._tag === "GitHubUnavailable" ? rateLimited.retryAfter : undefined,
            DateTime.makeUnsafe(start + 120_000),
          )
          assert.include(forgotten.reason, "isn't connected to GitHub")
          assert.include(asked, "POST /app/installations/77/access_tokens")
          // The token reaches the repository asked about, not every one the installation does.
          assert.include(asked, `  with {"repositories":["notes-api"]}`)
        }),
      )
    }),
  )

  it.effect("stops acting as the app the moment it is disconnected", () =>
    Effect.gen(function* () {
      const pem = yield* privateKeyPem
      const asked: Array<string> = []
      const http = fakeGitHub(pem, asked)
      yield* inWorkspace(
        "through-connection",
        start,
        http,
        Effect.gen(function* () {
          const connection = yield* GitHubConnection
          const form = yield* connection.startConnecting(owner, everything, deployment, undefined)
          yield* connection.finishConnecting(ManifestCode.make("good-code"), stateOf(form.action))
          const github = yield* Effect.provide(
            Effect.service(GitHub),
            gitHubThroughConnection.pipe(Layer.provide(http)),
          )
          // Connected: GitHub is asked, with the app's token (this fake has no secrets to give).
          const connected = yield* github
            .setActionsSecret(reached, "CLUENORI_PHONES", Redacted.make("{}"))
            .pipe(Effect.flip)
          assert.include(connected.reason, "lacks Secrets: write")
          yield* connection.disconnect(owner, everything)
          const before = asked.length
          const disconnected = yield* github
            .setActionsSecret(reached, "CLUENORI_PHONES", Redacted.make("{}"))
            .pipe(Effect.flip)
          assert.include(disconnected.reason, "isn't connected to GitHub")
          assert.strictEqual(asked.length, before)
        }),
      )
    }),
  )
})
