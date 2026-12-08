import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  comparabilityTier,
  blockScaleTier,
  paragraphLengthTier,
  pairComparableEdits,
  evaluateRelativeComparison,
  normalizeRelativeLimits
} from "../archive/compare.js";
import { evaluateRelativeComparison as viaRelativeEntry } from "../archive/relative.js";
import { evaluateRelativeComparison as viaComparisonEntry } from "../archive/comparison.js";
import { archiveRecord } from "../archive/evidence.js";
import { analyseCapture } from "../attribution/report.js";
import { evaluateBudget, combineBudgetDecision, explainReason } from "../release/gate.js";
import { issueEdition } from "../release/edition.js";
import { presetPolicy } from "../release/policy.js";
import { commandInfo } from "../editor/commands.js";
import { EditingSession } from "../editor/session.js";
import { CaptureRecorder } from "../capture/recorder.js";

const rehearsal = () => presetPolicy("rehearsal");

// Builds a sealed-v1 operation whose preview elapsed equals `spec.elapsed`.
function editOp(runId, ordinal, spec = {}) {
  const kind = spec.kind ?? "replace";
  const info = commandInfo(kind);
  const elapsed = spec.elapsed ?? 40;
  const target = spec.target ?? "block-a";
  const before = spec.before ?? ordinal - 1;
  const after = spec.after ?? ordinal;
  const inputTime = 100 + ordinal * 1000;
  const dispatch = inputTime + 2;
  const committed = dispatch + 4;
  const observed = inputTime + elapsed;
  return {
    id: ordinal,
    run: runId,
    kind,
    owner: spec.owner ?? info.owner,
    target,
    touched: spec.touched ?? [target],
    before,
    after,
    blockCount: spec.blockCount ?? 5,
    targetLength: spec.targetLength ?? 50,
    dispatch,
    committed,
    input: { name: spec.inputName ?? "keydown", trusted: true, time: inputTime, clock: "dom" },
    receipt: {
      status: "frame",
      revision: after,
      queued: committed,
      firstFrame: committed + 4,
      renderStart: committed + 6,
      applied: committed + 8,
      nextFrame: observed,
      observed
    }
  };
}

function makeRun(spec = {}) {
  const id = spec.id ?? "run-" + (spec.documentId ?? "draft");
  const operations = spec.operations ?? [];
  const firstRevision = spec.firstRevision ?? 0;
  return {
    version: 1,
    id,
    label: spec.label ?? id,
    state: "sealed",
    documentId: spec.documentId ?? "draft",
    firstRevision,
    lastRevision: spec.lastRevision ?? firstRevision + operations.length,
    origin: 1000,
    start: 0,
    end: 5000 + operations.length,
    capabilities: { event: true, longtask: true },
    omittedNative: 0,
    omittedEdits: 0,
    dropped: {},
    native: [],
    operations
  };
}

function manuscriptFor(run, blockIds = ["block-a", "block-b"]) {
  return {
    id: run.documentId,
    title: "Fixture draft",
    revision: run.lastRevision,
    blocks: blockIds.map((id, index) => ({
      id,
      kind: "paragraph",
      depth: 0,
      text: "Fixture paragraph number " + index + " with enough characters to be a real block."
    }))
  };
}

// Same paragraph / command / tier group: 5 blocks and ~50-char original text
// lands in compact(0) x medium(1) under the default edges.
function repeatedRun(id, timings, overrides = {}) {
  return makeRun({
    id,
    documentId: overrides.documentId ?? "draft",
    operations: timings.map((elapsed, index) => editOp(id, index + 1, {
      elapsed,
      target: overrides.target ?? "block-a",
      kind: overrides.kind ?? "replace",
      blockCount: overrides.blockCount ?? 50,
      targetLength: overrides.targetLength ?? 100
    }))
  });
}

test("comparability tiers come from pre-edit block count and original paragraph length", () => {
  assert.equal(blockScaleTier(5).id, "compact");
  assert.equal(blockScaleTier(16).index, 0);
  assert.equal(blockScaleTier(17).index, 1);
  assert.equal(blockScaleTier(128).index, 1);
  assert.equal(blockScaleTier(129).id, "large");
  assert.equal(paragraphLengthTier(24).id, "short");
  assert.equal(paragraphLengthTier(40).index, 0);
  assert.equal(paragraphLengthTier(41).index, 1);
  assert.equal(paragraphLengthTier(160).index, 1);
  assert.equal(paragraphLengthTier(161).id, "long");

  assert.equal(comparabilityTier({ blockCount: 5, targetLength: 24 }).key, "0:0");
  assert.equal(comparabilityTier({ blockCount: 432, targetLength: 26 }).key, "2:0");
  assert.equal(comparabilityTier({ blockCount: 5, targetLength: 118 }).key, "0:1");
  // Positional form and missing data degrade to an explicit unknown tier.
  assert.equal(comparabilityTier(432, 250).key, "2:2");
  assert.equal(comparabilityTier({}).key, "unknown:unknown");
});

