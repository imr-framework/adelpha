import { inspect } from "./datasetVolume";
self.onmessage = async ({ data }: { data: Uint8Array }) => {
  try {
    const vol = await inspect(data);
    const sha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
      (n) => n.toString(16).padStart(2, "0"),
    ).join("");
    self.postMessage({ ...vol, sha256 }, { transfer: [vol.pixels.buffer] });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
