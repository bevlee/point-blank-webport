import { claimSessionTab } from "../net/sessionTab.ts";
import { openPlayerSession, tokenToBytes, type PlayerIdentity, type PlayerSessionResult } from "../net/accountApi.ts";
import type { AccountSession } from "./accountScreen.ts";
import "./playerEntry.css";

const LINK_REASON = "Sign in with Bevsoft to keep your progress across multiple devices.";
let dialogId = 0;

function dialog(title: string, message: string): HTMLDialogElement {
  const modal = document.createElement("dialog");
  modal.className = "pb-player-dialog";
  const heading = document.createElement("h2");
  heading.textContent = title; heading.id = `pb-player-title-${++dialogId}`;
  modal.setAttribute("aria-labelledby", heading.id);
  const text = document.createElement("p"); text.textContent = message;
  modal.append(heading, text);
  modal.addEventListener("close", () => modal.remove());
  document.body.append(modal);
  return modal;
}

function button(parent: HTMLElement, label: string, run: () => void, secondary = false): HTMLButtonElement {
  const control = document.createElement("button");
  control.type = "button"; control.className = secondary ? "pb-player-secondary" : "pb-player-action";
  control.textContent = label; control.addEventListener("click", run); parent.append(control); return control;
}

function authLink(parent: HTMLElement, href: string, label: string, secondary = false): void {
  const link = document.createElement("a");
  link.className = secondary ? "pb-player-secondary" : "pb-player-action"; link.textContent = label; link.href = href; parent.append(link);
}

function legacyLink(parent: HTMLElement): void {
  button(parent, "Existing PB account", () => {
    const url = new URL(location.href); url.searchParams.set("account", "local"); location.assign(url);
  }, true);
}

function installAccountMenu(identity: PlayerIdentity): void {
  document.getElementById("pb-player-account")?.remove();
  const controls = document.createElement("div"); controls.id = "pb-player-account"; controls.className = "pb-player-account";
  if (identity.kind === "guest" && identity.auth) {
    const auth = identity.auth;
    const open = button(controls, "Link Bevsoft", () => {
      const modal = dialog("Link Bevsoft", LINK_REASON);
      authLink(modal, auth.login, "Sign in with Bevsoft");
      button(modal, "Back to game", () => modal.close(), true);
      modal.showModal();
    }, true);
    open.setAttribute("aria-label", "Link Bevsoft to play on multiple devices");
  } else {
    const label = document.createElement("span");
    label.textContent = identity.kind === "bevsoft" ? "Bevsoft linked" : identity.kind === "local" ? "PB account" : "Guest";
    controls.append(label);
  }
  document.body.append(controls);
}

function chooseName(auth: PlayerIdentity["auth"], guestOnly: boolean): Promise<PlayerIdentity> {
  return new Promise(resolve => {
    const modal = dialog("Choose your name", "This is how other players will see you.");
    modal.addEventListener("cancel", event => event.preventDefault());
    const form = document.createElement("form");
    const label = document.createElement("label"); label.textContent = "Player name"; label.htmlFor = "pb-player-name";
    const input = document.createElement("input");
    input.id = "pb-player-name"; input.name = "name"; input.required = true; input.minLength = 3; input.maxLength = 16;
    input.autocomplete = "off"; input.placeholder = "Your player name";
    form.noValidate = true;
    const error = document.createElement("p"); error.id = "pb-player-name-error"; error.className = "pb-player-error";
    error.setAttribute("role", "alert"); input.setAttribute("aria-describedby", error.id);
    const submit = document.createElement("button"); submit.type = "submit"; submit.className = "pb-player-action"; submit.textContent = "Start playing";
    form.append(label, input, error, submit); modal.append(form);
    if (auth) {
      const reason = document.createElement("p"); reason.className = "pb-player-divider"; reason.textContent = LINK_REASON; modal.append(reason);
      authLink(modal, auth.login, "Sign in with Bevsoft", true);
    }
    legacyLink(modal);
    form.addEventListener("submit", event => {
      event.preventDefault(); if (submit.disabled) return;
      if (input.value.trim().length < 3) {
        error.textContent = "Enter at least 3 characters.";
        input.focus();
        return;
      }
      error.textContent = ""; input.disabled = true; submit.disabled = true; submit.textContent = "Checking name…";
      void openPlayerSession({ guestOnly, name: input.value.trim() }).then(result => {
        if (result.kind === "choose-name") throw new Error("Choose a player name to continue.");
        modal.close(); resolve(result);
      }).catch(failure => {
        error.textContent = failure instanceof Error ? failure.message : "Could not check that name. Try again.";
        input.disabled = false; submit.disabled = false; submit.textContent = "Start playing"; input.focus();
      });
    });
    modal.showModal(); input.focus();
  });
}

function retrySession(error: unknown): Promise<{ result: PlayerSessionResult; guestOnly: boolean }> {
  return new Promise(resolve => {
    const modal = dialog("Could not connect", error instanceof Error ? error.message : "Please try again.");
    modal.addEventListener("cancel", event => event.preventDefault());
    const retry = (guestOnly: boolean) => {
      const buttons = modal.querySelectorAll("button"); buttons.forEach(b => { b.disabled = true; });
      void openPlayerSession({ guestOnly }).then(result => { modal.close(); resolve({ result, guestOnly }); }).catch(failure => {
        modal.querySelector("p")!.textContent = failure instanceof Error ? failure.message : "Please try again.";
        buttons.forEach(b => { b.disabled = false; });
      });
    };
    button(modal, "Try again", () => retry(false));
    button(modal, "Continue as guest", () => retry(true), true);
    legacyLink(modal); modal.showModal();
  });
}

export async function enterPlayerSession(onClaim?: () => void): Promise<AccountSession> {
  const url = new URL(location.href);
  if (url.searchParams.get("account") === "local") {
    await (await import("./accountScreen.ts")).showAccountScreen();
    url.searchParams.delete("account"); history.replaceState(null, "", url);
  }
  const loading = dialog("Opening Point Blank", "Please wait…");
  loading.classList.add("pb-connecting");
  loading.setAttribute("aria-live", "polite");
  loading.addEventListener("cancel", event => event.preventDefault()); loading.showModal();
  // The first login assigns a player ID. Keep the same lock before and after that change.
  await claimSessionTab("browser", () => {
    loading.querySelector("h2")!.textContent = "Point Blank is open in another tab";
    loading.querySelector("p")!.textContent = "Return to that tab to play, or close it to continue here automatically.";
    legacyLink(loading);
  });
  loading.querySelector("h2")!.textContent = "Opening Point Blank";
  loading.querySelector("p")!.textContent = "Please wait…";
  loading.querySelector("button")?.remove();
  onClaim?.();
  let opened: { result: PlayerSessionResult; guestOnly: boolean };
  try { opened = { result: await openPlayerSession(), guestOnly: false }; }
  catch (error) { loading.close(); opened = await retrySession(error); }
  if (loading.open) loading.close();
  const identity = opened.result.kind === "choose-name" ? await chooseName(opened.result.auth, opened.guestOnly) : opened.result;
  installAccountMenu(identity);
  return { token: tokenToBytes(identity.token), username: identity.nickname };
}
