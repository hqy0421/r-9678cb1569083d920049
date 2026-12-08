import { explainReason } from "../release/gate.js";
import { BLOCK_TIER_EDGES, LENGTH_TIER_EDGES } from "../archive/relative.js";
import { element, button, dataTable, ms } from "./dom.js";

function ratioText(ratio) {
  if (!Number.isFinite(ratio)) {
    return "unbounded";
  }
  return ratio.toFixed(2) + "x";
}

function tierText(tier) {
  if (!tier) {
    return "Unknown tier";
  }
  const band = band => {
    if (!band) {
      return "unknown";
    }
    return band.id + " (" + band.min + (band.max === null ? "+" : "–" + band.max) + ")";
  };
  return band(tier.blockCount) + " blocks · " + band(tier.targetLength) + " chars";
}

function verdictCell(pair) {
  if (pair.exceeded) {
    return element("strong", { text: "Regression over limit", className: "verdict-bad" });
  }
  if (pair.regressed) {
    return element("span", { text: "Slower, within limit", className: "verdict-warn" });
  }
  return element("span", { text: "No regression", className: "verdict-ok" });
}

// Renders the tiered, one-to-one archive comparison for the current sealed run.
export class ComparisonPane {
  #body;
  #clear;
  #onClear;

  constructor(root, { onClear } = {}) {
    this.#onClear = onClear;
    this.#body = element("div", { id: "comparison-body" });
    this.#clear = button("Clear reference", () => this.#onClear?.(), {
      id: "clear-reference",
      className: "secondary",
      hidden: true
    });
    root.append(this.#body, this.#clear);
    this.update({ record: null, comparison: null });
  }

  update({ record = null, comparison = null } = {}) {
    this.#clear.hidden = !record;
    if (!record) {
      this.#body.replaceChildren(element("p", {
        className: "comparison-hint",
        text: "Choose one finished recording in Local archive as the comparison reference. " +
          "Each current edit is paired only with a distinct archive sample from the same manuscript, " +
          "same paragraph, same command and same pre-edit tier (block count and original paragraph length)."
      }));
      return;
    }

    const summary = record.summary ?? {};
    const recordTitle = summary.title ?? record.run?.label ?? record.id;
    const manuscriptTitle = summary.documentTitle ?? record.document?.title ?? summary.documentId ?? record.run?.documentId ?? "?";
    const legend = "Comparability tiers — pre-edit blocks: ≤" + BLOCK_TIER_EDGES[0] +
      " compact, " + (BLOCK_TIER_EDGES[0] + 1) + "–" + BLOCK_TIER_EDGES[1] + " standard, ≥" +
      (BLOCK_TIER_EDGES[1] + 1) + " large; original paragraph length: ≤" + LENGTH_TIER_EDGES[0] +
      " short, " + (LENGTH_TIER_EDGES[0] + 1) + "–" + LENGTH_TIER_EDGES[1] + " medium, ≥" +
      (LENGTH_TIER_EDGES[1] + 1) + " long characters.";
    const head = element("div", { className: "comparison-head" },
      element("p", {
        text: "Reference archive: " + recordTitle + " · " + manuscriptTitle +
          " · run " + String(record.run?.id ?? record.id).slice(0, 13)
      }),
      element("p", { className: "tier-legend", text: legend })
    );

    if (!comparison) {
      this.#body.replaceChildren(head, element("p", {
        text: "Finish the current recording to run the same-paragraph relative check against this archive."
      }));
      return;
    }

    const names = { pass: "Relative check passed", block: "Relative regression over limit", hold: "Relative check needs evidence" };
    const decision = element("div", {
      id: "comparison-decision",
      className: "decision",
      data: { status: comparison.status },
      "aria-live": "polite"
    },
      element("h3", { text: names[comparison.status] ?? comparison.status }),
      element("p", {
        text: comparison.totals.paired + " paired · " + comparison.totals.exceeded +
          " over limit · " + comparison.totals.unmatched + " unpaired · reference samples reused " +
          comparison.totals.referenceReuse
      })
    );
    const reasons = element("ul", { className: "comparison-reasons" });
    for (const reason of comparison.reasons) {
      reasons.append(element("li", { text: explainReason(reason) }));
    }
    decision.append(reasons);

    const rows = comparison.pairs.map(pair => [
      "#" + pair.candidate.editId + " " + pair.candidate.kind,
      pair.candidate.target,
      tierText(pair.group.tier),
      "#" + pair.reference.editId + " · " + String(pair.reference.runId).slice(0, 8),
      ms(pair.delta.reference),
      ms(pair.delta.candidate),
      (pair.delta.change > 0 ? "+" : "") + ms(pair.delta.change),
      ratioText(pair.delta.ratio),
      verdictCell(pair)
    ]);
    const table = dataTable(
      ["Current edit", "Block", "Comparability tier", "Archive sample", "Ref", "Current", "Δ", "Ratio", "Verdict"],
      rows
    );
    table.id = "comparison-pairs";

    const children = [head, decision, table];
    if (comparison.unmatched.length) {
      children.push(
        element("h4", { text: "Current edits without a distinct matching archive sample" }),
        dataTable(["Edit", "Command", "Block", "Tier"], comparison.unmatched.map(sample => [
          "#" + sample.editId,
          sample.kind,
          sample.target,
          tierText(sample.tier)
        ]))
      );
    }
    if (comparison.unusedReferences.length) {
      children.push(element("details", {},
        element("summary", { text: comparison.unusedReferences.length + " archive sample(s) not used by a pair" }),
        dataTable(["Archive edit", "Command", "Block", "Tier"], comparison.unusedReferences.map(sample => [
          "#" + sample.editId,
          sample.kind,
          sample.target,
          tierText(sample.tier)
        ]))
      ));
    }
    this.#body.replaceChildren(...children);
  }
}
