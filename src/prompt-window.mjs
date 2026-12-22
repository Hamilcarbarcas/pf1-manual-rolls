/**
 * The shared prompt window: groups of rows, one input per die. DESIGN.md §5.
 *
 * Typed values live in the row model, so a re-render (a group arriving or leaving) loses nothing.
 * Each row resolves on its own, which is what lets a late row join a group that is still open.
 */

import { MODULE_ID } from "./const.mjs";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * @typedef PromptRow
 * @property {string} label
 * @property {string} kind          One of KINDS.
 * @property {number} faces
 * @property {number} min           Lowest and highest face the die can show.
 * @property {number} max
 * @property {string} denomination  Shown as the placeholder ("d20").
 * @property {string} icon          Die icon HTML.
 * @property {number} count         Inputs to show.
 * @property {() => number} randomFace  Fills an input left empty.
 * @property {"reroll"|"explode"} [extra]  Marks a single die added by a modifier.
 *
 * A row resolves to its faces, an array carrying `typed`: one flag per die, false where the box
 * was left empty and the face rolled digitally.
 * @property {string} [ref]  Slot key; conditional rows point at another row's ref.
 * @property {{mode: "high"|"low", n: number}} [keep]  Keep/drop modifier; kept dice are highlighted.
 * @property {{ref: string, critRange: number}} [conditional]  Dimmed until the referenced d20
 *   threatens; resolves to null if still dimmed at submit (§5 conditional rows).
 */

class PromptWindow extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "pf1-manual-rolls-prompt",
    classes: ["pf1-manual-rolls"],
    window: {
      title: "MANUALROLLS.Window.Title",
      icon: "fa-solid fa-dice-d20",
    },
    position: { width: 440, height: "auto" },
    actions: {
      submitGroup: PromptWindow.#onSubmitGroup,
    },
  };

  static PARTS = {
    groups: { template: `modules/${MODULE_ID}/src/templates/prompt.hbs` },
  };

  /** @type {Map<string, {id: string, key: string, title: string, rows: object[]}>} */
  #groups = new Map();

  /** Name of the input to focus after the next render. */
  #focus = null;

  /**
   * Show rows and wait for their faces. Rows join the open group with the same key, if any.
   * @param {string} key
   * @param {string} title
   * @param {PromptRow[]} rows
   * @returns {Promise<number[]>[]}  One promise per row, resolving to its faces.
   */
  request(key, title, rows) {
    let group = [...this.#groups.values()].find((g) => g.key === key);
    if (!group) {
      group = { id: foundry.utils.randomID(), key, title, rows: [] };
      this.#groups.set(group.id, group);
    }
    const promises = rows.map((spec) => {
      const row = { ...spec, id: foundry.utils.randomID(), values: Array(spec.count).fill("") };
      group.rows.push(row);
      return new Promise((resolve) => (row.resolve = resolve));
    });
    this.render({ force: true, position: { height: "auto" } });
    return promises;
  }

  /** Fills the first empty input for a die of this size, for externally reported results. */
  registerResult(faces, result) {
    for (const group of this.#groups.values()) {
      for (const row of group.rows) {
        const i = row.faces === faces ? row.values.indexOf("") : -1;
        if (i < 0) continue;
        row.values[i] = String(result);
        this.render();
        return true;
      }
    }
    return false;
  }

  /** @override */
  async _prepareContext(_options) {
    const groups = [...this.#groups.values()].map((group) => ({
      id: group.id,
      title: group.title,
      rows: group.rows.map((row) => {
        const kept = keptIndices(row);
        return {
          id: row.id,
          label: row.label,
          kind: row.kind,
          icon: row.icon,
          denomination: row.denomination,
          faces: row.faces,
          dimmed: isDimmed(group, row),
          keepLabel: row.keep ? `MANUALROLLS.Window.Keep.${row.keep.mode}` : null,
          extraIcon: { reroll: "fa-arrow-rotate-right", explode: "fa-burst" }[row.extra] ?? null,
          inputs: row.values.map((value, index) => ({ name: `${row.id}.${index}`, value, kept: kept.has(index) })),
        };
      }),
    }));
    return { groups };
  }

  /** @override */
  async _onFirstRender(context, options) {
    await super._onFirstRender(context, options);
    this.element.addEventListener("input", this.#onInput.bind(this));
    this.element.addEventListener("keydown", this.#onKeyDown.bind(this));
    this.element.addEventListener("focusin", (event) => {
      if (event.target.matches?.("input[data-row-id]")) this.#focus = event.target.name;
    });
  }

  /** @override */
  async _onRender(context, options) {
    await super._onRender(context, options);
    const target =
      (this.#focus && this.element.querySelector(`input[name="${this.#focus}"]`)) ||
      [...this.element.querySelectorAll(LIVE_INPUTS)].find((input) => input.value === "");
    if (target) {
      target.focus();
      target.setSelectionRange(target.value.length, target.value.length);
    }
  }

  /**
   * Closing never strands a roll: open groups submit, empty inputs roll digitally. Groups that
   * arrive during the close animation stay, and their queued render reopens the window.
   * @override
   */
  async _preClose(options) {
    await super._preClose(options);
    for (const group of [...this.#groups.values()]) this.#submit(group, { force: true, closing: true });
  }

  #onInput(event) {
    const input = event.target;
    if (!input.matches("input[data-row-id]")) return;
    input.value = input.value.replace(/\D/g, "");
    input.classList.remove("invalid");
    const { group, row } = this.#locate(input.dataset.rowId);
    if (!row) return;
    row.values[Number(input.dataset.index)] = input.value;
    this.#refresh(input.closest("[data-group-id]"), group);
    if (isComplete(input.value, row)) this.#focusNext(input);
  }

  #onKeyDown(event) {
    if (event.key !== "Enter") return;
    const section = event.target.closest?.("[data-group-id]");
    if (!section) return;
    event.preventDefault();
    const group = this.#groups.get(section.dataset.groupId);
    if (group) this.#submit(group);
  }

  static #onSubmitGroup(_event, target) {
    const group = this.#groups.get(target.closest("[data-group-id]")?.dataset.groupId);
    if (group) this.#submit(group);
  }

  /** Dimming and kept-die highlights follow the typed values without a re-render. */
  #refresh(section, group) {
    if (!section || !group) return;
    for (const row of group.rows) {
      const element = section.querySelector(`[data-row="${row.id}"]`);
      if (!element) continue;
      const dimmed = isDimmed(group, row);
      element.classList.toggle("dimmed", dimmed);
      const kept = keptIndices(row);
      element.querySelectorAll("input[data-row-id]").forEach((input, index) => {
        input.tabIndex = dimmed ? -1 : 0;
        input.classList.toggle("kept", kept.has(index));
      });
    }
  }

  /** Next live input in the same group, else that group's submit button. */
  #focusNext(input) {
    const section = input.closest("[data-group-id]");
    const inputs = [...section.querySelectorAll(LIVE_INPUTS)];
    const next = inputs[inputs.indexOf(input) + 1] ?? section.querySelector("[data-action=submitGroup]");
    next?.focus();
  }

  /**
   * Resolve every row of a group. Unless forced, an invalid value blocks the submit and is marked.
   * @param {object} group
   * @param {{force?: boolean, closing?: boolean}} [options]  Forced: invalid values roll digitally
   *   too. Closing: the window is already on its way out, so no re-render.
   */
  #submit(group, { force = false, closing = false } = {}) {
    const faces = new Map();
    let firstInvalid = null;
    for (const row of group.rows) {
      if (isDimmed(group, row)) {
        faces.set(row, null);
        continue;
      }
      const values = row.values.map((text) => parseFace(text, row));
      values.forEach((value, index) => {
        if (!Number.isNaN(value) || force || firstInvalid) return;
        firstInvalid = this.element?.querySelector(`input[name="${row.id}.${index}"]`) ?? null;
      });
      faces.set(row, values);
    }
    if (firstInvalid) {
      firstInvalid.classList.add("invalid");
      firstInvalid.focus();
      ui.notifications.warn("MANUALROLLS.Window.Invalid", { localize: true });
      return;
    }

    this.#groups.delete(group.id);
    for (const [row, values] of faces) {
      if (!values) {
        row.resolve(null);
        continue;
      }
      const out = values.map((value) => (Number.isInteger(value) ? value : row.randomFace()));
      out.typed = values.map((value) => Number.isInteger(value));
      row.resolve(out);
    }
    this.#focus = null;
    if (closing || !this.rendered) return;
    if (this.#groups.size) this.render({ position: { height: "auto" } });
    else this.close();
  }

  #locate(id) {
    for (const group of this.#groups.values()) {
      const row = group.rows.find((r) => r.id === id);
      if (row) return { group, row };
    }
    return {};
  }
}

