/**
 * The batch prompt, attack naming and initiative against a small stand-in for core's dice and PF1's
 * attack loop. `shared` and the attack entries are PF1's own classes, from a source checkout.
 *
 *   node tools/tests/batch.test.mjs            PF1_SOURCE=<checkout> to point elsewhere
 */

import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const PF1 = process.env.PF1_SOURCE
  ?? fileURLToPath(new URL("../../../../../FoundryVTT/reference/foundryvtt-pathfinder1", import.meta.url));
const { ActionUseData } = await import(pathToFileURL(`${PF1}/module/components/action-use-data.mjs`));
const { AttackInstance } = await import(pathToFileURL(`${PF1}/module/components/attack-instance.mjs`));

/* -------------------------------------------- */
/*  Core                                        */
/* -------------------------------------------- */

let ids = 0;
const deepClone = (v) =>
  Array.isArray(v) ? v.map(deepClone)
    : v && Object.getPrototypeOf(v) === Object.prototype
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepClone(x)]))
      : v;

const DIGITAL = -1; // what a die shows when nobody typed it

class DiceTerm {
  constructor(number, faces, { minValue = 1, flavor = "" } = {}) {
    Object.assign(this, { number, faces, minValue, flavor, modifiers: [], results: [] });
  }
  get expression() { return `${this.number}d${this.faces}`; }
  get minResult() { return this.minValue; }
  get maxResult() { return this.minValue - 1 + this.faces; }
  get total() { return this.results.reduce((t, r) => t + r.result, 0); }
  randomFace() { return DIGITAL; }
  async _roll() { return undefined; }
}
class Die extends DiceTerm {}

class Roll {
  static DICE_CONFIGURATION_SETTING = "diceConfiguration";
  static RESOLVERS = new Map();
  static defaultImplementation = Roll;
  static get resolverImplementation() { return RollResolver; }
  constructor(formula, data, options = {}) {
    this.formula = formula;
    this.options = options;
    this.terms = [...String(formula).matchAll(/(\d+)d(\d+)/g)].map(([, n, f]) => new Die(Number(n), Number(f)));
  }
  async evaluate({ allowInteractive = true } = {}) {
    if (allowInteractive) await new this.constructor.resolverImplementation(this).awaitFulfillment();
    for (const term of this.terms) {
      while (term.results.length < term.number) term.results.push({ result: (await term._roll()) ?? DIGITAL });
    }
    this.total = this.terms.reduce((t, d) => t + d.total, 0);
    return this;
  }
}
class RollResolver {
  constructor(roll) { this.roll = roll; }
}

globalThis.foundry = {
  utils: { deepClone, randomID: () => `id${++ids}`, logCompatibilityWarning: (m) => { throw new Error(m); } },
  dice: { Roll, terms: { DiceTerm, Die } },
  applications: {
    dice: { RollResolver },
    api: { ApplicationV2: class {}, HandlebarsApplicationMixin: (B) => class extends B {} },
  },
};
globalThis.CONFIG = { Dice: { fulfillment: { dice: {}, methods: { mersenne: {} }, defaultMethod: "mersenne" } } };
globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };

const settings = { "pf1-manual-rolls.enabled": true };
globalThis.game = {
  user: { hasPermission: () => true },
  i18n: { localize: (k) => k, format: (k, d) => `${k} ${d.what}` },
  settings: {
    register: (m, k, d) => (settings[`${m}.${k}`] ??= d.default),
    get: (m, k) => settings[`${m}.${k}`],
  },
};

const hooks = {};
globalThis.Hooks = {
  on: (name, fn) => (hooks[name] ??= []).push(fn),
  callAll: (name, ...args) => (hooks[name] ?? []).forEach((fn) => fn(...args)),
};

