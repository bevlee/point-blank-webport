/** Bounded choices that stay within the scaled game stage. */
export function stepper(title: string, min: number, max: number, format: (value: number) => string, change: (value: number) => void) {
  const row = document.createElement("div"), group = document.createElement("div"), display = document.createElement("span");
  row.className = "pb-setting";
  group.className = "pb-stepper";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", title);
  display.setAttribute("aria-live", "polite");
  let value = min;
  function control(delta: number) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = delta < 0 ? "−" : "+";
    b.setAttribute("aria-label", (delta < 0 ? "Decrease " : "Increase ") + title);
    b.onclick = () => change(Math.max(min, Math.min(max, value + delta)));
    return b;
  }
  const down = control(-1), up = control(1);
  group.append(down, display, up);
  row.append(title, group);
  function update(next: number, busy: boolean) {
    value = next;
    down.disabled = busy || value <= min;
    up.disabled = busy || value >= max;
    const label = format(value);
    if (display.textContent !== label) display.textContent = label;
  }
  update(min, false);
  return { row, update };
}

// Preserve the wire scale. The server caps simultaneous attackers at one,
// two and then the full team. The presets span all three behaviours.
export const botPresets = [
  { level: 1, name: "Easy", hint: "One attacker · 3-shot bursts" },
  { level: 4, name: "Medium", hint: "Up to two attackers · 5-shot bursts" },
  { level: 7, name: "Hard", hint: "No attacker cap · 7-shot bursts" },
] as const;

export function botDifficultyName(level: number): string {
  return botPresets.find(p => p.level === level)?.name ?? `Custom · ${level}/10`;
}

export function difficultyPicker(change: (level: number) => void) {
  const row = document.createElement("div");
  row.className = "pb-difficulty";
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Bot difficulty");
  const buttons = botPresets.map(({ level, name, hint }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.title = hint;
    button.setAttribute("aria-description", hint);
    button.onclick = () => change(level);
    row.append(button);
    return button;
  });
  const description = document.createElement("span");
  description.setAttribute("aria-live", "polite");
  row.append(description);
  function update(level: number, busy: boolean) {
    const hint = botPresets.find(p => p.level === level)?.hint ?? botDifficultyName(level);
    if (description.textContent !== hint) description.textContent = hint;
    row.setAttribute("aria-label", "Bot difficulty, " + botDifficultyName(level));
    buttons.forEach((button, index) => {
      button.disabled = busy;
      button.setAttribute("aria-pressed", String(botPresets[index].level === level));
    });
  }
  return { row, update };
}
