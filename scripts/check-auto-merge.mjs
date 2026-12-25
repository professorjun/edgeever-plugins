import {
  COMMIT_PATTERN,
  assertSubmissionShape,
  compareVersions,
  githubGet,
  readJsonBody,
  sameIdentity,
} from "./registry-lib.mjs";

export const DEFAULT_REPO = "tianma-if/edgeever-plugins";
export const DEFAULT_BASE = "main";
export const READY_LABEL = "ready-to-list";
export const REQUIRED_CHECK_NAME = "Verify plugin submissions";

const REPO_PATTERN = /^([^/]+)\/([^/]+)$/;
const PLUGIN_FILE_PATTERN = /^plugins\/([^/]+)\.json$/;
const FAILING_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "stale",
  "startup_failure",
]);

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

const fetchRawJson = async (request, repo, path, ref, token) => {
  const url = `https://api.github.com/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`;
  const response = await githubGet(request, url, {
    token,
    accept: "application/vnd.github.raw+json",
  });
  if (!response.ok) {
    return { ok: false, error: `Failed to fetch ${path} at ${ref} (HTTP ${response.status}).` };
  }
  try {
    const data = JSON.parse(await response.text());
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: `Invalid JSON in ${path} at ${ref}: ${error.message}` };
  }
};

const isNewerRun = (candidate, current) => {
  const candidateId = Number(candidate?.id ?? 0);
  const currentId = Number(current?.id ?? 0);
  if (candidateId !== currentId) return candidateId > currentId;
  const candidateTime = Date.parse(candidate?.completed_at || candidate?.started_at || "") || 0;
  const currentTime = Date.parse(current?.completed_at || current?.started_at || "") || 0;
  return candidateTime >= currentTime;
};

export const evaluateCheckRuns = (checkRuns, requiredCheckName = REQUIRED_CHECK_NAME) => {
  const reasons = [];
  const latestByName = new Map();
  for (const run of checkRuns ?? []) {
    if (!run?.name) continue;
    const previous = latestByName.get(run.name);
    if (!previous || isNewerRun(run, previous)) {
      latestByName.set(run.name, run);
    }
  }

  let requiredRun = null;
  for (const run of checkRuns ?? []) {
    if (run?.name !== requiredCheckName) continue;
    if (run.app?.slug && run.app.slug !== "github-actions") continue;
    if (!requiredRun || isNewerRun(run, requiredRun)) {
      requiredRun = run;
    }
  }

  if (!requiredRun) {
    reasons.push(`Required check "${requiredCheckName}" has not run on this commit.`);
  } else if (requiredRun.status !== "completed" || requiredRun.conclusion !== "success") {
    reasons.push(
      `Required check "${requiredCheckName}" is not green (status=${requiredRun.status ?? "unknown"}, conclusion=${requiredRun.conclusion ?? "none"}).`,
    );
  }

  for (const [name, run] of latestByName.entries()) {
    if (name === requiredCheckName) continue;
    if (run.status !== "completed") {
      reasons.push(`Check "${name}" is still ${run.status ?? "pending"}.`);
    } else if (FAILING_CONCLUSIONS.has(run.conclusion)) {
      reasons.push(`Check "${name}" did not pass (conclusion=${run.conclusion}).`);
    }
  }

  return reasons;
};