globalThis.libWrapper = {
  register(_id, path, fn) {
    const keys = path.split(".");
    const name = keys.pop();
    const owner = keys.reduce((o, k) => o?.[k], globalThis);
    const desc = owner && Object.getOwnPropertyDescriptor(owner, name);
    assert.ok(desc, `nothing to wrap at ${path}`);
    if (desc.get) {
      Object.defineProperty(owner, name, { ...desc, get() { return fn.call(this, desc.get.bind(this)); } });
    } else {
      owner[name] = function (...args) { return fn.call(this, desc.value.bind(this), ...args); };
    }
  },
};

/* -------------------------------------------- */
/*  PF1's attack loop                           */
/* -------------------------------------------- */

class D20RollPF extends Roll {
  static STANDARD_ROLL = "1d20";
  get isCrit() { return this.terms[0].total >= this.options.critical; }
}
class DamageRoll extends Roll {
  get isCritical() { return this.options.type === "crit"; }
}

class ChatAttack {
  constructor(action, { label = "", rollData, actionUse }) {
    Object.assign(this, { action, label, rollData, actionUse, damageRolls: [], critRolls: [] });
  }
  async addAttack({ critical = false } = {}) {
    const roll = await new D20RollPF("1d20", {}, { critical: 19 }).evaluate();
    if (critical) return void (this.critConfirm = roll);
    this.attack = roll;
    if (roll.isCrit) {
      this.hasCritConfirm = true;
      this.rollData.critMult = 2;
      await this.addAttack({ critical: true });
    }
  }
  async addDamage({ critical = false } = {}) {
    const parts = this.action.damage.map((base) => ({ base, extra: [] }));
    Hooks.callAll("pf1.action.damage.configure", this.action, {}, { rollData: this.rollData, parts, changes: [] });
    for (const part of parts) {
      const roll = await new DamageRoll(part.base, {}, { damageType: [part.base], type: critical ? "crit" : "normal" })
        .evaluate();
      (critical ? this.critRolls : this.damageRolls).push(roll);
    }
  }
}