test("different manuscript, paragraph, command or tier never pair", () => {
  const reference = repeatedRun("ref-tier", [100], { blockCount: 50, targetLength: 100 });

  const differentLength = repeatedRun("cur-length", [100], { blockCount: 50, targetLength: 20 });
  assert.equal(pairComparableEdits(reference, differentLength).pairs.length, 0);
  assert.equal(pairComparableEdits(reference, differentLength).unmatched.length, 1);

  const differentScale = repeatedRun("cur-scale", [100], { blockCount: 432, targetLength: 100 });
  assert.equal(pairComparableEdits(reference, differentScale).pairs.length, 0);

  const differentParagraph = repeatedRun("cur-block", [100], { target: "block-b" });
  assert.equal(pairComparableEdits(reference, differentParagraph).pairs.length, 0);

  const differentCommand = repeatedRun("cur-command", [100], { kind: "heading" });
  assert.equal(pairComparableEdits(reference, differentCommand).pairs.length, 0);

  const otherManuscript = repeatedRun("cur-doc", [100], { documentId: "survey-ledger" });
  const match = pairComparableEdits(reference, otherManuscript);
  assert.equal(match.sameManuscript, false);
  assert.equal(match.pairs.length, 0);

  const decision = evaluateRelativeComparison(reference, otherManuscript);
  assert.equal(decision.status, "hold");
  assert.ok(decision.reasons.some(reason => reason.code === "relative-different-manuscript"));
  assert.match(explainReason(decision.reasons[0]), /same draft/);
});

test("repeated same-paragraph same-tier edits each get a distinct reference sample", () => {
  const reference = repeatedRun("ref-repeat", [100, 100, 100]);
  const candidate = repeatedRun("cur-repeat", [200, 40]);

  const match = pairComparableEdits(reference, candidate);
  assert.equal(match.pairs.length, 2);
  assert.deepEqual(match.pairs.map(pair => pair.candidate.editId), [1, 2]);
  assert.deepEqual(match.pairs.map(pair => pair.reference.editId), [1, 2]);
  const referenceKeys = match.pairs.map(pair => pair.reference.sampleKey);
  assert.equal(new Set(referenceKeys).size, referenceKeys.length, "reference credentials must not be reused");
  assert.equal(match.referenceReuse, 0);
  assert.equal(match.unmatched.length, 0);
  assert.deepEqual(match.unusedReferences.map(sample => sample.editId), [3]);

  // More candidate edits than archive samples: the excess is unmatched, never reused.
  const scarceReference = repeatedRun("ref-scarce", [100, 100]);
  const manyCandidate = repeatedRun("cur-many", [100, 100, 100]);
  const second = pairComparableEdits(scarceReference, manyCandidate);
  assert.equal(second.pairs.length, 2);
  assert.deepEqual(second.pairs.map(pair => pair.reference.editId), [1, 2]);
  assert.deepEqual(second.unmatched.map(sample => sample.editId), [3]);
  assert.equal(second.referenceReuse, 0);

  // A same-paragraph sample in another tier is not a fallback for the extra edit.
  const mixedReference = makeRun({
    id: "ref-mixed",
    operations: [
      editOp("ref-mixed", 1, { elapsed: 100, blockCount: 50, targetLength: 100 }),
      editOp("ref-mixed", 2, { elapsed: 100, blockCount: 5, targetLength: 20 })
    ]
  });
  const twoSameTier = repeatedRun("cur-two", [100, 100], { blockCount: 50, targetLength: 100 });
  const third = pairComparableEdits(mixedReference, twoSameTier);
  assert.equal(third.pairs.length, 1);
  assert.equal(third.pairs[0].reference.editId, 1);
  assert.deepEqual(third.unmatched.map(sample => sample.editId), [2]);
});

