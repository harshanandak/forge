export function onAbort(signal: AbortSignal, listener: () => void): () => void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    listener();
  };
  if (signal.aborted) {
    run();
    return () => {};
  }
  signal.addEventListener("abort", run, { once: true });
  return () => {
    done = true;
    signal.removeEventListener("abort", run);
  };
}
