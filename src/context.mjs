/**
 * Roll context: kind, group title, row label, per-roll manual choice. DESIGN.md §7.3.
 *
 * Two sources. Rolls stamped directly (`pf1.roll.d20.configure`) live in a WeakMap. Rolls made
 * inside an action use read the ambient stack pushed by the ActionUse/ChatAttack wrappers; the
 * stack is read once, when the resolver is constructed, which is synchronous with `evaluate`.
 */

import { MODULE_ID } from "./const.mjs";
import { Batch } from "./slots.mjs";
import { count } from "./diagnostics.mjs";

/** @type {WeakMap<Roll, object>} */
const byRoll = new WeakMap();

/** @type {object[]} */
const ambient = [];

/** Per-action choice from the attack dialog, keyed by `actionUse.shared`. */
const choiceByShared = new WeakMap();

/** Slot name of each ChatAttack in its pass. @type {WeakMap<ChatAttack, string>} */
const attackKeys = new WeakMap();

/** The check dialog's checkbox, read back from its form data. */
export const CHOICE_FIELD = "pf1ManualRoll";

const SUBJECT_KINDS = {
  skill: "skill",
  save: "save",
  ability: "ability",
};
const CORE_KINDS = {
  init: "initiative",
  cl: "caster",
  concentration: "caster",
  bab: "attack",
};

export function stampRoll(roll, ctx) {
  byRoll.set(roll, { ...byRoll.get(roll), ...ctx });
}

export const setSharedChoice = (shared, value) => choiceByShared.set(shared, value);
export const getSharedChoice = (shared) => choiceByShared.get(shared);
export const currentContext = () => ambient.at(-1) ?? null;

/** Expectations of the open `CombatPF#rollInitiative` calls, innermost last. @type {Expectation[]} */
export const initiativeCalls = [];

/** Runs `fn` with `ctx` on the ambient stack. Removal is by identity, so interleaved calls are safe. */
export async function withContext(ctx, fn) {
  ambient.push(ctx);
  try {
    return await fn();
  } finally {
    const i = ambient.lastIndexOf(ctx);
    if (i >= 0) ambient.splice(i, 1);
  }
}

/**
 * Context for a Roll about to be evaluated. Fields left undefined fall back at use:
 * kind "other", title from flavor or formula, choice from the global toggle.
 */
export function contextFor(roll) {
  const ctx = { ...ambient.at(-1), ...defined(byRoll.get(roll)) };

  if (roll instanceof pf1.dice.DamageRoll) {
    ctx.kind = ctx.kind === "healing" ? "healing" : "damage";
    ctx.damageTypes = roll.options.damageType ?? [];
    ctx.critical = roll.isCritical;
    ctx.label = undefined;
  } else if ((ctx.kind === "damage" || ctx.kind === "healing") && ctx.pass?.current) {
    // An inner roll of the damage part being rolled (sizeRoll): label it as that part.
    ctx.damageTypes = ctx.pass.current.options.damageType ?? [];
    ctx.critical = ctx.pass.current.isCritical;
    ctx.label = undefined;
  }
  // A roll made outside any known flow still has its flavor, e.g. critical-effects' confirmation button.
  const flavor = roll.options?.flavor;
  if (!ctx.kind && flavor === game.i18n.localize("PF1.Critical.Confirm")) ctx.kind = "confirmation";
  if (!(roll instanceof pf1.dice.DamageRoll)) ctx.label ??= flavor || undefined;
  ctx.kind ??= "other";
  ctx.title ??= flavor || roll.formula;
  return ctx;
}

/** Row label for one term of a Roll. §5 */
export function termLabel(term, ctx) {
  if (ctx.kind === "damage" || ctx.kind === "healing") {
    const what = term.flavor || damageTypeNames(ctx.damageTypes) || game.i18n.localize(
      ctx.kind === "healing" ? "PF1.Heal.Label" : "PF1.Damage.Label"
    );
    return ctx.critical ? game.i18n.format("MANUALROLLS.Label.Critical", { what }) : what;
  }
  return term.flavor || ctx.label || term.expression;
}