test("one paired regression over limit blocks despite large improvements elsewhere", () => {
  const reference = repeatedRun("ref-offset", [100, 100]);
  // c1 is 1.60x its reference (past the default 1.50x); c2 is a strong improvement.
  const candidate = repeatedRun("cur-offset", [160, 20]);

  const decision = evaluateRelativeComparison(reference, candidate);
  assert.equal(decision.status, "block");
  assert.equal(decision.totals.exceeded, 1);
  assert.equal(decision.totals.paired, 2);

  const bad = decision.pairs.find(pair => pair.candidate.editId === 1);
  const good = decision.pairs.find(pair => pair.candidate.editId === 2);
  assert.equal(bad.exceeded, true);
  assert.ok(Math.abs(bad.delta.ratio - 1.6) < 1e-9);
  assert.equal(good.exceeded, false);
  assert.equal(good.regressed, false);

  const blocks = decision.reasons.filter(reason => reason.status === "block");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].code, "relative-regression");
  assert.equal(blocks[0].candidateId, 1);
  assert.match(explainReason(blocks[0]), /cannot offset it/);

  // The naive aggregate view (net change / mean ratio) would look like an
  // improvement; the per-pair any-rule still blocks.
  const netChange = decision.pairs.reduce((total, pair) => total + pair.delta.change, 0);
  const meanRatio = decision.pairs.reduce((total, pair) => total + pair.delta.ratio, 0) / decision.pairs.length;
  assert.ok(netChange < 0 && meanRatio < 1, "fixture must be a net improvement on average");

  // A modest slowdown inside the limit together with an improvement passes.
  const within = evaluateRelativeComparison(reference, repeatedRun("cur-within", [140, 20]));
  assert.equal(within.status, "pass");
  assert.equal(within.reasons.length, 0);
  assert.equal(within.pairs[0].exceeded, false);
});

test("relative limits are configurable by ratio, tolerance and absolute delta", () => {
  const reference = repeatedRun("ref-limits", [100]);
  const candidate = repeatedRun("cur-limits", [160]);

  assert.equal(evaluateRelativeComparison(reference, candidate, { ratioLimit: 2 }).status, "pass");
  assert.equal(evaluateRelativeComparison(reference, candidate, { tolerance: 0.25 }).status, "block");
  assert.equal(normalizeRelativeLimits({ tolerance: 0.5 }).ratioLimit, 1.5);

  // 140 vs 100 is 1.4x (inside the default ratio) but +40 ms exceeds a 30 ms delta.
  const close = repeatedRun("cur-close", [140]);
  assert.equal(evaluateRelativeComparison(reference, close, { deltaLimit: 30 }).status, "block");
  assert.equal(evaluateRelativeComparison(reference, close, { deltaLimit: 100 }).status, "pass");
  assert.throws(() => normalizeRelativeLimits({ ratioLimit: 0 }), /positive/);
});

test("missing comparable evidence holds rather than invents pairs", () => {
  const reference = repeatedRun("ref-empty", [100]);
  const noMatch = makeRun({ id: "cur-nomatch", operations: [
    editOp("cur-nomatch", 1, { elapsed: 100, target: "other-block" })
  ] });
  const decision = evaluateRelativeComparison(reference, noMatch);
  assert.equal(decision.status, "hold");
  assert.ok(decision.reasons.some(reason => reason.code === "relative-no-pairs"));

  const incomplete = makeRun({ id: "cur-incomplete", operations: [
    editOp("cur-incomplete", 1, { elapsed: 100 })
  ].map(op => ({ ...op, receipt: null })) });
  const incompleteDecision = evaluateRelativeComparison(reference, incomplete);
  assert.equal(incompleteDecision.status, "hold");
  assert.ok(incompleteDecision.reasons.some(reason => reason.code === "relative-no-measurement"));

  // Every new reason code has a human-readable explanation.
  for (const code of ["relative-different-manuscript", "relative-no-pairs",
    "relative-no-measurement", "relative-unmatched", "relative-reference-reuse",
    "relative-missing-run", "relative-regression"]) {
    assert.doesNotThrow(() => explainReason({ code, candidateId: 1, referenceId: 2, kind: "replace",
      target: "b", observed: 10, reference: 5, ratio: 2, ratioLimit: 1.5 }));
  }
});