export const evaluateAutoMergeEligibility = async ({
  repo = DEFAULT_REPO,
  prNumber,
  headSha,
  baseBranch = DEFAULT_BASE,
  requireReadyLabel = true,
  allowNetwork = true,
  request = fetch,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
} = {}) => {
  const reasons = [];
  const normalizedSha = String(headSha ?? "").trim().toLowerCase();
  const parsedPr = Number(prNumber);

  if (!REPO_PATTERN.test(repo)) {
    reasons.push(`Invalid repository "${repo}". Expected owner/repo.`);
  }
  if (!Number.isInteger(parsedPr) || parsedPr <= 0) {
    reasons.push(`Invalid PR number "${prNumber}".`);
  }
  if (!COMMIT_PATTERN.test(normalizedSha)) {
    reasons.push("headSha must be a 40-character commit SHA.");
  }
  if (reasons.length > 0) {
    return {
      eligible: false,
      repo,
      prNumber: parsedPr,
      headSha: normalizedSha,
      pluginId: null,
      fromVersion: null,
      toVersion: null,
      hasNetworkPermission: false,
      reasons,
    };
  }

  const prResponse = await githubGet(request, `https://api.github.com/repos/${repo}/pulls/${parsedPr}`, { token });
  if (!prResponse.ok) {
    return {
      eligible: false,
      repo,
      prNumber: parsedPr,
      headSha: normalizedSha,
      pluginId: null,
      fromVersion: null,
      toVersion: null,
      hasNetworkPermission: false,
      reasons: [`Failed to load PR #${parsedPr} (HTTP ${prResponse.status}).`],
    };
  }
  const pr = await readJsonBody(prResponse);

  if (pr.state !== "open") reasons.push(`PR #${parsedPr} is not open (state=${pr.state}).`);
  if (pr.draft) reasons.push(`PR #${parsedPr} is a draft.`);
  if (pr.base?.ref !== baseBranch) {
    reasons.push(`PR base branch is "${pr.base?.ref ?? "unknown"}", expected "${baseBranch}".`);
  }
  if ((pr.head?.sha ?? "").toLowerCase() !== normalizedSha) {
    reasons.push(`PR head SHA changed (expected ${normalizedSha}, actual ${pr.head?.sha ?? "unknown"}).`);
  }
  if (pr.mergeable === false || pr.mergeable_state === "dirty") {
    reasons.push(`PR #${parsedPr} is not cleanly mergeable (mergeable=${pr.mergeable}, state=${pr.mergeable_state}).`);
  }
  if (requireReadyLabel && !(pr.labels ?? []).some((label) => label?.name === READY_LABEL)) {
    reasons.push(`PR #${parsedPr} is missing the "${READY_LABEL}" label.`);
  }
  if (pr.changed_files !== 1) {
    reasons.push(`PR must modify exactly 1 file (found changed_files=${pr.changed_files}).`);
  }

  const filesResponse = await githubGet(
    request,
    `https://api.github.com/repos/${repo}/pulls/${parsedPr}/files?per_page=100`,
    { token },
  );
  let pluginId = null;
  let pluginFilename = null;
  if (!filesResponse.ok) {
    reasons.push(`Failed to load PR #${parsedPr} files (HTTP ${filesResponse.status}).`);
  } else {
    const files = await readJsonBody(filesResponse);
    if (!Array.isArray(files) || files.length !== 1) {
      reasons.push(`PR file list must contain exactly 1 entry (found ${Array.isArray(files) ? files.length : "invalid"}).`);
    } else {
      const [file] = files;
      const match = PLUGIN_FILE_PATTERN.exec(file.filename ?? "");
      if (!match) {
        reasons.push(`Changed file "${file.filename}" is not a top-level plugins/<id>.json file.`);
      } else if (file.status !== "modified") {
        reasons.push(`File "${file.filename}" has status "${file.status}"; only updates to existing plugins ("modified") are eligible.`);
      } else {
        pluginId = match[1];
        pluginFilename = file.filename;
      }
    }
  }

  let fromVersion = null;
  let toVersion = null;
  let hasNetworkPermission = false;

  if (pluginId && pluginFilename) {
    const [publishedResult, previousResult, nextResult] = await Promise.all([
      fetchRawJson(request, repo, "published-ids.json", baseBranch, token),
      fetchRawJson(request, repo, pluginFilename, baseBranch, token),
      fetchRawJson(request, repo, pluginFilename, normalizedSha, token),
    ]);

    if (!publishedResult.ok) {
      reasons.push(publishedResult.error);
    } else if (!Array.isArray(publishedResult.data?.ids) || !publishedResult.data.ids.includes(pluginId)) {
      reasons.push(`Plugin "${pluginId}" is not listed in published-ids.json on ${baseBranch}.`);
    }

    if (!previousResult.ok) reasons.push(previousResult.error);
    if (!nextResult.ok) reasons.push(nextResult.error);

    if (previousResult.ok && nextResult.ok) {
      const previous = previousResult.data;
      const next = nextResult.data;

      const previousShapeErrors = assertSubmissionShape(previous);
      const nextShapeErrors = assertSubmissionShape(next);
      if (previousShapeErrors.length > 0) {
        reasons.push(`Baseline ${pluginFilename} is invalid: ${previousShapeErrors.join("; ")}`);
      }
      if (nextShapeErrors.length > 0) {
        reasons.push(`Updated ${pluginFilename} is invalid: ${nextShapeErrors.join("; ")}`);
      }

      if (previous?.id !== pluginId || next?.id !== pluginId) {
        reasons.push(`Plugin id mismatch for ${pluginFilename}.`);
      }
      if (previous?.status === "revoked" || next?.status === "revoked") {
        reasons.push("Revoked or revocation-changing submissions are never eligible for auto-merge.");
      }

      if (previousShapeErrors.length === 0 && nextShapeErrors.length === 0) {
        fromVersion = previous.verification.version;
        toVersion = next.verification.version;
        hasNetworkPermission = (next.admitted?.permissions ?? []).includes("network")
          || (next.admitted?.networkHosts?.length ?? 0) > 0;

        if (!sameIdentity(previous, next)) {
          reasons.push("Submission changed identity, license, API version, or admitted permissions/networkHosts.");
        }
        if (compareVersions(toVersion, fromVersion) <= 0) {
          reasons.push(`Version must strictly increase (current=${fromVersion}, proposed=${toVersion}).`);
        }
        if (!allowNetwork && hasNetworkPermission) {
          reasons.push("Plugins with network permission are excluded by --no-network.");
        }
      }
    }
  }

  const checksResponse = await githubGet(
    request,
    `https://api.github.com/repos/${repo}/commits/${normalizedSha}/check-runs?per_page=100`,
    { token },
  );
  if (!checksResponse.ok) {
    reasons.push(`Failed to load check runs for ${normalizedSha} (HTTP ${checksResponse.status}).`);
  } else {
    const checksBody = await readJsonBody(checksResponse);
    reasons.push(...evaluateCheckRuns(checksBody.check_runs ?? [], REQUIRED_CHECK_NAME));
  }

  return {
    eligible: reasons.length === 0,
    repo,
    prNumber: parsedPr,
    headSha: normalizedSha,
    pluginId,
    fromVersion,
    toVersion,
    hasNetworkPermission,
    reasons,
  };
};

