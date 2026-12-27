/**
 * A deadline that can be re-armed and that also follows a parent AbortSignal (client disconnect).
 * `timedOut` lets us tell "upstream too slow" apart from "client went away".
 */
export interface Deadline {
  signal: AbortSignal;
  arm(ms: number): void;
  clear(): void;
  dispose(): void;
  readonly timedOut: boolean;
}

export function createDeadline(parent: AbortSignal): Deadline {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) controller.abort(parent.reason);
  else parent.addEventListener('abort', onParentAbort, { once: true });

  return {
    signal: controller.signal,
    arm(ms: number) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('upstream deadline exceeded'));
      }, ms);
    },
    clear() {
      clearTimeout(timer);
    },
    dispose() {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
    get timedOut() {
      return timedOut;
    },
  };
}


