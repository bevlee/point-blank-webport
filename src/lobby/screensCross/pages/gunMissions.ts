import type { Lobby2017 } from "../../core/controller.ts";
import { accountApiUrl } from "../../../net/accountApi.ts";
import { gunMissions, missionObjective } from "../../equipment/gunMissions.ts";
import { control, node } from "../../equipment/kitView.ts";
import { loadIconIndex, paintIcon } from "../../screens/icons.ts";
import "./gunMissions.css";

export function closeGunMissions(): void {
  document.querySelector<HTMLDialogElement>("dialog.pb-gun-missions[open]")?.close();
}

export function openGunMissions(ctl: Lobby2017): void {
  if (document.querySelector("dialog.pb-gun-missions[open]")) return;
  const panel = node("dialog", "pb-gun-missions");
  panel.setAttribute("aria-labelledby", "mission-title");
  const header = node("header"), title = node("h2", "", "Missions");
  title.id = "mission-title";
  const summary = node("span");
  summary.setAttribute("role", "status");
  header.append(title, summary, control("Close", () => panel.close()));
  const grid = node("div", "gm-grid");
  grid.tabIndex = 0;
  grid.setAttribute("aria-label", "Weapon missions");
  const cards = gunMissions.map((m, i) => {
    const card = node("article"), top = node("div", "gm-top");
    const status = node("span", "", String(i + 1).padStart(2, "0"));
    top.append(node("h3", "", m.title), status);
    const rail = node("div", "gm-art"), sprite = node("div");
    rail.append(sprite);
    const progress = node("progress");
    progress.max = m.goal;
    progress.setAttribute("aria-label", m.title + " " + missionObjective(m));
    const count = node("strong", "", "— / " + m.goal);
    const meter = node("div", "gm-meter");
    meter.append(progress, count);
    const reward = node("div", "gm-reward");
    reward.append(node("b", "", m.name), node("span", "", "+" + m.credits.toLocaleString("en-US") + " credits"));
    card.append(top, node("p", "", `Get ${m.goal} ${m.weapon} ${missionObjective(m)}`), meter, rail, reward);
    grid.append(card);
    return { card, progress, count, sprite, status };
  });
  const retry = control("Retry", () => void refresh());
  const footer = node("footer");
  footer.append(node("span", "", "Online and hosted bot matches count. Rewards are permanent and automatic. Owned guns still earn credits."), retry);
  panel.append(header, grid, footer);
  document.body.append(panel);
  const abort = new AbortController();
  panel.onclose = () => { abort.abort(); panel.remove(); };
  panel.showModal();
  void loadIconIndex().then(() => {
    if (!panel.open) return;
    cards.forEach(({ sprite }, i) => paintIcon(sprite, gunMissions[i].gun, 196, 64));
  });
  async function refresh() {
    retry.hidden = true;
    summary.textContent = "Loading progress…";
    try {
      const response = await fetch(accountApiUrl("/api/missions/read"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: btoa(String.fromCharCode(...ctl.deps.token)) }),
        signal: abort.signal,
      });
      if (!response.ok) throw new Error();
      const { progress } = await response.json();
      if (!progress || typeof progress !== "object") throw new Error();
      let complete = 0;
      cards.forEach((view, i) => {
        const m = gunMissions[i], kills = progress[m.id] ?? 0;
        const done = kills >= m.goal;
        if (done) complete++;
        view.card.classList.toggle("gm-complete", done);
        view.progress.value = kills;
        if (done) view.status.textContent = "Reward delivered";
        view.count.textContent = `${kills} / ${m.goal}`;
      });
      summary.textContent = `${complete} / ${cards.length} complete`;
    } catch {
      summary.textContent = "Progress unavailable";
      retry.hidden = false;
    }
  }
  void refresh();
}