function damageTypeNames(ids = []) {
  return ids
    .filter((id) => id !== "untyped")
    .map((id) => pf1.registry.damageTypes.get(id)?.name ?? id)
    .join(", ");
}

function defined(obj = {}) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

export function actorTitle(actionUse) {
  const who = actionUse.token?.name ?? actionUse.actor?.name;
  const what = actionUse.item?.name;
  return [who, what].filter(Boolean).join(": ") || undefined;
}

/**
 * A ChatAttack's name in the slot keys: its place in the pass. The preview and the real pass create
 * their attacks in the same order. PF1's `attackCount` won't do: Manyshot's two arrows share one.
 */
function attackKeyOf(chatAttack, parent) {
  let key = attackKeys.get(chatAttack);
  if (!key) {
    const counter = parent?.attackCounter;
    key = `${parent?.slotPrefix ?? ""}a${counter ? counter.next++ : 0}`;
    attackKeys.set(chatAttack, key);
  }
  return key;
}

/** Context of a d20Roll: skills, saves, ability checks, CL, concentration, BAB, initiative. */
export function checkContext(roll, options) {
  const [[key, value] = []] = Object.entries(options.subject ?? {});
  const kind = key === "core" ? CORE_KINDS[value] : SUBJECT_KINDS[key];
  const ctx = {
    kind,
    title: options.speaker?.alias || undefined,
    label: roll.options?.flavor || options.flavor || undefined,
    choice: options.formData?.[CHOICE_FIELD],
    match: { token: options.speaker?.token ?? undefined, actor: options.speaker?.actor ?? undefined },
  };
  const expectation = kind === "initiative" ? initiativeCalls.at(-1) : null;
  if (expectation) {
    // The group is headed "Initiative", so its rows name the combatants.
    ctx.label = ctx.title ?? ctx.label;
    ctx.title = expectation.title;
    ctx.expectation = expectation;
    ctx.groupKey = expectation.groupKey;
    ctx.match = { combatant: options.combatant?.id };
  }
  return ctx;
}

export function registerContext() {
  // Fires right before evaluate.
  Hooks.on("pf1.roll.d20.configure", (roll, options) => stampRoll(roll, checkContext(roll, options)));

  // One rollDamage call = one pass; its parts are evaluated in order, one DamageRoll each (§6.2).
  Hooks.on("pf1.action.damage.configure", (_action, _options, { parts }) => {
    const ctx = ambient.at(-1);
    if (!ctx?.slotBase || !Number.isInteger(ctx.passes)) return;
    ctx.pass = { index: ctx.passes++, parts, next: 0, rolls: [] };
  });

  libWrapper.register(
    MODULE_ID,
    "pf1.components.ChatAttack.prototype.addAttack",
    function (wrapped, options = {}) {
      const critical = options?.critical === true;
      count(critical ? "addAttack (confirmation)" : "addAttack");
      const parent = ambient.at(-1);
      const attackKey = attackKeyOf(this, parent);
      const ctx = {
        ...parent,
        // Without an action batch, one of its own: a replacement roll still reuses faces (§6.5).
        batch: parent?.batch ?? new Batch(),
        kind: critical ? "confirmation" : "attack",
        label: critical ? game.i18n.localize("PF1.Critical.Confirm") : this.label || game.i18n.localize("PF1.Attack.one"),
        attackKey,
        slotBase: `${attackKey}:${critical ? "confirm" : "attack"}`,
        passes: undefined,
        pass: null,
      };
      return withContext(ctx, () => wrapped(options));
    },
    "WRAPPER"
  );

  libWrapper.register(
    MODULE_ID,
    "pf1.components.ChatAttack.prototype.addDamage",
    function (wrapped, options = {}) {
      count(options?.critical === true ? "addDamage (critical)" : "addDamage");
      const parent = ambient.at(-1);
      const attackKey = attackKeyOf(this, parent);
      const ctx = {
        ...parent,
        batch: parent?.batch ?? new Batch(),
        kind: this.isHealing ? "healing" : "damage",
        attackKey,
        slotBase: `${attackKey}:${options?.critical === true ? "critDamage" : "damage"}`,
        passes: 0,
        pass: null,
      };
      return withContext(ctx, () => wrapped(options));
    },
    "WRAPPER"
  );
}
