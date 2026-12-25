import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { assertPublishedIdsAppendOnly, compileRegistry } from "./compile-registry.mjs";
import { evaluateAutoMergeEligibility } from "./check-auto-merge.mjs";
import { buildSubmissionDraft } from "./init-plugin.mjs";
import { applyReleaseRefresh, planReleaseRefresh } from "./refresh-releases.mjs";
import { scanPluginScript, scanPluginStyles, sha256Hex } from "./registry-lib.mjs";
import { signRegistryBytes } from "./sign-registry.mjs";
import { loadReleaseCandidate, verifySubmission } from "./verify-plugin.mjs";

process.env.EDGEEVER_PLUGIN_API ??= new URL("../vendor/edgeever/packages/plugin-api/src/index.ts", import.meta.url).href;

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TAG = "v1.2.0";

const manifestFor = (overrides = {}) => ({
  type: "plugin",
  id: "com.example.readwise",
  name: "Readwise",
  version: "1.2.0",
  apiVersion: "2",
  settingsUi: "host",
  entry: "main.js",
  permissions: ["notes:write"],
  networkHosts: ["readwise.io"],
  ...overrides,
});

const submissionFor = (manifest, assets, overrides = {}) => ({
  id: manifest.id,
  name: manifest.name,
  description: "Imports highlights into notes.",
  author: "Example",
  category: "Import",
  repositoryUrl: "https://github.com/example/readwise",
  licenseSpdx: "MIT",
  sourceRevision: COMMIT,
  releaseTag: TAG,
  apiVersion: "2",
  verification: {
    version: manifest.version,
    checksums: {
      manifestJson: sha256Hex(assets.manifest),
      mainJs: sha256Hex(assets.main),
    },
  },
  admitted: {
    permissions: manifest.permissions,
    networkHosts: manifest.networkHosts,
  },
  ...overrides,
});

const jsonResponse = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", ...headers },
});

const textResponse = (body, status = 200) => new Response(body, { status });

const createFixture = ({ manifest = manifestFor(), main = "export {}", license = "MIT" } = {}) => {
  const manifestText = `${JSON.stringify(manifest)}\n`;
  const assets = { manifest: new TextEncoder().encode(manifestText), main: new TextEncoder().encode(main) };
  return { manifest, manifestText, main, assets, submission: submissionFor(manifest, assets) };
};

const routeGithub = (fixture, { visibility = 200, requests = [] } = {}) => async (url, init = {}) => {
  requests.push({ url, authorization: init.headers?.Authorization ?? init.headers?.authorization ?? "" });
  const parsed = new URL(url);
  if (parsed.hostname === "api.github.com" && parsed.pathname === "/repos/example/readwise") {
    return jsonResponse({ private: false }, visibility);
  }
  if (parsed.pathname === `/repos/example/readwise/git/ref/tags/${encodeURIComponent(fixture.tag ?? TAG)}`) {
    return jsonResponse({ object: { type: "commit", sha: COMMIT } });
  }
  if (parsed.pathname === "/repos/example/readwise/license") {
    return jsonResponse({ license: { spdx_id: fixture.license ?? "MIT" } });
  }
  if (parsed.pathname === `/repos/example/readwise/git/trees/${COMMIT}`) {
    return jsonResponse({ tree: [{ path: "README.md" }, { path: "src/index.ts" }] });
  }
  if (parsed.pathname === "/repos/example/readwise/releases/latest") {
    return jsonResponse({ tag_name: fixture.latestTag ?? TAG });
  }
  if (url.endsWith("/manifest.json")) return textResponse(fixture.manifestText ?? fixture.manifestByTag?.[fixture.tag]?.manifestText);
  if (url.endsWith("/main.js")) return textResponse(fixture.main ?? fixture.manifestByTag?.[fixture.tag]?.main);
  if (url.endsWith("/styles.css")) return textResponse("", 404);
  return textResponse("missing", 404);
};