test("without a selected reference the absolute budget path is unchanged", () => {
  const run = repeatedRun("absolute-run", [40]);
  const draft = manuscriptFor(run);
  const policy = rehearsal();
  const absolute = evaluateBudget(null, policy, draft);
  assert.equal(absolute.status, "hold");
  assert.ok(absolute.reasons.some(reason => reason.code === "no-recording"));

  const report = analyseCapture(run);
  const decision = evaluateBudget(report, policy, draft);
  assert.equal(decision.status, "pass");
  assert.equal(combineBudgetDecision(decision, null), decision);

  const badComparison = evaluateRelativeComparison(
    repeatedRun("absolute-ref", [100]),
    repeatedRun("absolute-cur", [220])
  );
  assert.equal(badComparison.status, "block");
  const combined = combineBudgetDecision(decision, badComparison);
  assert.equal(combined.status, "block");
  assert.ok(combined.reasons.some(reason => reason.code === "relative-regression"));
  // evaluateBudget accepts a precomputed comparison as its optional fourth argument.
  assert.equal(evaluateBudget(report, policy, draft, badComparison).status, "block");
});

test("archive records pair end-to-end and edition issuance enforces the comparison", async () => {
  const referenceRun = repeatedRun("archive-ref", [100, 100]);
  const referenceDraft = manuscriptFor(referenceRun);
  const referenceRecord = archiveRecord(referenceRun, referenceDraft, rehearsal());
  assert.equal(referenceRecord.id, "archive-ref");

  const goodRun = repeatedRun("archive-good", [90, 80]);
  const goodDraft = manuscriptFor(goodRun);
  const goodRecord = archiveRecord(goodRun, goodDraft, rehearsal());

  const goodComparison = evaluateRelativeComparison(referenceRecord, goodRecord);
  assert.equal(goodComparison.status, "pass");
  assert.equal(goodComparison.totals.paired, 2);
  assert.deepEqual(goodComparison.pairs.map(pair => pair.reference.editId), [1, 2]);

  const goodEdition = await issueEdition(goodDraft, goodRun, rehearsal(), { comparison: goodComparison });
  assert.equal(goodEdition.approval.decision.status, "pass");
  assert.equal(goodEdition.approval.comparison.status, "pass");
  assert.equal(goodEdition.approval.comparison.reference.id, "archive-ref");

  // Default call shape (no reference selected) keeps the old approval shape.
  const plainEdition = await issueEdition(goodDraft, goodRun, rehearsal());
  assert.equal(plainEdition.approval.comparison, null);

  const badRun = repeatedRun("archive-bad", [220, 30]);
  const badDraft = manuscriptFor(badRun);
  const badComparison = evaluateRelativeComparison(referenceRecord, badRun);
  assert.equal(badComparison.status, "block");
  await assert.rejects(
    issueEdition(badDraft, badRun, rehearsal(), { comparison: badComparison }),
    /cannot offset it/
  );
  // The absolute budget alone would pass with the generous rehearsal profile.
  const absoluteDecision = evaluateBudget(analyseCapture(badRun), rehearsal(), badDraft);
  assert.equal(absoluteDecision.status, "pass");
});

test("the recorder already carries the pre-edit tier fields consumed by pairing", async () => {
  const sample = JSON.parse(await readFile(new URL("../samples/field-notes.json", import.meta.url), "utf8"));
  const session = new EditingSession(sample);
  const timeline = { start: () => ({ event: true, longtask: true }), drain() {}, stop: () => ({}) };
  const recorder = new CaptureRecorder({ clock: { now: () => 1000, timeOrigin: 0 }, timeline });
  recorder.start(session.document, "tier provenance");
  const originalLength = session.document.blocks[0].text.length;
  const command = { kind: "replace", text: session.document.blocks[0].text + "e", target: session.focus };
  const input = { name: "keydown", trusted: true, time: 900, clock: "dom" };
  const ticket = recorder.begin(input, command, session.document);
  assert.equal(ticket.blockCount, sample.blocks.length);
  assert.equal(ticket.targetLength, originalLength);
  const edit = session.dispatch(command);
  const key = recorder.commit(ticket, edit);
  recorder.acknowledge(key, {
    status: "frame", revision: edit.document.revision,
    queued: 1000, firstFrame: 1004, renderStart: 1006, applied: 1008,
    nextFrame: 1030, observed: 1030
  });
  const run = await recorder.finish({ settle: async () => {} });
  assert.equal(run.state, "sealed");
  assert.equal(run.operations[0].blockCount, sample.blocks.length);
  assert.equal(run.operations[0].targetLength, originalLength);

  const comparison = evaluateRelativeComparison(run, run);
  assert.equal(comparison.status, "pass");
  assert.equal(comparison.totals.paired, 1);
  assert.equal(comparison.pairs[0].candidate.tier.key, comparison.pairs[0].reference.tier.key);

  // Compatibility entry modules expose the same implementation.
  assert.equal(viaRelativeEntry, evaluateRelativeComparison);
  assert.equal(viaComparisonEntry, evaluateRelativeComparison);
});
