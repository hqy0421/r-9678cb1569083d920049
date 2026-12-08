import { analyseCapture } from "../attribution/report.js";

function delta(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    return { before, after, change: null, ratio: null };
  }
  return {
    before,
    after,
    change: after - before,
    ratio: before > 0 ? after / before : null
  };
}

function commandMix(rows, owner) {
  const mix = new Map();
  for (const row of rows) {
    if (row.owner === owner) {
      mix.set(row.kind, (mix.get(row.kind) ?? 0) + 1);
    }
  }
  return [...mix.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function compareRuns(saved, live) {
  const reference = analyseCapture(saved);
  const candidate = analyseCapture(live);
  const owners = new Set([...reference.owners, ...candidate.owners].map(item => item.owner));
  const changes = [];
  for (const owner of owners) {
    const before = reference.owners.find(entry => entry.owner === owner);
    const after = candidate.owners.find(entry => entry.owner === owner);
    const referenceMix = commandMix(reference.rows, owner);
    const candidateMix = commandMix(candidate.rows, owner);
    changes.push({
      owner,
      samples: delta(before?.complete ?? 0, after?.complete ?? 0),
      latency: delta(before?.latency.p95 ?? null, after?.latency.p95 ?? null),
      exclusive: delta(before?.exclusive.max ?? null, after?.exclusive.max ?? null),
      shared: delta(before?.shared.max ?? null, after?.shared.max ?? null),
      referenceMix,
      candidateMix
    });
  }
  return {
    reference: reference.id,
    candidate: candidate.id,
    sameManuscript: reference.documentId === candidate.documentId,
    duration: delta(saved.end - saved.start, live.end - live.start),
    changes
  };
}

export function compareDocuments(reference, candidate) {
  const old = new Map(reference.blocks.map((block, index) => [block.id, { block, index }]));
  const differences = [];
  for (const [index, block] of candidate.blocks.entries()) {
    const previous = old.get(block.id);
    if (!previous) {
      differences.push({ kind: "added", id: block.id, index });
      continue;
    }
    old.delete(block.id);
    const fields = [];
    for (const key of ["text", "kind", "depth"]) {
      if (block[key] !== previous.block[key]) {
        fields.push(key);
      }
    }
    if (fields.length || previous.index !== index) {
      differences.push({
        kind: fields.length ? "revised" : "moved",
        id: block.id,
        fields,
        from: previous.index,
        index
      });
    }
  }
  for (const [id, previous] of old) {
    differences.push({ kind: "removed", id, from: previous.index });
  }
  return differences;
}

// ---------------------------------------------------------------------------
// Comparable-archive relative timing review
//
// The release owner selects exactly one sealed local archive as the control.
// A current edit may be compared only with an archive sample that matches on
// manuscript (documentId), target paragraph (target), command (kind) and the
// two comparability tiers derived from the PRE-EDIT manuscript state:
//   * blockCount  - number of blocks in the manuscript before the edit
//   * targetLength - UTF-16 length of the targeted block before the edit
// Different tiers on either dimension never form a pair.
//
// Repeated edits on the same paragraph and tier are paired one-to-one in
// sequence order: every archive sample backs at most one current edit, so
// reference evidence is never reused.  Every paired edit is judged on its
// own; a single pair that regresses beyond the relative limit fails the
// review and improvements in other pairs can never offset it.  When no
// reference archive is selected the caller keeps using evaluateBudget's
// absolute budget path unchanged.
// ---------------------------------------------------------------------------

export const BLOCK_TIER_EDGES = Object.freeze([16, 128]);
export const LENGTH_TIER_EDGES = Object.freeze([40, 160]);
export const BLOCK_TIER_IDS = Object.freeze(["compact", "standard", "large"]);
export const LENGTH_TIER_IDS = Object.freeze(["short", "medium", "long"]);
export const DEFAULT_RELATIVE_LIMITS = Object.freeze({ ratioLimit: 1.5, deltaLimit: null });

function bucketIndex(value, edges) {
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  for (let index = 0; index < edges.length; index += 1) {
    if (value <= edges[index]) {
      return index;
    }
  }
  return edges.length;
}

function tierBand(value, edges, ids, dimension) {
  const index = bucketIndex(value, edges);
  if (index === null) {
    return null;
  }
  const minimum = index === 0 ? 1 : edges[index - 1] + 1;
  const maximum = index === edges.length ? null : edges[index];
  return Object.freeze({ dimension, index, id: ids[index], min: minimum, max: maximum });
}

export function blockScaleTier(blockCount, edges = BLOCK_TIER_EDGES) {
  return tierBand(blockCount, edges, BLOCK_TIER_IDS, "blockCount");
}

export function paragraphLengthTier(targetLength, edges = LENGTH_TIER_EDGES) {
  return tierBand(targetLength, edges, LENGTH_TIER_IDS, "targetLength");
}

// Accepts either an operation/sample object ({ blockCount, targetLength })
// or positional (blockCount, targetLength).
export function comparabilityTier(input, targetLengthArg, bounds = {}) {
  let blockCount;
  let targetLength;
  if (input !== null && typeof input === "object") {
    blockCount = input.blockCount;
    targetLength = input.targetLength ?? input.originalLength ?? input.length;
    if (targetLength === undefined) {
      targetLength = targetLengthArg;
    }
  } else {
    blockCount = input;
    targetLength = targetLengthArg;
  }
  const blockEdges = bounds.blockCount ?? bounds.blockCountEdges ?? BLOCK_TIER_EDGES;
  const lengthEdges = bounds.targetLength ?? bounds.length ?? bounds.lengthEdges ?? LENGTH_TIER_EDGES;
  const block = blockScaleTier(blockCount, blockEdges);
  const length = paragraphLengthTier(targetLength, lengthEdges);
  return Object.freeze({
    blockCount: block,
    targetLength: length,
    scale: block?.id ?? "unknown",
    length: length?.id ?? "unknown",
    key: (block?.index ?? "unknown") + ":" + (length?.index ?? "unknown")
  });
}

export const tierOf = comparabilityTier;

export function sameComparabilityTier(left, right, bounds) {
  return comparabilityTier(left, undefined, bounds).key ===
    comparabilityTier(right, undefined, bounds).key;
}

export function normalizeRelativeLimits(options = {}) {
  let ratioLimit = options.ratioLimit ?? options.maxRatio ?? options.regressionRatio ?? options.ratio;
  if (options.tolerance !== undefined && options.tolerance !== null) {
    ratioLimit = 1 + options.tolerance;
  }
  if (ratioLimit === undefined || ratioLimit === null) {
    ratioLimit = DEFAULT_RELATIVE_LIMITS.ratioLimit;
  }
  if (!Number.isFinite(ratioLimit) || ratioLimit <= 0) {
    throw new RangeError("Relative ratio limit must be a positive number");
  }
  let deltaLimit = options.deltaLimit ?? options.regressionMs ?? options.maxDeltaMs ??
    DEFAULT_RELATIVE_LIMITS.deltaLimit;
  if (deltaLimit !== null && (!Number.isFinite(deltaLimit) || deltaLimit < 0)) {
    throw new RangeError("Relative delta limit must be a non-negative number");
  }
  return Object.freeze({ ratioLimit, deltaLimit });
}

// An archive record ({ run, document, ... }) or a raw sealed run.
export function comparisonRun(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (value.run && typeof value.run === "object" && (Array.isArray(value.run.operations) || value.run.id)) {
    return value.run;
  }
  if (Array.isArray(value.operations) || value.id) {
    return value;
  }
  return null;
}

export function comparableEditSamples(run, options = {}) {
  const metric = options.metric ?? "elapsed";
  const report = options.report ?? analyseCapture(run);
  const operations = new Map((run.operations ?? []).map(operation => [operation.id, operation]));
  return report.rows.map(row => {
    const operation = operations.get(row.id) ?? {};
    const tier = comparabilityTier(operation);
    const raw = row[metric];
    const value = Number.isFinite(raw) ? raw : null;
    return {
      sampleKey: run.id + "#" + row.id,
      runId: run.id,
      editId: row.id,
      kind: row.kind,
      owner: row.owner,
      target: row.target,
      documentId: run.documentId,
      blockCount: Number.isFinite(operation.blockCount) ? operation.blockCount : null,
      targetLength: Number.isFinite(operation.targetLength) ? operation.targetLength : null,
      tier,
      metric,
      value,
      complete: row.complete === true,
      elapsed: row.elapsed,
      handler: row.handler,
      exclusive: row.exclusive,
      shared: row.shared
    };
  });
}

function comparabilityGroupKey(sample) {
  return [sample.documentId, sample.target, sample.kind, sample.tier.key].join("\u0000");
}

function timingDelta(candidateValue, referenceValue) {
  const change = candidateValue - referenceValue;
  let ratio;
  if (referenceValue > 0) {
    ratio = candidateValue / referenceValue;
  } else {
    ratio = candidateValue > 0 ? Number.POSITIVE_INFINITY : 1;
  }
  return { reference: referenceValue, candidate: candidateValue, change, ratio };
}

export function isBeyondRelativeLimit(delta, limits) {
  if (limits.deltaLimit !== null && Number.isFinite(delta.change) && delta.change > limits.deltaLimit) {
    return true;
  }
  if (limits.ratioLimit !== null) {
    if (!Number.isFinite(delta.ratio)) {
      // A positive cost measured against a zero baseline is an unbounded regression.
      return delta.change > 0;
    }
    if (delta.ratio > limits.ratioLimit) {
      return true;
    }
  }
  return false;
}

function createComparisonPair(candidate, reference, limits) {
  const delta = timingDelta(candidate.value, reference.value);
  const regressed = delta.change > 0;
  const exceeded = regressed && isBeyondRelativeLimit(delta, limits);
  return {
    id: candidate.sampleKey + "~" + reference.sampleKey,
    group: {
      documentId: candidate.documentId,
      target: candidate.target,
      kind: candidate.kind,
      tierKey: candidate.tier.key,
      tier: candidate.tier
    },
    candidate,
    reference,
    delta,
    regressed,
    exceeded,
    limit: { ...limits }
  };
}

// One-to-one pairing within (manuscript, paragraph, command, tier) groups.
// Candidates are taken in edit order and each receives the earliest unused
// reference sample in its group; reference samples never appear twice.
export function pairComparableEdits(referenceInput, candidateInput, options = {}) {
  const limits = options.limits ?? normalizeRelativeLimits(options);
  const metric = options.metric ?? "elapsed";
  const referenceRun = comparisonRun(referenceInput);
  const candidateRun = comparisonRun(candidateInput);
  if (!referenceRun || !candidateRun) {
    throw new TypeError("Both a reference archive and a current recording run are required");
  }
  const referenceAll = comparableEditSamples(referenceRun, { metric, report: options.referenceReport });
  const candidateAll = comparableEditSamples(candidateRun, { metric, report: options.candidateReport });
  const referencePool = referenceAll.filter(sample => sample.value !== null);
  const candidatePool = candidateAll.filter(sample => sample.value !== null);

  const groups = new Map();
  for (const sample of referencePool) {
    const key = comparabilityGroupKey(sample);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(sample);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.editId - b.editId || a.runId.localeCompare(b.runId));
  }

  const usedReference = new Set();
  const pairs = [];
  const unmatched = [];
  for (const candidate of [...candidatePool].sort((a, b) => a.editId - b.editId)) {
    const group = groups.get(comparabilityGroupKey(candidate)) ?? [];
    const reference = group.find(sample => !usedReference.has(sample.sampleKey)) ?? null;
    if (!reference) {
      unmatched.push(candidate);
      continue;
    }
    usedReference.add(reference.sampleKey);
    pairs.push(createComparisonPair(candidate, reference, limits));
  }

  const pairedReferenceKeys = new Set(pairs.map(pair => pair.reference.sampleKey));
  const unusedReferences = referencePool.filter(sample => !pairedReferenceKeys.has(sample.sampleKey));
  const unmeasured = candidateAll.filter(sample => sample.value === null);
  const referenceKeys = pairs.map(pair => pair.reference.sampleKey);
  const referenceReuse = referenceKeys.length - new Set(referenceKeys).size;

  return {
    sameManuscript: referenceRun.documentId === candidateRun.documentId,
    metric,
    pairs,
    unmatched,
    unmeasured,
    unusedReferences,
    referenceSamples: referenceAll.length,
    candidateSamples: candidateAll.length,
    measurableReferenceSamples: referencePool.length,
    measurableCandidateSamples: candidatePool.length,
    referenceReuse
  };
}

export const matchComparableEdits = pairComparableEdits;
export const pairSamples = pairComparableEdits;

function relativeRegressionReason(pair) {
  return {
    status: "block",
    code: "relative-regression",
    owner: pair.candidate.owner,
    kind: pair.candidate.kind,
    target: pair.candidate.target,
    candidateId: pair.candidate.editId,
    referenceId: pair.reference.editId,
    referenceRunId: pair.reference.runId,
    metric: pair.candidate.metric,
    observed: pair.delta.candidate,
    reference: pair.delta.reference,
    change: pair.delta.change,
    ratio: Number.isFinite(pair.delta.ratio) ? pair.delta.ratio : null,
    ratioLimit: pair.limit.ratioLimit,
    deltaLimit: pair.limit.deltaLimit
  };
}

// Full relative review decision.  Status is block as soon as ANY paired edit
// exceeds its limit; improvements elsewhere are never aggregated away.
export function evaluateRelativeComparison(referenceInput, candidateInput, options = {}) {
  const limits = normalizeRelativeLimits(options);
  const referenceRun = comparisonRun(referenceInput);
  const candidateRun = comparisonRun(candidateInput);
  const match = pairComparableEdits(referenceInput, candidateInput, { ...options, limits });
  const reasons = [];

  if (!referenceRun || !candidateRun) {
    reasons.push({ status: "hold", code: "relative-missing-run" });
  } else if (!match.sameManuscript) {
    reasons.push({
      status: "hold",
      code: "relative-different-manuscript",
      referenceId: referenceRun.id ?? null,
      candidateId: candidateRun.id ?? null,
      referenceDocumentId: referenceRun.documentId ?? null,
      candidateDocumentId: candidateRun.documentId ?? null
    });
  } else {
    for (const pair of match.pairs) {
      if (pair.exceeded) {
        reasons.push(relativeRegressionReason(pair));
      }
    }
    if (match.unmatched.length) {
      reasons.push({
        status: "hold",
        code: "relative-unmatched",
        ids: match.unmatched.map(sample => sample.editId),
        targets: [...new Set(match.unmatched.map(sample => sample.target))],
        count: match.unmatched.length
      });
    }
    if (match.measurableCandidateSamples === 0) {
      reasons.push({ status: "hold", code: "relative-no-measurement", candidateId: candidateRun.id });
    } else if (!match.pairs.length) {
      reasons.push({
        status: "hold",
        code: "relative-no-pairs",
        referenceId: referenceRun.id,
        candidateId: candidateRun.id
      });
    }
    if (match.referenceReuse > 0) {
      // Defensive: the matcher guarantees one use per reference sample.
      reasons.push({ status: "block", code: "relative-reference-reuse", count: match.referenceReuse });
    }
  }

  const blocked = reasons.some(reason => reason.status === "block");
  const status = blocked ? "block" : reasons.length ? "hold" : "pass";
  return {
    format: "inputspan/relative-comparison-v1",
    status,
    limits,
    tiers: Object.freeze({
      blockCountEdges: BLOCK_TIER_EDGES,
      targetLengthEdges: LENGTH_TIER_EDGES,
      blockTierIds: BLOCK_TIER_IDS,
      lengthTierIds: LENGTH_TIER_IDS
    }),
    reference: referenceRun ? {
      id: referenceRun.id ?? null,
      label: referenceRun.label ?? null,
      documentId: referenceRun.documentId ?? null
    } : null,
    candidate: candidateRun ? {
      id: candidateRun.id ?? null,
      label: candidateRun.label ?? null,
      documentId: candidateRun.documentId ?? null
    } : null,
    sameManuscript: match.sameManuscript,
    metric: match.metric,
    pairs: match.pairs,
    unmatched: match.unmatched,
    unmeasured: match.unmeasured,
    unusedReferences: match.unusedReferences,
    totals: {
      referenceSamples: match.referenceSamples,
      candidateSamples: match.candidateSamples,
      measurableCandidates: match.measurableCandidateSamples,
      paired: match.pairs.length,
      unmatched: match.unmatched.length,
      unmeasured: match.unmeasured.length,
      regressions: match.pairs.filter(pair => pair.regressed).length,
      exceeded: match.pairs.filter(pair => pair.exceeded).length,
      referenceReuse: match.referenceReuse
    },
    reasons
  };
}

export const compareRelativeTiming = evaluateRelativeComparison;
export const reviewRelativeTiming = evaluateRelativeComparison;
export const comparePairedEdits = evaluateRelativeComparison;