class ActionUse {
  #secret = true; // PF1's class has private fields: a prototype copy throws where they are read
  constructor(shared) {
    Object.defineProperties(this, {
      shared: { value: shared }, item: { value: shared.item }, action: { value: shared.action },
    });
    for (const key of ["config", "overrides", "baseline", "templateData"]) {
      Object.defineProperty(shared, key, { value: {}, enumerable: true });
    }
  }
  get rollData() { return this.shared.rollData; }
  async generateChatAttacks() {
    if (this.action.hasAttack) await this.addAttacks();
    else if (this.action.hasDamage) await this.addDamage();
  }
  async addAttacks() {
    assert.ok(this.#secret);
    for (const atk of this.shared.attacks) {
      this.rollData.attackCount = atk.index;
      const attack = new pf1.components.ChatAttack(this.action, {
        label: atk.label, rollData: this.rollData, actionUse: this,
      });
      if (atk.type !== "manyshot") await attack.addAttack();
      if (this.action.hasDamage) {
        await attack.addDamage();
        if (attack.hasCritConfirm) await attack.addDamage({ critical: true });
      }
      this.shared.chatAttacks.push(attack);
      atk.chatAttack = attack;
    }
    delete this.rollData.attackCount;
  }
  async addDamage() {
    this.shared.conditionalParts = { set: true };
    const attack = new pf1.components.ChatAttack(this.action, { rollData: this.rollData, actionUse: this });
    await attack.addDamage();
    this.shared.chatAttacks.push(attack);
  }
}

async function d20Roll(options) {
  const roll = new D20RollPF("1d20", {}, { flavor: options.flavor });
  Hooks.callAll("pf1.roll.d20.configure", roll, options);
  return roll.evaluate();
}

class CombatPF {
  constructor(combatants) { this.combatants = new Map(combatants.map((c) => [c.id, c])); }
  async rollInitiative(rollIds, { skipDialog = null, formData } = {}) {
    const rolls = {};
    for (const id of rollIds) {
      const combatant = this.combatants.get(id);
      if (!combatant.isOwner || !combatant.actor) continue;
      if (combatant.actor.getInitiativeOptions().check === false) continue;
      rolls[id] = await d20Roll({
        subject: { core: "init" }, flavor: "Initiative", combatant, skipDialog, formData,
        speaker: { alias: combatant.name },
      });
    }
    return rolls;
  }
}

globalThis.pf1 = {
  dice: { D20RollPF, DamageRoll },
  components: { ActionUse, ChatAttack },
  documents: { CombatPF },
  registry: { damageTypes: new Map() },
  utils: { internal: { getSkipDialog: (_key, reverse) => reverse === true } },
};

/* -------------------------------------------- */
/*  The module                                  */
/* -------------------------------------------- */

const src = (f) => import(new URL(`../../src/${f}`, import.meta.url));
const { loadSettings, registerSettings } = await src("settings.mjs");
const { registerResolver } = await src("resolver.mjs");
const { registerContext, setSharedChoice } = await src("context.mjs");
const { registerBatches } = await src("batch.mjs");
const { registerInitiative } = await src("expect.mjs");
const { promptWindow } = await src("prompt-window.mjs");
registerSettings();
loadSettings();
registerResolver();
registerContext();
registerBatches();
registerInitiative();

/** Every request to the window, answered by `answer(row)`: faces, or null for a dimmed row. */
let prompts = [];
let answer = () => null;
promptWindow().request = (key, title, rows) => {
  prompts.push({ key, title, rows });
  return rows.map(async (row) => answer(row));
};
const reset = (fn) => { prompts = []; answer = fn; };

function use({ attacks = [], damage = ["1d8"] }) {
  const item = { name: "Longbow", actor: null };
  const action = { id: "a", item, damage, hasAttack: attacks.length > 0, hasDamage: damage.length > 0, hasTargets: false };
  const shared = new ActionUseData(action);
  shared.rollData = { nested: { n: 1 } };
  shared.attacks = attacks.map(([label, type, index]) =>
    Object.assign(new AttackInstance(label, { type }), { index }));
  const actionUse = new ActionUse(shared);
  Object.assign(actionUse, { token: { name: "Robin" } });
  return actionUse;
}

/* -------------------------------------------- */
/*  Checks                                      */
/* -------------------------------------------- */

{
  // Manyshot: the second arrow has PF1's index of the first.
  const actionUse = use({ attacks: [["Attack 1", null, 0], ["Manyshot", "manyshot", 0], ["Attack 2", null, 1]] });
  const { shared } = actionUse;
  const before = { rollData: shared.rollData, attacks: shared.attacks, chatAttacks: shared.chatAttacks };
  const faces = [];
  let next = 0;
  reset((row) => (row.conditional ? null : (faces.push(row.ref), [row.faces === 20 ? 10 : ++next])));
  await actionUse.generateChatAttacks();

  assert.equal(prompts.length, 1, "one window");
  assert.equal(prompts[0].title, "Robin: Longbow");
  assert.equal(faces.length, 5, "two d20s and three damage rows");
  assert.equal(new Set(faces).size, 5);
  assert.deepEqual(shared.chatAttacks.map((a) => a.damageRolls[0].total), [1, 2, 3], "each arrow keeps its own dice");
  assert.deepEqual(shared.chatAttacks.map((a) => a.attack?.total), [10, undefined, 10]);
  assert.equal(shared.chatAttacks[1].damageRolls[0].terms[0].method, "manual");

  assert.equal(shared.rollData, before.rollData);
  assert.equal(shared.attacks, before.attacks);
  assert.equal(shared.chatAttacks, before.chatAttacks);
  assert.ok(!("pf1ManualRollsPreview" in shared.rollData));
  assert.ok(!("critMult" in shared.rollData), "the preview's crit data is thrown away");
  assert.equal(shared.attacks[0].chatAttack, shared.chatAttacks[0], "real attacks point at real cards");
}

{
  // A threat: confirmation and crit damage were asked for up front and are used.
  const actionUse = use({ attacks: [["Attack", null, 0]], damage: ["1d8", "1d6"] });
  reset((row) => [{ attack: 20, confirmation: 15 }[row.kind] ?? (row.conditional ? row.faces - 1 : 2)]);
  await actionUse.generateChatAttacks();
  const [attack] = actionUse.shared.chatAttacks;
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].rows.map((r) => [r.kind, r.faces, !!r.conditional]), [
    ["attack", 20, false], ["confirmation", 20, true],
    ["damage", 8, false], ["damage", 6, false], ["damage", 8, true], ["damage", 6, true],
  ]);
  assert.equal(attack.critConfirm.total, 15);
  assert.deepEqual(attack.damageRolls.map((r) => r.total), [2, 2]);
  assert.deepEqual(attack.critRolls.map((r) => r.total), [7, 5]);
}