const LIVE_INPUTS = ".row:not(.dimmed) input[data-row-id]";

/** A conditional row stays dimmed until its d20 is entered and reaches the threat range. */
function isDimmed(group, row) {
  if (!row.conditional) return false;
  const d20 = group.rows.find((r) => r.ref === row.conditional.ref);
  if (!d20) return false;
  const values = d20.values.map((text) => parseFace(text, d20));
  if (values.some((v) => v === null || Number.isNaN(v))) return true;
  const kept = keptIndices(d20);
  const total = values.reduce((sum, v, i) => (kept.size && !kept.has(i) ? sum : sum + v), 0);
  return total < row.conditional.critRange;
}

/** Indices of the dice a keep/drop modifier keeps, among those entered. Empty without one. */
function keptIndices(row) {
  if (!row.keep) return new Set();
  const entered = row.values
    .map((text, index) => ({ value: parseFace(text, row), index }))
    .filter(({ value }) => Number.isInteger(value));
  entered.sort((a, b) => (row.keep.mode === "high" ? b.value - a.value : a.value - b.value));
  return new Set(entered.slice(0, row.keep.n).map(({ index }) => index));
}

/**
 * "" = empty (roll digitally), NaN = invalid. A 0 means 10 on a d10 and 100 on a d100 ("00"),
 * as the physical dice read.
 */
function parseFace(text, { min, max }) {
  if (text === "") return null;
  let value = Number(text);
  if (value === 0 && readsZeroAsMax(min, max)) value = max;
  return Number.isInteger(value) && value >= min && value <= max ? value : NaN;
}

const readsZeroAsMax = (min, max) => min === 1 && (max === 10 || max === 100);

/** True once no further digit could make a valid face. §5 keyboard entry. */
function isComplete(text, { min, max }) {
  if (!text) return false;
  if (readsZeroAsMax(min, max)) return text.length >= String(max).length - 1;
  return Number(text) * 10 > max || text.length >= String(max).length;
}

let instance = null;

export function promptWindow() {
  instance ??= new PromptWindow();
  return instance;
}
