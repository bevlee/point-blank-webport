// The browser session endpoint rotates the token. Serialize entry before requesting it.
let release: (() => void) | undefined;

export function releaseSessionTab(): void {
  release?.();
  release = undefined;
}

export async function claimSessionTab(profile: string, waiting: () => void): Promise<void> {
  if (!navigator.locks) return; // Server login still checks other browsers and devices.
  const name = "pb-session:" + profile;
  await new Promise<void>((ready, reject) => {
    const hold = async () => {
      const lifetime = new Promise<void>(resolve => { release = resolve; });
      window.addEventListener("pagehide", releaseSessionTab, { once: true });
      ready();
      await lifetime;
    };
    navigator.locks.request(name, { ifAvailable: true }, async lock => {
      if (lock) return hold();
      waiting();
      await navigator.locks.request(name, hold);
    }).catch(reject);
  });
}
