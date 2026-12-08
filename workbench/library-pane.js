import { compareDocuments, compareRuns } from "../archive/compare.js";
import { analyseCapture } from "../attribution/report.js";
import { evaluateBudget, explainReason } from "../release/gate.js";
import { editionFilename } from "../release/edition.js";
import { element, button, dataTable, definition, downloadJson, atTime, ms, labelControl } from "./dom.js";

function signed(value) {
  if (!Number.isFinite(value)) {
    return "Unpaired";
  }
  return (value > 0 ? "+" : "") + ms(value);
}

function compareCard(saved, live, document) {
  const comparison = compareRuns(saved.run, live);
  const draftChanges = compareDocuments(saved.document, document);
  const rows = comparison.changes.map(row => [
    row.owner,
    row.samples.before + " → " + row.samples.after,
    ms(row.latency.before),
    ms(row.latency.after),
    signed(row.latency.change),
    signed(row.exclusive.change),
    signed(row.shared.change)
  ]);
  const card = element("section", { className: "inspection" },
    element("h3", { text: "Reference against current recording" }),
    element("p", {
      text: comparison.sameManuscript
        ? "Same manuscript · " + draftChanges.length + " changed blocks"
        : "Different manuscripts"
    }),
    dataTable(["Owner", "Edits", "Ref p95", "Current p95", "Difference", "Exclusive Δ", "Shared Δ"], rows)
  );
  const mix = [];
  for (const row of comparison.changes) {
    const before = new Map(row.referenceMix);
    const after = new Map(row.candidateMix);
    for (const kind of new Set([...before.keys(), ...after.keys()])) {
      mix.push([row.owner, kind, before.get(kind) ?? 0, after.get(kind) ?? 0]);
    }
  }
  card.append(element("details", {},
    element("summary", { text: "Command mix" }),
    dataTable(["Owner", "Command", "Reference", "Current"], mix)
  ));
  if (comparison.sameManuscript && draftChanges.length) {
    card.append(element("details", {},
      element("summary", { text: "Changed manuscript blocks" }),
      dataTable(["Block", "Change", "Fields"], draftChanges.map(item => [
        item.id,
        item.kind,
        item.fields?.join(", ") || "—"
      ]))
    ));
  }
  return card;
}

export class LibraryPane {
  #library;
  #active;
  #fail;
  #query;
  #list;
  #details;
  #rows = [];
  #request = 0;
  #selection = null;
  #getReferenceId;
  #onSelectReference;

  constructor(root, library, active, fail, reference = {}) {
    this.#library = library;
    this.#active = active;
    this.#fail = fail;
    this.#getReferenceId = reference.referenceId ?? (() => null);
    this.#onSelectReference = reference.onSelectReference ?? (() => {});
    this.#query = element("input", { type: "search", placeholder: "Label or manuscript" });
    this.#list = element("div");
    this.#details = element("div");
    this.#query.addEventListener("input", () => this.#renderList());
    root.append(
      labelControl("Find a recording", this.#query),
      button("Refresh archive", () => this.refresh().catch(fail)),
      this.#list,
      this.#details
    );
  }

  // Re-render the archive rows so the reference radio reflects external clears.
  syncReferenceSelection() {
    this.#renderList();
  }

  async refresh() {
    this.#rows = await this.#library.list();
    this.#renderList();
    if (this.#selection) {
      await this.#open(this.#selection);
    }
  }

  #renderList() {
    const query = this.#query.value.trim().toLocaleLowerCase();
    const matches = this.#rows.filter(row => {
      return [row.title, row.documentTitle, row.status].join(" ").toLocaleLowerCase().includes(query);
    });
    if (!matches.length) {
      this.#list.textContent = query ? "No matching recording" : "Finished recordings appear here.";
      return;
    }
    const referenceCell = row => {
      const radio = element("input", {
        type: "radio",
        name: "reference-archive",
        "aria-label": "Use " + row.title + " as the comparable release reference"
      });
      radio.checked = this.#getReferenceId() === row.id;
      radio.addEventListener("change", () => {
        Promise.resolve(this.#onSelectReference(row.id))
          .then(() => this.#open(row.id))
          .catch(this.#fail);
      });
      return radio;
    };
    const rows = matches.map(row => [
      referenceCell(row),
      button(row.title, () => this.#open(row.id).catch(this.#fail)),
      atTime(row.epoch),
      row.operations,
      ms(row.duration),
      row.status
    ]);
    this.#list.replaceChildren(dataTable(["Reference", "Recording", "Started", "Edits", "Duration", "Budget"], rows));
  }

  async #open(id) {
    this.#selection = id;
    const request = ++this.#request;
    const [record, editions] = await Promise.all([
      this.#library.get(id),
      this.#library.editionsFor(id)
    ]);
    if (request !== this.#request) {
      return;
    }
    const report = analyseCapture(record.run);
    const decision = evaluateBudget(report, record.policy, record.document);
    const meta = definition([
      ["Manuscript", record.document.title],
      ["Final revision", record.document.revision],
      ["Capture profile", record.policy.name],
      ["Capture decision", decision.status],
      ["Confirmed native events", report.totals.matched],
      ["Raw entries", record.run.native.length]
    ]);
    const controls = element("div", { className: "actions" },
      button("Download recording", () => downloadJson(record.id + ".json", record))
    );
    const isReference = this.#getReferenceId() === id;
    controls.append(button(
      isReference ? "Comparable reference selected · clear" : "Use as release reference",
      () => {
        Promise.resolve(this.#onSelectReference(isReference ? null : id))
          .then(() => {
            this.#renderList();
            return this.#open(id);
          })
          .catch(this.#fail);
      },
      { id: "select-reference", "aria-pressed": String(isReference) }
    ));
    const current = this.#active();
    if (current.run?.state === "sealed" && current.run.id !== id) {
      controls.append(button("Compare to current", () => {
        const latest = this.#active();
        if (latest.run?.state !== "sealed") {
          this.#fail(new Error("Finish the current recording before comparing"));
          return;
        }
        comparison.replaceChildren(compareCard(record, latest.run, latest.document));
      }));
    }
    const comparison = element("div");
    const findings = element("ul");
    for (const reason of decision.reasons) {
      findings.append(element("li", { text: explainReason(reason) }));
    }
    const issued = element("ul", { id: "issued-editions" });
    for (const edition of editions) {
      issued.append(element("li", {}, button(
        "Issued " + atTime(edition.issuedAt) + " · " + edition.approval.contentDigest.slice(0, 12),
        () => downloadJson(editionFilename(edition), edition)
      )));
    }
    this.#details.replaceChildren(
      element("h3", { text: record.run.label }),
      meta,
      findings,
      controls,
      comparison,
      element("h4", { text: "Issued editions (" + editions.length + ")" }),
      issued
    );
  }
}