describe("verify-plugin", () => {
  test("accepts a public release whose checksums match", async () => {
    const fixture = createFixture();
    const requests = [];
    const result = await verifySubmission(fixture.submission, { request: routeGithub(fixture, { requests }), token: "" });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const visibility = requests.find((request) => request.url.endsWith("/repos/example/readwise"));
    expect(visibility.authorization).toBe("");
  });

  test("rejects a private repository without using a token", async () => {
    const fixture = createFixture();
    const requests = [];
    const result = await verifySubmission(fixture.submission, {
      request: routeGithub(fixture, { visibility: 404, requests }),
      token: "should-not-be-sent",
    });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("HTTP 404");
    expect(requests).toHaveLength(1);
    expect(requests[0].authorization).toBe("");
  });

  test("rejects a reserved id and a publisher before any request", async () => {
    const fixture = createFixture();
    let called = false;
    const request = async () => {
      called = true;
      return textResponse("no", 500);
    };
    const reserved = await verifySubmission({ ...fixture.submission, id: "org.edgeever.tasks" }, { request });
    const published = await verifySubmission({ ...fixture.submission, publisher: "edgeever" }, { request });
    expect(reserved.ok).toBe(false);
    expect(published.ok).toBe(false);
    expect(published.errors.join(" ")).toContain("publisher");
    expect(called).toBe(false);
  });

  test("keeps a static scan warning from failing the submission", async () => {
    const fixture = createFixture({ main: "export const run = () => eval('1')\n" });
    const result = await verifySubmission(fixture.submission, { request: routeGithub(fixture), token: "" });
    expect(result.ok).toBe(true);
    expect(result.warnings.join(" ")).toContain("static scan eval");
  });

  test("detects expanded JS and CSS static scan signals", () => {
    const jsWarnings = scanPluginScript([
      "const a = (0, eval)('1');",
      "const b = new XMLHttpRequest();",
      "const c = document.cookie;",
      "el.innerHTML = userInput;",
      "const _0x1a2b = 1, _0x1a2c = 2, _0x1a2d = 3, _0x1a2e = 4, _0x1a2f = 5;",
    ].join("\n")).map((w) => w.id);
    expect(jsWarnings).toEqual(expect.arrayContaining([
      "indirect-eval",
      "raw-network",
      "host-storage-cookie",
      "dom-html-injection",
      "obfuscation-signature",
    ]));

    const cssWarnings = scanPluginStyles([
      "@import url('https://evil.example/a.css');",
      ".x { background: url(https://tracker.example/p.png); }",
    ].join("\n")).map((w) => w.id);
    expect(cssWarnings).toEqual(expect.arrayContaining([
      "css-remote-import",
      "css-external-url",
    ]));
  });

  test("does not contact upstream for a revoked plugin", async () => {
    let called = false;
    const result = await verifySubmission({
      id: "com.example.old",
      status: "revoked",
      reason: "仓库已转为私有",
      revokedAt: "2026-10-05T00:00:00.000Z",
    }, {
      request: async () => {
        called = true;
        return textResponse("no", 500);
      },
    });
    expect(result).toMatchObject({ ok: true, revoked: true });
    expect(called).toBe(false);
  });
});

