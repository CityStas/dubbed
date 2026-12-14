/**
 * [bilibili] Аудио для Яндекса с Bilibili.
 *
 * Яндекс НЕ умеет переводить страницы Bilibili по URL: на `translate` с
 * `https://www.bilibili.com/video/BV…` сервер отвечает `FAILED` («Возникла
 * ошибка при переводе, попробуйте позже», `shouldRetry` 1/7), потому что его
 * краулер не может достать видео с Bilibili. Поэтому идём тем же путём, что и
 * для локальных файлов (`file:///…/video.mp4`):
 *
 *  1. Подменяем цель для Яндекса на синтетический `https://youtu.be/<id>` —
 *     по нему у Яндекса уже отлажен сценарий «клиент сам пришлёт аудио»
 *     (`AUDIO_REQUESTED`).
 *  2. Сами берём аудиодорожку из DASH-плеера Bilibili и заливаем её чанками в
 *     Яндекс (`audioDownloader/strategies/bilibili.ts`).
 *
 * Источники дорожки перебираются по надёжности:
 *  - `window.__playinfo__` → `data.dash.audio[*].baseUrl` / `data.durl`;
 *  - Performance Resource Timing → любые `.m4s` с id аудиодорожки (302xx) на
 *    любом CDN (у Bilibili их много: bilivideo.com, akamaized.net, mcdn и т.п.);
 *  - API `x/player/playurl` (bvid + cid из `__INITIAL_STATE__`) — свежие
 *    подписанные ссылки, даже если плеер ещё ничего не запросил или ссылки в
 *    performance уже протухли.
 *
 * Байты читает сам контент-скрипт (он живёт в MAIN-мире страницы), поэтому
 * CORS к CDN Bilibili обычно не мешает — ровно так же грузит дорожку штатный
 * плеер. Если всё же режет CORS/сеть, пробуем через фоновый XHR расширения
 * (`GM_fetch`).
 */

import { GM_fetch } from "../utils/gm";

/** Размер чанка совпадает с локальным/YouTube путём (сервер уже умеет такие). */
export const BILIBILI_CHUNK_SIZE = 5_295_308;

const YOUTUBE_ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Все аудиодорожки Bilibili имеют id в диапазоне 302xx (30216, 30232, 30280…). */
const BILIBILI_AUDIO_TRACK_ID_MIN = 30200;
const BILIBILI_AUDIO_TRACK_ID_MAX = 30299;

const BILIBILI_PLAYURL_API = "https://api.bilibili.com/x/player/playurl";

type BilibiliAudioSource = {
  urls: string[];
};

type PlayinfoLike = {
  data?: {
    dash?: {
      audio?: Array<Record<string, unknown>>;
    };
    durl?: Array<Record<string, unknown>>;
    cid?: number | string;
  };
  dash?: {
    audio?: Array<Record<string, unknown>>;
  };
  durl?: Array<Record<string, unknown>>;
};

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function collectTrackUrls(item: Record<string, unknown> | undefined): string[] {
  if (!item) {
    return [];
  }
  const urls: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value && !urls.includes(value)) {
      urls.push(value);
    }
  };

  push(item.baseUrl);
  push(item.base_url);
  push(item.url);
  const backups = item.backupUrl ?? item.backup_url;
  if (Array.isArray(backups)) {
    for (const backup of backups) {
      push(backup);
    }
  }
  return urls;
}

function isAudioTrackId(id: number): boolean {
  return id >= BILIBILI_AUDIO_TRACK_ID_MIN && id <= BILIBILI_AUDIO_TRACK_ID_MAX;
}

function getTrackIdFromUrl(url: string): number {
  const match = /-(\d{5,6})\.m4s/i.exec(url);
  return match ? Number(match[1]) : 0;
}

function readPlayinfo(): PlayinfoLike | null {
  try {
    const raw = (globalThis as Record<string, unknown>).__playinfo__;
    if (!raw) {
      return null;
    }
    if (typeof raw === "string") {
      return JSON.parse(raw) as PlayinfoLike;
    }
    return raw as PlayinfoLike;
  } catch {
    return null;
  }
}

