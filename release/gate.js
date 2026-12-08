import { readPolicy } from "./policy.js";

function reason(status, code, fields = {}) {
  return { status, code, ...fields };
}

function inspectOwner(owner, limits, summary) {
  const results = [];
  const count = summary?.complete ?? 0;
  if (count < limits.minimum) {
    results.push(reason("hold", "sample-count", {
      owner,
      observed: count,
      limit: limits.minimum
    }));
  }
  if (!summary) {
    return results;
  }
  const measures = {
    latency: summary.latency.p95,
    exclusive: summary.exclusive.max,
    shared: summary.shared.max
  };
  for (const [metric, observed] of Object.entries(measures)) {
    if (observed !== null && observed > limits[metric]) {
      results.push(reason("block", "over-budget", {
        owner,
        metric,
        observed,
        limit: limits[metric]
      }));
    }
  }
  return results;
}

export function combineBudgetDecision(decision, comparison) {
  if (!comparison) {
    return decision;
  }
  const reasons = [...decision.reasons, ...(comparison.reasons ?? [])];
  const blocked = reasons.some(item => item.status === "block");
  return {
    status: blocked ? "block" : reasons.length ? "hold" : "pass",
    policy: decision.policy,
    evidence: decision.evidence,
    revision: decision.revision,
    reasons,
    reference: comparison.reference?.id ?? null,
    comparisonStatus: comparison.status ?? null
  };
}

export function evaluateBudget(report, input, document, comparison = null) {
  const policy = readPolicy(input);
  const reasons = [];
  if (!report) {
    reasons.push(reason("hold", "no-recording"));
  } else {
    if (report.state !== "sealed") {
      reasons.push(reason("hold", "still-recording"));
    }
    if (report.documentId !== document.id || report.lastRevision !== document.revision) {
      reasons.push(reason("hold", "different-revision"));
    }
    if (report.lost > 0) {
      reasons.push(reason("hold", "lost-records", { observed: report.lost }));
    }
    if (!report.capabilities.longtask || !report.capabilities.event) {
      reasons.push(reason("hold", "missing-observer"));
    }
    if (!report.rows.length) {
      reasons.push(reason("hold", "empty-recording"));
    }
    const incomplete = report.rows.filter(row => !row.complete);
    if (incomplete.length) {
      reasons.push(reason("hold", "unconfirmed-edit", {
        ids: incomplete.map(row => row.id)
      }));
    }
    for (const [owner, limits] of Object.entries(policy.owners)) {
      const summary = report.owners.find(item => item.owner === owner);
      reasons.push(...inspectOwner(owner, limits, summary));
    }
  }
  const blocked = reasons.some(item => item.status === "block");
  const decision = {
    status: blocked ? "block" : reasons.length ? "hold" : "pass",
    policy: policy.name,
    evidence: report?.id ?? null,
    revision: document.revision,
    reasons
  };
  return comparison ? combineBudgetDecision(decision, comparison) : decision;
}

export function explainReason(item) {
  switch (item.code) {
    case "sample-count":
      return item.owner + " needs " + item.limit + " completed edits; found " + item.observed;
    case "over-budget":
      return item.owner + " " + item.metric + " " + item.observed.toFixed(1) +
        " ms exceeds " + item.limit + " ms";
    case "lost-records":
      return item.observed + " evidence entries were dropped";
    case "unconfirmed-edit":
      return "No trusted, confirmed result for edits " + item.ids.join(", ");
    case "different-revision":
      return "The current draft differs from the recording end revision";
    case "still-recording":
      return "Finish recording before issuing an edition";
    case "missing-observer":
      return "This recording lacks native event or long-task observation";
    case "empty-recording":
      return "The recording contains no manuscript changes";
    case "no-recording":
      return "Record a manuscript edit to check the release budget";
    case "relative-different-manuscript":
      return "The selected archive is from manuscript " + (item.referenceDocumentId ?? "?") +
        " but the current recording is " + (item.candidateDocumentId ?? "?") +
        "; a control must use the same draft";
    case "relative-no-pairs":
      return "The selected archive has no same-manuscript, same-paragraph, same-command, same-tier sample for this recording";
    case "relative-no-measurement":
      return "The current recording has no confirmed timing to compare against the selected archive";
    case "relative-unmatched":
      return "Current edit(s) " + (item.ids ?? []).join(", ") +
        " have no distinct matching archive sample in the same paragraph and tier; repeated edits need separate reference evidence";
    case "relative-reference-reuse":
      return "A reference sample was paired more than once";
    case "relative-missing-run":
      return "The archive reference or current recording is unavailable";
    case "relative-regression": {
      const ratio = item.ratio === null || item.ratio === undefined || !Number.isFinite(item.ratio)
        ? "unbounded"
        : item.ratio.toFixed(2) + "x";
      const limit = item.ratioLimit === null || item.ratioLimit === undefined
        ? "absolute"
        : Number(item.ratioLimit).toFixed(2) + "x";
      const observed = Number.isFinite(item.observed) ? item.observed.toFixed(1) : "unknown";
      const reference = Number.isFinite(item.reference) ? item.reference.toFixed(1) : "unknown";
      return "Relative regression on edit #" + item.candidateId + " " + (item.kind ?? "command") +
        " in block " + (item.target ?? "?") + ": " + observed + " ms vs archive sample #" +
        item.referenceId + " at " + reference + " ms (" + ratio +
        "); the " + limit + " comparable limit is exceeded and other pairs cannot offset it";
    }
    default:
      throw new Error("Unknown budget finding " + item.code);
  }
}
