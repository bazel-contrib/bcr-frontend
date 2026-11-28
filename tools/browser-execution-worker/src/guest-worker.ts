import { runGuestAction, type GuestAction } from "./guest.js";

self.addEventListener("message", async (event: MessageEvent<{ action: GuestAction; distro?: string }>) => {
  try {
    const result = await runGuestAction(event.data.action, new AbortController().signal, event.data.distro,
      progress => self.postMessage({ progress }),
      memory => self.postMessage({ memory }));
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
}, { once: true });
