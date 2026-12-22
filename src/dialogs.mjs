/**
 * "Manual roll" checkbox in PF1's roll dialogs, defaulting to the global toggle. DESIGN.md §4.3.
 */

import { isEnabled, isPermitted } from "./settings.mjs";
import { CHOICE_FIELD, getSharedChoice, setSharedChoice } from "./context.mjs";

const MARK = "data-pf1mr-manual";

export function registerDialogs() {
  Hooks.on("renderDialogV2", guarded(onRenderCheckDialog));
  Hooks.on("renderActionDialog", guarded(onRenderActionDialog));
}

function guarded(fn) {
  return (app, element) => {
    try {
      if (isPermitted() && !element.querySelector(`[${MARK}]`)) fn(app, element);
    } catch (err) {
      console.error("pf1-manual-rolls | adding the Manual roll checkbox failed:", err);
    }
  };
}

/**
 * Checks and initiative. The roll doesn't exist yet: the named field comes back in the dialog's
 * form data, which `pf1.roll.d20.configure` receives.
 */
function onRenderCheckDialog(app, element) {
  if (!app.options.rollOptions || !element.classList.contains("roll-prompt")) return;
  const { group, input } = checkboxGroup(isEnabled());
  input.name = CHOICE_FIELD;
  element.querySelector(".dialog-content").append(group);
}

/** Attacks. Unnamed, so the dialog's own form handling never sees it; kept across its re-renders. */
function onRenderActionDialog(app, element) {
  const { group, input } = checkboxGroup(getSharedChoice(app.shared) ?? isEnabled());
  input.addEventListener("change", (event) => {
    event.stopPropagation();
    setSharedChoice(app.shared, input.checked);
  });
  element.querySelector(".flag-groups").after(group);
}

function checkboxGroup(checked) {
  const group = document.createElement("div");
  group.className = "form-group";
  const label = document.createElement("label");
  label.textContent = game.i18n.localize("MANUALROLLS.Dialog.ManualRoll");
  const fields = document.createElement("div");
  fields.className = "form-fields";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = label.htmlFor = `pf1mr-${foundry.utils.randomID()}`;
  input.setAttribute(MARK, "");
  input.checked = checked;
  fields.append(input);
  group.append(label, fields);
  return { group, input };
}