function pickAudioUrlsFromData(
  data: PlayinfoLike["data"] | PlayinfoLike | null | undefined,
): string[] {
  if (!data) {
    return [];
  }
  const dashAudio = data.dash?.audio;

  if (Array.isArray(dashAudio) && dashAudio.length) {
    const tracks = dashAudio
      .map((track) => ({ track, urls: collectTrackUrls(track) }))
      .filter((entry) => entry.urls.length > 0);
    if (tracks.length) {
      // Предпочитаем обычный AAC (mp4a): его Яндекс точно переваривает.
      // Хайрез/долби (flac/ec-3) могут не пройти по кодеку.
      const isAac = (entry: { track: Record<string, unknown> }) =>
        /mp4a/i.test(String(entry.track.codecs ?? entry.track.codecId ?? ""));
      const pool = tracks.some(isAac) ? tracks.filter(isAac) : tracks;
      pool.sort(
        (a, b) =>
          Number(b.track.bandwidth ?? 0) - Number(a.track.bandwidth ?? 0),
      );
      return pool[0].urls;
    }
  }

  const durl = data.durl;
  if (Array.isArray(durl) && durl.length) {
    return durl.flatMap((part) => collectTrackUrls(part));
  }

  return [];
}

function getAudioFromPerformanceEntries(): BilibiliAudioSource | null {
  try {
    if (typeof performance === "undefined") {
      return null;
    }
    const entries = performance.getEntriesByType("resource");
    const urls: string[] = [];
    // С конца: последние запросы — от текущего ролика, а не от предыдущего.
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const url = entries[index].name;
      if (!/\.m4s(\?|$)/i.test(url)) {
        continue;
      }
      if (!isAudioTrackId(getTrackIdFromUrl(url))) {
        continue;
      }
      if (!urls.includes(url)) {
        urls.push(url);
      }
      if (urls.length >= 4) {
        break;
      }
    }
    if (urls.length) {
      return { urls };
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Текущая аудиодорожка страницы Bilibili (primary + backup URL'ы).
 * Возвращает null, если плеер ещё не отдал playinfo и в performance пусто.
 */
export function getBilibiliAudioSource(): BilibiliAudioSource | null {
  const playinfo = readPlayinfo();
  const data = playinfo?.data ?? playinfo;
  const urls = pickAudioUrlsFromData(data);
  if (urls.length) {
    return { urls };
  }

  return getAudioFromPerformanceEntries();
}

/** Есть ли у страницы хоть какая-то дорожка для заливки. */
export function hasBilibiliAudioSource(): boolean {
  return getBilibiliAudioSource() !== null;
}

type BilibiliVideoRef = {
  bvid: string;
  cid?: number | string;
};

function readInitialState(): Record<string, any> | null {
  try {
    const raw = (globalThis as Record<string, unknown>).__INITIAL_STATE__;
    if (!raw) {
      return null;
    }
    if (typeof raw === "string") {
      return JSON.parse(raw) as Record<string, any>;
    }
    return raw as Record<string, any>;
  } catch {
    return null;
  }
}

function getBilibiliVideoRef(): BilibiliVideoRef | null {
  const state = readInitialState();
  const videoData = state?.videoData;
  const bvid =
    (typeof state?.bvid === "string" && state.bvid) ||
    (typeof videoData?.bvid === "string" && videoData.bvid) ||
    (typeof location !== "undefined"
      ? /BV[0-9A-Za-z]{10}/.exec(location.pathname)?.[0]
      : undefined);
  if (!bvid) {
    return null;
  }
  const playinfo = readPlayinfo();
  const rawCid =
    state?.cid ?? videoData?.cid ?? (playinfo?.data as { cid?: unknown })?.cid;
  const cid =
    typeof rawCid === "number" || typeof rawCid === "string"
      ? rawCid
      : undefined;
  return { bvid, cid };
}

/**
 * Свежие ссылки на дорожки через playurl API (bvid + cid берём со страницы).
 * Работает и тогда, когда плеер ещё ничего не грузил, и когда ссылки в
 * performance уже истекли по deadline.
 */
async function fetchBilibiliAudioSourceFromApi(
  signal?: AbortSignal,
): Promise<BilibiliAudioSource | null> {
  const ref = getBilibiliVideoRef();
  if (!ref || ref.cid === undefined) {
    return null;
  }

  const params = new URLSearchParams({
    bvid: ref.bvid,
    cid: String(ref.cid),
    fnval: "4048",
    fnver: "0",
    fourk: "1",
  });

  try {
    const response = await fetch(`${BILIBILI_PLAYURL_API}?${params}`, {
      credentials: "include",
      signal,
    });
    if (!response.ok) {
      return null;
    }
    const json = (await response.json()) as {
      code?: number;
      data?: PlayinfoLike["data"];
    };
    if (json.code !== 0 || !json.data) {
      return null;
    }
    const urls = pickAudioUrlsFromData(json.data);
    return urls.length ? { urls } : null;
  } catch {
    return null;
  }
}

function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Ждёт появления дорожки: пользователь может нажать «Перевести видео» раньше,
 * чем плеер запросит аудио. Сначала смотрим playinfo/performance, затем
 * пробуем playurl API, и ещё немного ждём появления `.m4s` в performance.
 */
export async function resolveBilibiliAudioSource(
  options: { waitMs?: number; signal?: AbortSignal } = {},
): Promise<BilibiliAudioSource | null> {
  const waitMs = options.waitMs ?? 8_000;
  const { signal } = options;
  const deadline = Date.now() + waitMs;
  let apiAttempted = false;

  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const source = getBilibiliAudioSource();
    if (source) {
      return source;
    }

    if (!apiAttempted) {
      apiAttempted = true;
      const apiSource = await fetchBilibiliAudioSourceFromApi(signal);
      if (apiSource) {
        return apiSource;
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return null;
    }
    await waitForDelay(Math.min(400, remaining), signal);
  }
}

/**
 * Стабильный 11-символьный id в алфавите YouTube для конкретного ролика
 * Bilibili. Один и тот же ролик → один и тот же id → попадание в кэш Яндекса
 * при повторном переводе.
 */
export function buildBilibiliVideoId(videoKey: string): string {
  const high = BigInt(fnv1a(videoKey, 0x811c9dc5));
  const low = BigInt(fnv1a(`dubbed:bilibili:${videoKey}`, 0x01000193));
  let value = (high << 32n) | low;

  let id = "";
  for (let index = 0; index < 11; index += 1) {
    id += YOUTUBE_ID_ALPHABET[Number(value & 63n)];
    value >>= 6n;
  }
  return id;
}

/** Пара `url`/`videoId`, которую увидят Яндекс и весь остальной пайплайн. */
export function buildBilibiliApiTarget(videoKey: string): {
  url: string;
  videoId: string;
} {
  const videoId = buildBilibiliVideoId(videoKey);
  return { url: `https://youtu.be/${videoId}`, videoId };
}

async function fetchBufferViaPage(
  url: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetch(url, {
    credentials: "omit",
    // ⚠️ CDN Bilibili (bilivideo) отдаёт 567/403 на «голый» GET ссылок из
    // playurl API — им обязательно нужен Range, как у штатного плеера.
    headers: { Range: "bytes=0-" },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Bilibili audio HTTP ${response.status}`);
  }
  return await response.arrayBuffer();
}

async function fetchBufferViaGm(
  url: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await GM_fetch(url, {
    forceGmXhr: true,
    headers: { Range: "bytes=0-" },
    signal,
    timeout: 60_000,
  });
  if (!response.ok) {
    throw new Error(`Bilibili audio HTTP ${response.status}`);
  }
  return await response.arrayBuffer();
}

/**
 * Скачивает аудиофайл Bilibili в памяти страницы. Перебирает primary и backup
 * URL'ы: CDN у Bilibili зеркалируется, и один из них обычно отвечает. Если
 * страничный fetch режет CORS/сеть — повторяем через фоновый XHR расширения.
 */
export async function fetchBilibiliAudioBuffer(
  urls: string[],
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  let lastError: unknown;

  for (const url of urls) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      return await fetchBufferViaPage(url, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      lastError = error;
    }
  }

  for (const url of urls) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      return await fetchBufferViaGm(url, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      lastError = error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to fetch Bilibili audio");
}
