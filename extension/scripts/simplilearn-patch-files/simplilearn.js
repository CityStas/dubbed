import { BaseHelper } from "./base.js";

const SIMPLILEARN_MEDIA_HOST_RE = /(^|\.)simplilearn\.com$/i;
const MEDIA_WAIT_MS = 3_000;
const MEDIA_POLL_MS = 150;

function normalizeMediaUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  try {
    const url = new URL(raw, window.location.href);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return undefined;
    }
    if (!SIMPLILEARN_MEDIA_HOST_RE.test(url.hostname)) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function readFromVideoElement(preferred) {
  const candidates = [];
  if (preferred) {
    candidates.push(preferred);
  }
  for (const element of document.querySelectorAll("video")) {
    if (!candidates.includes(element)) {
      candidates.push(element);
    }
  }
  for (const element of candidates) {
    const url = normalizeMediaUrl(element.currentSrc || element.src);
    if (url) {
      return url;
    }
  }
  return undefined;
}

function readFromJwPlayer() {
  try {
    const jw = window.jwplayer;
    if (typeof jw !== "function") {
      return undefined;
    }
    const player = jw();
    if (!player) {
      return undefined;
    }
    let item =
      typeof player.getPlaylistItem === "function"
        ? player.getPlaylistItem()
        : undefined;
    if (!item && typeof player.getPlaylist === "function") {
      const playlist = player.getPlaylist();
      const index =
        typeof player.getPlaylistIndex === "function"
          ? player.getPlaylistIndex()
          : 0;
      if (Array.isArray(playlist)) {
        item = playlist[index];
      }
    }
    if (!item) {
      return undefined;
    }
    const rawCandidates = [item.file];
    if (Array.isArray(item.sources)) {
      for (const source of item.sources) {
        rawCandidates.push(source && source.file);
      }
    }
    for (const candidate of rawCandidates) {
      const url = normalizeMediaUrl(candidate);
      if (url) {
        return url;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function readFromPerformanceEntries() {
  try {
    const entries = performance.getEntriesByType("resource");
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const url = normalizeMediaUrl(entries[index] && entries[index].name);
      if (url && /\.mp4(\?|$)/i.test(url)) {
        return url;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function getMediaUrl(video) {
  return (
    readFromVideoElement(video) ||
    readFromJwPlayer() ||
    readFromPerformanceEntries()
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default class SimplilearnHelper extends BaseHelper {
  async getVideoId(_url) {
    const deadline = Date.now() + MEDIA_WAIT_MS;
    for (;;) {
      const mediaUrl = getMediaUrl(this.video);
      if (mediaUrl) {
        try {
          const parsed = new URL(mediaUrl);
          return `${parsed.hostname}${parsed.pathname}`;
        } catch {
          return mediaUrl;
        }
      }
      if (Date.now() >= deadline) {
        return undefined;
      }
      await sleep(MEDIA_POLL_MS);
    }
  }
}