describe("compile-registry", () => {
  test("moves revoked plugins out of entries and keeps their ids", async () => {
    const fixture = createFixture();
    const compiled = compileRegistry({
      files: [
        { name: "com.example.readwise.json", text: JSON.stringify(fixture.submission) },
        {
          name: "com.example.old.json",
          text: JSON.stringify({
            id: "com.example.old",
            status: "revoked",
            reason: "仓库已转为私有",
            revokedAt: "2026-10-05T00:00:00.000Z",
          }),
        },
      ],
      historyIds: ["com.example.old"],
      updatedAt: "2026-10-06T00:00:00.000Z",
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.registry.entries.map((entry) => entry.id)).toEqual(["com.example.readwise"]);
    expect(compiled.registry.entries[0].distribution).toEqual({
      type: "github",
      repositoryUrl: "https://github.com/example/readwise",
    });
    expect(compiled.registry.entries[0].publisher).toBeUndefined();
    expect(compiled.registry.revocations).toEqual([{
      id: "com.example.old",
      reason: "仓库已转为私有",
      revokedAt: "2026-10-05T00:00:00.000Z",
    }]);
    expect(compiled.ids).toEqual(["com.example.old", "com.example.readwise"]);
    const pluginApi = await import(process.env.EDGEEVER_PLUGIN_API);
    expect(pluginApi.parseMarketplaceRegistry(compiled.registry).entries).toHaveLength(1);
  });

  test("fails when a published id no longer has a file", () => {
    const compiled = compileRegistry({
      files: [],
      historyIds: ["com.example.readwise"],
      updatedAt: "2026-10-06T00:00:00.000Z",
    });
    expect(compiled.ok).toBe(false);
    expect(compiled.errors.join(" ")).toContain("com.example.readwise");
  });

  test("rejects a published-ids list that drops an id", () => {
    expect(() => assertPublishedIdsAppendOnly(["com.example.old", "com.example.readwise"], ["com.example.readwise"]))
      .toThrow(/cannot drop com.example.old/);
  });
});

describe("refresh-releases", () => {
  test("updates checksums without editing admitted permissions", async () => {
    const current = createFixture();
    const nextManifest = manifestFor({ version: "1.3.0" });
    const nextText = `${JSON.stringify(nextManifest)}\n`;
    const nextMain = "export const version = 2\n";
    const requests = [];
    const request = async (url, init) => {
      requests.push(url);
      if (url.endsWith("/releases/latest")) return jsonResponse({ tag_name: "v1.3.0" });
      if (url.includes("/git/ref/tags/v1.3.0")) return jsonResponse({ object: { type: "commit", sha: COMMIT } });
      if (url.endsWith("/manifest.json")) return textResponse(nextText);
      if (url.endsWith("/main.js")) return textResponse(nextMain);
      return routeGithub(current)(url, init);
    };
    const plan = await planReleaseRefresh([current.submission], { request, token: "" });
    const update = plan.updates.find((item) => item.id === current.submission.id);
    expect(update.action).toBe("auto");
    expect(plan.eligibleForAutoMerge).toBe(true);
    expect(update.next.admitted).toEqual(current.submission.admitted);
    expect(update.next.verification.version).toBe("1.3.0");
    expect(update.next.licenseSpdx).toBe(current.submission.licenseSpdx);
    expect(update.next.repositoryUrl).toBe(current.submission.repositoryUrl);
  });

  test("asks for review when a release adds a permission and leaves admitted unchanged", async () => {
    const current = createFixture();
    const nextManifest = manifestFor({ version: "1.3.0", permissions: ["notes:write", "notes:delete"] });
    const nextText = `${JSON.stringify(nextManifest)}\n`;
    const request = async (url, init) => {
      if (url.endsWith("/releases/latest")) return jsonResponse({ tag_name: "v1.3.0" });
      if (url.includes("/git/ref/tags/v1.3.0")) return jsonResponse({ object: { type: "commit", sha: COMMIT } });
      if (url.endsWith("/manifest.json")) return textResponse(nextText);
      if (url.endsWith("/main.js")) return textResponse("export {}\n");
      return routeGithub(current)(url, init);
    };
    const plan = await planReleaseRefresh([current.submission], { request, token: "" });
    const update = plan.updates[0];
    expect(update.action).toBe("review");
    expect(plan.eligibleForAutoMerge).toBe(false);
    expect(update.next.admitted).toEqual(current.submission.admitted);
    expect(update.errors.join(" ")).toContain("exceed the admitted snapshot");
  });

  test("holds updates for review when static scan flags warnings", async () => {
    const current = createFixture();
    const nextManifest = manifestFor({ version: "1.3.0" });
    const nextText = `${JSON.stringify(nextManifest)}\n`;
    const nextMain = "export const run = () => document.cookie\n";
    const request = async (url, init) => {
      if (url.endsWith("/releases/latest")) return jsonResponse({ tag_name: "v1.3.0" });
      if (url.includes("/git/ref/tags/v1.3.0")) return jsonResponse({ object: { type: "commit", sha: COMMIT } });
      if (url.endsWith("/manifest.json")) return textResponse(nextText);
      if (url.endsWith("/main.js")) return textResponse(nextMain);
      return routeGithub(current)(url, init);
    };
    const plan = await planReleaseRefresh([current.submission], { request, token: "" });
    const update = plan.updates[0];
    expect(update.action).toBe("review");
    expect(update.reviewReasons).toContain("static scan warnings");
    expect(update.warnings.join(" ")).toContain("host-storage-cookie");
    expect(plan.hasAutoUpdates).toBe(false);
    expect(plan.hasReviewUpdates).toBe(true);
    expect(plan.eligibleForAutoMerge).toBe(false);
  });

  test("splits low-risk local updates from network-permission review updates", async () => {
    const nextCommit = "fedcba9876543210fedcba9876543210fedcba98";
    const localFixture = createFixture({
      manifest: manifestFor({ id: "com.example.local", name: "Local", permissions: ["notes:read"], networkHosts: [] }),
    });
    const localSub = { ...localFixture.submission, repositoryUrl: "https://github.com/example/local" };
    const netFixture = createFixture({
      manifest: manifestFor({ id: "com.example.net", name: "Net", permissions: ["notes:read", "network"], networkHosts: [] }),
    });
    const netSub = { ...netFixture.submission, repositoryUrl: "https://github.com/example/net" };

    const nextLocalManifest = `${JSON.stringify(manifestFor({ id: "com.example.local", name: "Local", version: "1.3.0", permissions: ["notes:read"], networkHosts: [] }))}\n`;
    const nextNetManifest = `${JSON.stringify(manifestFor({ id: "com.example.net", name: "Net", version: "1.3.0", permissions: ["notes:read", "network"], networkHosts: [] }))}\n`;

    const request = async (url) => {
      const parsed = new URL(url);
      const isLocal = parsed.pathname.includes("/example/local");
      if (parsed.hostname === "api.github.com" && (parsed.pathname === "/repos/example/local" || parsed.pathname === "/repos/example/net")) {
        return jsonResponse({ private: false });
      }
      if (parsed.pathname.endsWith("/releases/latest")) return jsonResponse({ tag_name: "v1.3.0" });
      if (parsed.pathname.endsWith("/git/ref/tags/v1.3.0")) return jsonResponse({ object: { type: "commit", sha: nextCommit } });
      if (parsed.pathname.endsWith("/license")) return jsonResponse({ license: { spdx_id: "MIT" } });
      if (parsed.pathname.endsWith(`/git/trees/${nextCommit}`)) {
        return jsonResponse({ tree: [{ path: "README.md" }, { path: "src/index.ts" }] });
      }
      if (url.endsWith("/manifest.json")) return textResponse(isLocal ? nextLocalManifest : nextNetManifest);
      if (url.endsWith("/main.js")) return textResponse("export const ok = true;\n");
      if (url.endsWith("/styles.css")) return textResponse("", 404);
      return textResponse("missing", 404);
    };

    const plan = await planReleaseRefresh([localSub, netSub], { request, token: "" });
    expect(plan.hasAutoUpdates).toBe(true);
    expect(plan.hasReviewUpdates).toBe(true);
    expect(plan.eligibleForAutoMerge).toBe(false);

    const localUpdate = plan.updates.find((item) => item.id === "com.example.local");
    const netUpdate = plan.updates.find((item) => item.id === "com.example.net");
    expect(localUpdate.action).toBe("auto");
    expect(netUpdate.action).toBe("review");
    expect(netUpdate.reviewReasons).toContain("network permission requires diff review");
    expect(netUpdate.compareUrl).toBe(`https://github.com/example/net/compare/${COMMIT}...${nextCommit}`);

    const dir = mkdtempSync(join(tmpdir(), "edgeever-refresh-split-"));
    const autoWritten = applyReleaseRefresh(dir, plan, { action: "auto" });
    expect(autoWritten).toEqual([join(dir, "com.example.local.json")]);
    const reviewWritten = applyReleaseRefresh(dir, plan, { action: "review" });
    expect(reviewWritten).toEqual([join(dir, "com.example.net.json")]);
  });
});

describe("sign-registry", () => {
  test("signs the exact registry bytes", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const bytes = Buffer.from('{"registryVersion":"1"}\n');
    const signature = Buffer.from(signRegistryBytes(bytes, pem), "base64");
    expect(signature).toHaveLength(64);
    expect(verifySignature(null, bytes, publicKey, signature)).toBe(true);
    const directory = mkdtempSync(join(tmpdir(), "edgeever-plugins-"));
    writeFileSync(join(directory, "registry.json"), bytes);
    expect(readFileSync(join(directory, "registry.json")).equals(bytes)).toBe(true);
  });
});