{
  // Damage only; and the attack dialog's checkbox turned off.
  const actionUse = use({});
  reset(() => [4]);
  await actionUse.generateChatAttacks();
  assert.equal(prompts.length, 1);
  assert.equal(actionUse.shared.chatAttacks[0].damageRolls[0].total, 4);

  const digital = use({ attacks: [["Attack", null, 0]] });
  setSharedChoice(digital.shared, false);
  reset(() => [4]);
  await digital.generateChatAttacks();
  assert.equal(prompts.length, 0);
  assert.equal(digital.shared.chatAttacks[0].attack.total, DIGITAL);
}

{
  // A preview that throws restores the action, and its dice are asked for one by one.
  const actionUse = use({ attacks: [["Attack", null, 0]] });
  const { rollData, attacks } = actionUse.shared;
  const { addAttacks } = ActionUse.prototype;
  ActionUse.prototype.addAttacks = function () {
    if (this.rollData.pf1ManualRollsPreview) throw new Error("expected by the test");
    return addAttacks.call(this);
  };
  const { error } = console;
  console.error = () => {};
  reset((row) => [row.faces === 20 ? 10 : 3]);
  await actionUse.generateChatAttacks();
  console.error = error;
  ActionUse.prototype.addAttacks = addAttacks;
  assert.equal(actionUse.shared.rollData, rollData);
  assert.equal(actionUse.shared.attacks, attacks);
  assert.equal(prompts.length, 2);
  assert.equal(new Set(prompts.map((p) => p.key)).size, 1, "in one group");
  assert.equal(actionUse.shared.chatAttacks[0].damageRolls[0].total, 3);
}

{
  // Initiative. Skipped dialogs: one window. Dialogs on: one roll at a time, with its checkbox.
  const actor = (check) => ({ getInitiativeOptions: () => ({ check }) });
  const combat = new CombatPF([
    { id: "a", name: "Goblin", isOwner: true, actor: actor() },
    { id: "b", name: "Ogre", isOwner: true, actor: actor() },
    { id: "c", name: "Haunt", isOwner: true, actor: actor(false) },
    { id: "d", name: "Not mine", isOwner: false, actor: actor() },
  ]);
  reset((row) => [row.label === "Goblin" ? 7 : 18]);
  let rolls = await combat.rollInitiative(["b", "a", "c", "d"], { skipDialog: true });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].title, "PF1.Initiative.Label");
  assert.deepEqual(prompts[0].rows.map((r) => r.label), ["Ogre", "Goblin"]);
  assert.deepEqual([rolls.a.total, rolls.b.total], [7, 18]);

  reset(() => [5]);
  rolls = await combat.rollInitiative(["a", "b"], {});
  assert.deepEqual(prompts.map((p) => [p.title, p.rows.length]), [["Goblin", 1], ["Ogre", 1]]);

  reset(() => [5]);
  rolls = await combat.rollInitiative(["a"], { formData: { pf1ManualRoll: false } });
  assert.equal(prompts.length, 0);
  assert.equal(rolls.a.total, DIGITAL);
}

{
  // A die that doesn't start at 1 is asked for within its own limits.
  const roll = new Roll("1d10", {}, {});
  roll.terms[0].minValue = 0;
  reset(() => [0]);
  await roll.evaluate();
  assert.deepEqual([prompts[0].rows[0].min, prompts[0].rows[0].max], [0, 9]);
  assert.equal(roll.total, 0);
}

console.log("batch: ok");
