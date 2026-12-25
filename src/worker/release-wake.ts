import { createServer } from "node:net";

// The deployment probe runs inside the first worker's Linux machine. A
// connection carries no job identity or data. It only interrupts an empty
// queue sleep in slot zero, never an active claim, error or deferred backoff.
export function listenForReleaseWake(release: string) {
  let wake: (() => void) | undefined;
  const server = createServer(socket => {
    socket.destroy();
    wake?.();
  });
  server.on("error", () => console.warn("Release wake unavailable, continuing normal polling"));
  server.listen("\0postil-release-" + release);
  server.unref();

  return {
    server,
    wait(ms: number): Promise<boolean> {
      return new Promise(resolve => {
        const finish = (woken: boolean) => {
          clearTimeout(timer);
          wake = undefined;
          resolve(woken);
        };
        const timer = setTimeout(() => finish(false), ms);
        wake = () => finish(true);
      });
    },
    close() {
      server.close();
      wake?.();
    },
  };
}