const readArgs = (argv) => {
  const options = {
    repo: DEFAULT_REPO,
    prNumber: "",
    headSha: "",
    baseBranch: DEFAULT_BASE,
    requireReadyLabel: true,
    allowNetwork: true,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo") options.repo = argv[++index] ?? "";
    else if (arg === "--pr") options.prNumber = argv[++index] ?? "";
    else if (arg === "--head-sha") options.headSha = argv[++index] ?? "";
    else if (arg === "--base") options.baseBranch = argv[++index] ?? "";
    else if (arg === "--no-network") options.allowNetwork = false;
    else if (arg === "--skip-ready-label") options.requireReadyLabel = false;
    else if (arg === "--json") options.json = true;
    else throw new Error(`Unknown argument ${arg}.`);
  }
  return options;
};

if (import.meta.main) {
  const options = readArgs(process.argv.slice(2));
  const result = await evaluateAutoMergeEligibility(options);
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.eligible) {
    const versionPart = result.fromVersion && result.toVersion
      ? ` (${result.fromVersion} -> ${result.toVersion})`
      : "";
    console.log(
      `PASS: PR #${result.prNumber} (${result.pluginId}${versionPart}, head=${result.headSha}) is eligible for auto-merge.`,
    );
  } else {
    console.error(`BLOCKED: PR #${result.prNumber} is not eligible for auto-merge:`);
    for (const reason of result.reasons) {
      console.error(`- ${reason}`);
    }
  }
  if (!result.eligible) process.exit(1);
}
