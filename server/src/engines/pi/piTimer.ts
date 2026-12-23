// Node turns a timeout above a signed 32-bit millisecond delay into a 1 ms timer.
export const MAX_DELAY_MS = 2_147_483_647;
const STEP_SECONDS = Math.floor(MAX_DELAY_MS / 1000);

export function startPiTimer(seconds: number, expire: () => void): () => void {
  let timer: NodeJS.Timeout;
  function schedule(left: number) {
    const step = Math.min(left, STEP_SECONDS);
    timer = setTimeout(left > step ? () => schedule(left - step) : expire, step * 1000);
    timer.unref();
  }
  schedule(seconds);
  return () => clearTimeout(timer);
}