describe("init-plugin", () => {
  test("builds a valid plugin submission draft from a release candidate", async () => {
    const fixture = createFixture({
      manifest: manifestFor({
        description: "Imports highlights into notes.",
        author: "Example",
        locales: { "zh-CN": { name: "Readwise 同步", description: "把 Readwise 标注导入笔记。" } },
      }),
    });
    const candidate = await loadReleaseCandidate("https://github.com/example/readwise", {
      request: routeGithub(fixture),
      token: "",
    });
    expect(candidate.ok).toBe(true);
    const draft = buildSubmissionDraft(candidate, { category: "Import" });
    expect(draft).toEqual({
      id: "com.example.readwise",
      name: "Readwise",
      description: "Imports highlights into notes.",
      locales: { "zh-CN": { name: "Readwise 同步", description: "把 Readwise 标注导入笔记。" } },
      author: "Example",
      category: "Import",
      repositoryUrl: "https://github.com/example/readwise",
      licenseSpdx: "MIT",
      sourceRevision: COMMIT,
      releaseTag: TAG,
      apiVersion: "2",
      verification: {
        version: "1.2.0",
        checksums: {
          manifestJson: sha256Hex(fixture.assets.manifest),
          mainJs: sha256Hex(fixture.assets.main),
        },
      },
      admitted: {
        permissions: ["notes:write"],
        networkHosts: ["readwise.io"],
      },
    });
    const verification = await verifySubmission(draft, { request: routeGithub(fixture), token: "" });
    expect(verification.ok).toBe(true);
  });

  test("builds a theme submission draft without main.js and defaults category to Themes", async () => {
    const themeManifest = {
      type: "theme",
      id: "com.example.paper",
      name: "Paper",
      description: "Warm paper theme.",
      version: "1.0.0",
      themeApiVersion: "1",
      modes: ["light"],
      light: { "color.background": "#faf8f5" },
    };
    const manifestText = `${JSON.stringify(themeManifest)}\n`;
    const manifestBytes = new TextEncoder().encode(manifestText);
    const fixture = {
      manifest: themeManifest,
      manifestText,
      main: "",
      assets: { manifest: manifestBytes },
      license: "Apache-2.0",
    };
    const candidate = await loadReleaseCandidate("https://github.com/example/readwise", {
      request: routeGithub(fixture),
      token: "",
    });
    expect(candidate.ok).toBe(true);
    const draft = buildSubmissionDraft(candidate);
    expect(draft.themeApiVersion).toBe("1");
    expect(draft.apiVersion).toBeUndefined();
    expect(draft.category).toBe("Themes");
    expect(draft.author).toBe("example");
    expect(draft.verification.checksums).toEqual({ manifestJson: sha256Hex(manifestBytes) });
    expect(draft.admitted).toEqual({ permissions: [], networkHosts: [] });
  });
});

