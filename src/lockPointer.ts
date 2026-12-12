// Pointer lock with raw mouse counts (no OS acceleration): the original reads raw DirectInput counts
// (i3InputDx 0x100ae220). Browsers without `unadjustedMovement` (Firefox/Safari) fall back to the plain lock.
// Other refusals (no user gesture, window not focused) reject once; callers catch them and leave the blocker up.
let touchPlay = false;
/** Touch play (game/touchControls.ts): the on-screen controls stand in for pointer lock, so re-lock requests succeed at once. */
export const setTouchPlay = (on: boolean): void => { touchPlay = on; };
export const isTouchPlay = (): boolean => touchPlay;

export function lockPointer(): Promise<void> {
  if (touchPlay) return Promise.resolve();
  const body = document.body as { requestPointerLock(o?: { unadjustedMovement: boolean }): Promise<void> | void };
  try {
    return Promise.resolve(body.requestPointerLock({ unadjustedMovement: true })).catch((err: unknown) => {
      if ((err as { name?: string } | null)?.name !== "NotSupportedError") throw err;
      return Promise.resolve(body.requestPointerLock());
    });
  } catch {
    try { return Promise.resolve(body.requestPointerLock()); } catch (err) { return Promise.reject(err); }
  }
}
