import { mp4ToGif } from "./converter.js";
import { fetchOrStall } from "./net.js";
import { loadSettings } from "./settings.js";
import { checkGifLength, pickVariant, videoGifSettings } from "./video.js";

const MP4_URL = /^https:\/\/video\.twimg\.com\/tweet_video\/[\w-]+\.mp4(\?.*)?$/;
const VIDEO_URL = /^https:\/\/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/\d+\/[\w/-]+\.mp4(\?.*)?$/;

// Object URLs handed to downloads.download must stay alive until the
// download finishes, so track them and revoke on completion.
const pendingUrls = new Map();

function release(id) {
  const url = pendingUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    pendingUrls.delete(id);
  }
}

browser.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state === "complete" || state === "interrupted") release(delta.id);
});

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await browser.downloads.download({ url, filename, conflictAction: "uniquify" });
    pendingUrls.set(id, url);
    // A small file can finish before the line above runs, and then its
    // onChanged event has already been and gone.
    const [item] = await browser.downloads.search({ id });
    if (!item || item.state !== "in_progress") release(id);
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function fetchMp4(url) {
  // video.twimg.com 403s any non-X Referer, so send none.
  const res = await fetchOrStall(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`fetch failed: HTTP ${res.status}`);
  return res.blob();
}

async function handle(port, { url, variants, seconds, basename, format }) {
  let settings = format === "mp4" ? null : await loadSettings();
  if (variants) {
    if (settings) {
      if (!(seconds > 0)) throw new Error("couldn't tell how long this video is; play it first, or use MP4");
      checkGifLength(seconds);
      settings = videoGifSettings(variants, seconds, settings);
    }
    // X sometimes hands out links on another CDN host. The same files are on
    // video.twimg.com, the only host we have permission for, so use that.
    const { pathname, search } = new URL(pickVariant(variants, settings?.maxWidth ?? 0).url);
    url = `https://video.twimg.com${pathname}${search}`;
    if (!VIDEO_URL.test(url)) throw new Error("unexpected video url");
  } else if (!MP4_URL.test(url)) {
    throw new Error("not a twitter GIF url");
  }

  if (format === "mp4") {
    // Let Firefox stream it to disk with its own progress, rather than holding
    // the whole video in memory here. Extension downloads send no Referer,
    // which is what video.twimg.com needs.
    await browser.downloads.download({ url, filename: `${basename}.mp4`, conflictAction: "uniquify" });
    return;
  }

  const send = (msg) => {
    try {
      port.postMessage(msg);
    } catch {
      // Tab navigated away; keep going so the download still lands.
    }
  };
  send({ type: "progress", stage: "fetch", value: 0 });
  const blob = await fetchMp4(url);
  const gif = await mp4ToGif(blob, settings, (value) => send({ type: "progress", stage: "encode", value }));
  await saveBlob(gif, `${basename}.gif`);
}

// Firefox stops an idle event page after ~30s, even mid-conversion, and
// neither open ports nor timers count as activity. Extension API calls do,
// so make a cheap one every few seconds while any job is running.
let activeJobs = 0;
let keepAliveTimer = null;

async function keepAlive(job) {
  if (activeJobs++ === 0) {
    keepAliveTimer = setInterval(() => browser.runtime.getPlatformInfo(), 10_000);
  }
  try {
    return await job();
  } finally {
    if (--activeJobs === 0) clearInterval(keepAliveTimer);
  }
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "xgd-download") return;
  port.onMessage.addListener(async (msg) => {
    try {
      await keepAlive(() => handle(port, msg));
      port.postMessage({ type: "done" });
    } catch (err) {
      console.error("[X Giffer]", err);
      try {
        port.postMessage({ type: "error", message: String(err?.message || err) });
      } catch {}
    }
  });
});