describe("check-auto-merge", () => {
  const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const BASE_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  const createAutoMergeRequest = ({
    pr = {},
    files,
    publishedIds,
    previous,
    next,
    checkRuns,
  }) => async (url) => {
    const target = String(url);
    if (target.endsWith("/pulls/11")) {
      return jsonResponse({
        state: "open",
        draft: false,
        base: { ref: "main", sha: BASE_SHA },
        head: { sha: HEAD_SHA },
        mergeable: true,
        mergeable_state: "clean",
        changed_files: files.length,
        labels: [{ name: "ready-to-list" }],
        ...pr,
      });
    }
    if (target.includes("/pulls/11/files")) {
      return jsonResponse(files);
    }
    if (target.includes("/contents/published-ids.json?ref=main")) {
      return textResponse(JSON.stringify({ ids: publishedIds }));
    }
    if (target.includes(`/contents/plugins/${previous.id}.json?ref=main`)) {
      return textResponse(JSON.stringify(previous));
    }
    if (target.includes(`/contents/plugins/${previous.id}.json?ref=${HEAD_SHA}`)) {
      return textResponse(JSON.stringify(next));
    }
    if (target.includes(`/commits/${HEAD_SHA}/check-runs`)) {
      return jsonResponse({ check_runs: checkRuns });
    }
    return new Response("Not Found", { status: 404 });
  };

  const createUpdatePair = ({ prevOverrides = {}, nextOverrides = {} } = {}) => {
    const previous = createFixture().submission;
    const next = {
      ...previous,
      releaseTag: "v1.3.0",
      sourceRevision: "fedcba9876543210fedcba9876543210fedcba98",
      verification: {
        ...previous.verification,
        version: "1.3.0",
      },
      ...nextOverrides,
    };
    return {
      previous: { ...previous, ...prevOverrides },
      next,
    };
  };

  const passingCheckRuns = [
    {
      id: 100,
      name: "Verify plugin submissions",
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
    },
  ];

  test("allows an existing plugin version upgrade when all hard gates pass", async () => {
    const { previous, next } = createUpdatePair();
    const result = await evaluateAutoMergeEligibility({
      prNumber: 11,
      headSha: HEAD_SHA,
      request: createAutoMergeRequest({
        files: [{ filename: `plugins/${previous.id}.json`, status: "modified" }],
        publishedIds: [previous.id],
        previous,
        next,
        checkRuns: passingCheckRuns,
      }),
      token: "",
    });
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.fromVersion).toBe("1.2.0");
    expect(result.toVersion).toBe("1.3.0");
  });

  test("blocks new plugin submissions and multi-file PRs", async () => {
    const { previous, next } = createUpdatePair();
    const addedResult = await evaluateAutoMergeEligibility({
      prNumber: 11,
      headSha: HEAD_SHA,
      request: createAutoMergeRequest({
        files: [{ filename: `plugins/${previous.id}.json`, status: "added" }],
        publishedIds: [],
        previous,
        next,
        checkRuns: passingCheckRuns,
      }),
      token: "",
    });
    expect(addedResult.eligible).toBe(false);
    expect(addedResult.reasons.some((reason) => reason.includes("only updates to existing plugins"))).toBe(true);

    const multiFileResult = await evaluateAutoMergeEligibility({
      prNumber: 11,
      headSha: HEAD_SHA,
      request: createAutoMergeRequest({
        files: [
          { filename: `plugins/${previous.id}.json`, status: "modified" },
          { filename: "published-ids.json", status: "modified" },
        ],
        publishedIds: [previous.id],
        previous,
        next,
        checkRuns: passingCheckRuns,
      }),
      token: "",
    });
    expect(multiFileResult.eligible).toBe(false);
    expect(multiFileResult.reasons.some((reason) => reason.includes("exactly 1"))).toBe(true);
  });

  test("blocks permission expansion, head SHA drift, and non-green checks", async () => {
    const { previous, next } = createUpdatePair({
      nextOverrides: {
        admitted: { permissions: ["storage", "network"], networkHosts: ["example.com"] },
      },
    });
    const result = await evaluateAutoMergeEligibility({
      prNumber: 11,
      headSha: HEAD_SHA,
      request: createAutoMergeRequest({
        pr: { head: { sha: "cccccccccccccccccccccccccccccccccccccccc" }, labels: [] },
        files: [{ filename: `plugins/${previous.id}.json`, status: "modified" }],
        publishedIds: [previous.id],
        previous,
        next,
        checkRuns: [
          {
            id: 101,
            name: "Verify plugin submissions",
            status: "completed",
            conclusion: "failure",
            app: { slug: "github-actions" },
          },
        ],
      }),
      token: "",
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("head SHA changed"))).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("ready-to-list"))).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("admitted permissions/networkHosts"))).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("Verify plugin submissions"))).toBe(true);
  });

  test("blocks revoked plugins, downgrades, and --no-network when network permission is present", async () => {
    const { previous, next } = createUpdatePair({
      prevOverrides: {
        admitted: { permissions: ["network"], networkHosts: ["api.example.com"] },
      },
      nextOverrides: {
        admitted: { permissions: ["network"], networkHosts: ["api.example.com"] },
        verification: {
          version: "1.2.0",
          checksums: createFixture().submission.verification.checksums,
        },
      },
    });
    const result = await evaluateAutoMergeEligibility({
      prNumber: 11,
      headSha: HEAD_SHA,
      allowNetwork: false,
      request: createAutoMergeRequest({
        files: [{ filename: `plugins/${previous.id}.json`, status: "modified" }],
        publishedIds: [previous.id],
        previous,
        next,
        checkRuns: passingCheckRuns,
      }),
      token: "",
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("strictly increase"))).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("--no-network"))).toBe(true);
  });
});
