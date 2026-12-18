/**
 * [simplilearn] Аудио для Яндекса с `lms.simplilearn.com`.
 *
 * Плеер на LMS — JW Player 8, внутри обычный `<video class="jw-video">` с
 * прямым MP4 на `cfsigned.simplilearn.com/MP4/...`. Ссылка отдаётся CloudFront
 * только с сессионными cookie (`withCredentials: true` в конфиге JW Player):
 * без них `curl`/краулер Яндекса получают 403, а `fetch` со страницы режется
 * CORS. Поэтому, как и для Bilibili/локальных файлов, идём схемой
 * «синтетический youtu.be-id + собственная заливка аудио»:
 *
 *  1. `buildSimplilearnApiTarget` даёт стабильный `youtu.be/<id>` по ключу
 *     ролика (хост + путь MP4) — Яндекс попросит аудио (`AUDIO_REQUESTED`).
 *  2. `fetchSimplilearnAudioMp4` вытаскивает из MP4 ТОЛЬКО аудио-дорожку:
 *     `moov` → `trak` с `hdlr = soun` → `stsz`/`stsc`/`stco` → Range-запросы
 *     на каждый аудио-чанк (~16 КБ, вперемешку с видео) → сборка audio-only
 *     MP4 (`ftyp` + `moov` без видеотрека + `mdat` с переписанными `stco`).
 *     Ролик весит 100+ МБ, а звук ~4 МБ — целиком качать и заливать слишком
 *     долго. Если разобрать `moov` не вышло — фолбэк на полный файл.
 *  3. `audioDownloader/strategies/simplilearn.ts` заливает полученный
 *     audio-only MP4 в Яндекс (одним куском, если влезает в 5 295 308 байт),
 *     поставив `<video>` на паузу, чтобы плеер не душил загрузку.
 *  4. Неудачная сессия Яндекса кэшируется по `youtu.be/<id>` («Видео
 *     недоступно для перевода»), поэтому на повторе после `FAILED` id
 *     меняется на следующее поколение (`rotateSimplilearnVideoId`).
 *
 * ⚠️ CORS: CloudFront не отдаёт `Access-Control-Allow-Origin`, поэтому обычный
 * `fetch` со страницы режется браузером. Расширение поднимает DNR-правило
 * (id 9004 в `extension/background/dnr-rules.ts`), которое добавляет
 * `Access-Control-Allow-Origin: https://lms.simplilearn.com` и
 * `Access-Control-Allow-Credentials: true` к ответам `cfsigned.simplilearn.com`.
 * Cookie CloudFront (`CloudFront-Policy`/`Signature`/`Key-Pair-Id`) браузер
 * прикладывает сам: `lms` и `cfsigned` — один сайт (`simplilearn.com`).
 */

import debug from "../utils/debug";
import { isAbortError, makeAbortError } from "../utils/errors";

/** Размер чанка совпадает с localfile/bilibili (сервер уже умеет такие). */
export const SIMPLILEARN_CHUNK_SIZE = 5_295_308;

const YOUTUBE_ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const SIMPLILEARN_MEDIA_HOST_RE = /(^|\.)simplilearn\.com$/i;

type JwPlaylistItem = {
  file?: unknown;
  sources?: Array<{ file?: unknown }>;
};

type JwPlayerLike = {
  getPlaylistItem?: () => JwPlaylistItem | undefined;
  getPlaylist?: () => JwPlaylistItem[] | undefined;
  getPlaylistIndex?: () => number;
};

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function normalizeMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  try {
    const url = new URL(raw, globalThis.location.href);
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

function readFromVideoElement(video?: HTMLVideoElement): string | undefined {
  const candidates: HTMLVideoElement[] = [];
  if (video) {
    candidates.push(video);
  }
  if (typeof document !== "undefined") {
    for (const element of document.querySelectorAll<HTMLVideoElement>("video")) {
      if (!candidates.includes(element)) {
        candidates.push(element);
      }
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

function readFromJwPlayer(): string | undefined {
  try {
    const jw = (globalThis as Record<string, unknown>).jwplayer;
    if (typeof jw !== "function") {
      return undefined;
    }
    const player = (jw as () => JwPlayerLike | undefined)();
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
    const rawCandidates: unknown[] = [item.file];
    if (Array.isArray(item.sources)) {
      for (const source of item.sources) {
        rawCandidates.push(source?.file);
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

function readFromPerformanceEntries(): string | undefined {
  try {
    if (typeof performance === "undefined") {
      return undefined;
    }
    const entries = performance.getEntriesByType("resource");
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const url = normalizeMediaUrl(entries[index]?.name);
      if (url && /\.mp4(\?|$)/i.test(url)) {
        return url;
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Текущая MP4-ссылка урока: сначала живой `<video>` (обновляется при смене
 * урока), затем JW Player, затем performance (если плеер ещё не создал тег).
 */
export function getSimplilearnMediaUrl(
  video?: HTMLVideoElement,
): string | undefined {
  return (
    readFromVideoElement(video) ??
    readFromJwPlayer() ??
    readFromPerformanceEntries()
  );
}

/** Ключ ролика: хост + путь файла (без query-подписи). */
export function getSimplilearnVideoKey(mediaUrl: string): string {
  try {
    const url = new URL(mediaUrl);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return mediaUrl;
  }
}

/**
 * Поколение синтетического id. Яндекс кэширует сессию перевода по
 * `youtu.be/<id>`, и после сорванной сессии (отмена, таймаут ожидания аудио)
 * тот же id начинает отвечать «Видео недоступно для перевода» — навсегда.
 * На повторе после `FAILED` берём id следующего поколения (см.
 * `VideoHandler.refreshVideoDataForRetry`).
 */
let videoIdGeneration = 0;

export function rotateSimplilearnVideoId(): number {
  videoIdGeneration += 1;
  return videoIdGeneration;
}

/**
 * Стабильный 11-символьный id в алфавите YouTube для конкретного урока.
 * Один и тот же файл → один и тот же id → попадание в кэш Яндекса.
 */
export function buildSimplilearnVideoId(videoKey: string): string {
  const high = BigInt(fnv1a(videoKey, 0x811c9dc5));
  const generationSuffix =
    videoIdGeneration > 0 ? `#${videoIdGeneration}` : "";
  const low = BigInt(
    fnv1a(`dubbed:simplilearn:v2:${videoKey}${generationSuffix}`, 0x01000193),
  );
  let value = (high << 32n) | low;

  let id = "";
  for (let index = 0; index < 11; index += 1) {
    id += YOUTUBE_ID_ALPHABET[Number(value & 63n)];
    value >>= 6n;
  }
  return id;
}

/** Пара `url`/`videoId`, которую увидят Яндекс и весь остальной пайплайн. */
export function buildSimplilearnApiTarget(videoKey: string): {
  url: string;
  videoId: string;
} {
  const videoId = buildSimplilearnVideoId(videoKey);
  return { url: `https://youtu.be/${videoId}`, videoId };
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
 * Ждёт появления MP4-ссылки: пользователь может нажать «Перевести» или
 * AUDIO_REQUESTED прийти раньше, чем плеер выставит `src`.
 */
export async function resolveSimplilearnMediaUrl(
  options: { waitMs?: number; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const waitMs = options.waitMs ?? 8_000;
  const { signal } = options;
  const deadline = Date.now() + waitMs;

  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const url = getSimplilearnMediaUrl();
    if (url) {
      return url;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return undefined;
    }
    await waitForDelay(Math.min(250, remaining), signal);
  }
}

function withTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) {
    return timeout;
  }
  const anyFn = (
    AbortSignal as unknown as {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  return anyFn ? anyFn([signal, timeout]) : signal;
}

async function fetchMediaRange(
  url: string,
  range: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  return fetch(url, {
    credentials: "include",
    headers: { Range: range },
    signal: withTimeout(signal, timeoutMs),
  });
}

/**
 * Размер файла через Range-запрос `bytes=0-0`: CloudFront отвечает 206 и
 * `Content-Range: bytes 0-0/<total>`, не отдавая весь 100+ МБ ролик.
 */
export async function fetchSimplilearnVideoSize(
  url: string,
  signal?: AbortSignal,
): Promise<number> {
  const response = await fetchMediaRange(url, "bytes=0-0", signal, 60_000);
  if (!response.ok) {
    throw new Error(`Simplilearn video HTTP ${response.status}`);
  }
  const contentRange = response.headers.get("content-range") || "";
  const total = /\/(\d+)\s*$/.exec(contentRange)?.[1];
  if (total) {
    return Number(total);
  }
  // Content-Range не CORS-safelisted: если DNR-правило с Expose-Headers ещё не
  // применилось, читаем полный размер через HEAD (Content-Length читается всегда).
  const head = await fetch(url, {
    method: "HEAD",
    credentials: "include",
    signal: withTimeout(signal, 60_000),
  });
  if (!head.ok) {
    throw new Error(`Simplilearn video HEAD HTTP ${head.status}`);
  }
  const contentLength = Number(head.headers.get("content-length") || 0);
  if (Number.isFinite(contentLength) && contentLength > 0) {
    return contentLength;
  }
  throw new Error("Simplilearn video size unknown");
}

/** Один кусок MP4 (`[start, end]` включительно) со страницы, с cookie. */
export async function fetchSimplilearnChunk(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetchMediaRange(
    url,
    `bytes=${start}-${end}`,
    signal,
    120_000,
  );
  if (!response.ok) {
    throw new Error(`Simplilearn video chunk HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Range-запрос с повтором: сеть до CloudFront периодически рвёт соединение
 * (в браузере это `TypeError: Failed to fetch`), а для сотен мелких кусков
 * аудио-дорожки один сбой не должен ронять всю загрузку.
 */
async function fetchSimplilearnChunkWithRetry(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
  attempts = 4,
): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) {
      throw makeAbortError();
    }
    try {
      return await fetchSimplilearnChunk(url, start, end, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      lastError = error;
      await waitForDelay(Math.min(1_500, 300 * (attempt + 1)), signal);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Simplilearn audio chunk failed");
}

type Mp4Box = {
  type: string;
  start: number;
  size: number;
  headerSize: number;
  payloadStart: number;
  end: number;
};

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, false);
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function parseMp4Boxes(
  view: DataView,
  start: number,
  end: number,
): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(view, offset);
    const type = readFourCC(view, offset + 4);
    let headerSize = 8;
    if (size === 1) {
      size =
        readU32(view, offset + 8) * 4_294_967_296 +
        readU32(view, offset + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) {
      break;
    }
    boxes.push({
      type,
      start: offset,
      size,
      headerSize,
      payloadStart: offset + headerSize,
      end: offset + size,
    });
    offset += size;
  }
  return boxes;
}

function findMp4Child(
  view: DataView,
  parent: Mp4Box,
  type: string,
): Mp4Box | undefined {
  return parseMp4Boxes(view, parent.payloadStart, parent.end).find(
    (box) => box.type === type,
  );
}

type SimplilearnAudioChunk = {
  offset: number;
  size: number;
};

type ParsedAudioMp4 = {
  ftyp: Uint8Array;
  moovBuf: Uint8Array;
  moovBox: Mp4Box;
  moovChildren: Mp4Box[];
  audioTrak: Mp4Box;
  offsetTable: Mp4Box;
  offsetTableIs64: boolean;
  chunks: SimplilearnAudioChunk[];
  totalAudioBytes: number;
};

/**
 * Разбирает `moov` MP4 и достаёт раскладку аудио-дорожки: список чанков
 * (абсолютные offset + размер) в `mdat`. Видео-сэмплы при этом не читаются.
 */
function parseAudioMp4(
  ftyp: Uint8Array,
  moovBuf: Uint8Array,
): ParsedAudioMp4 {
  const view = new DataView(
    moovBuf.buffer,
    moovBuf.byteOffset,
    moovBuf.byteLength,
  );
  const moovBox = parseMp4Boxes(view, 0, moovBuf.byteLength)[0];
  if (!moovBox || moovBox.type !== "moov") {
    throw new Error("Simplilearn MP4: moov box not found");
  }
  const moovChildren = parseMp4Boxes(
    view,
    moovBox.payloadStart,
    moovBox.end,
  );

  let audioTrak: Mp4Box | undefined;
  let stbl: Mp4Box | undefined;
  for (const child of moovChildren) {
    if (child.type !== "trak") {
      continue;
    }
    const mdia = findMp4Child(view, child, "mdia");
    const hdlr = mdia ? findMp4Child(view, mdia, "hdlr") : undefined;
    if (!hdlr || readFourCC(view, hdlr.payloadStart + 8) !== "soun") {
      continue;
    }
    const minf = findMp4Child(view, mdia!, "minf");
    stbl = minf ? findMp4Child(view, minf, "stbl") : undefined;
    audioTrak = child;
    break;
  }
  if (!audioTrak || !stbl) {
    throw new Error("Simplilearn MP4: audio track not found");
  }

  const stsz = findMp4Child(view, stbl, "stsz");
  const stsc = findMp4Child(view, stbl, "stsc");
  const stco = findMp4Child(view, stbl, "stco");
  const co64 = findMp4Child(view, stbl, "co64");
  const offsetTable = stco ?? co64;
  if (!stsz || !stsc || !offsetTable) {
    throw new Error("Simplilearn MP4: audio sample table incomplete");
  }

  const fixedSampleSize = readU32(view, stsz.payloadStart + 4);
  const sampleCount = readU32(view, stsz.payloadStart + 8);
  const sampleSizes = new Array<number>(sampleCount);
  if (fixedSampleSize > 0) {
    sampleSizes.fill(fixedSampleSize);
  } else {
    for (let index = 0; index < sampleCount; index += 1) {
      sampleSizes[index] = readU32(
        view,
        stsz.payloadStart + 12 + index * 4,
      );
    }
  }

  const stscEntryCount = readU32(view, stsc.payloadStart + 4);
  const runs: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let index = 0; index < stscEntryCount; index += 1) {
    runs.push({
      firstChunk: readU32(view, stsc.payloadStart + 8 + index * 12),
      samplesPerChunk: readU32(view, stsc.payloadStart + 12 + index * 12),
    });
  }
  if (runs.length === 0) {
    throw new Error("Simplilearn MP4: empty stsc");
  }

  const chunkCount = readU32(view, offsetTable.payloadStart + 4);
  const chunks: SimplilearnAudioChunk[] = [];
  let sampleIndex = 0;
  let runIndex = 0;
  let totalAudioBytes = 0;
  for (let chunkNumber = 1; chunkNumber <= chunkCount; chunkNumber += 1) {
    while (
      runIndex + 1 < runs.length &&
      runs[runIndex + 1].firstChunk <= chunkNumber
    ) {
      runIndex += 1;
    }
    const samplesPerChunk = runs[runIndex].samplesPerChunk;
    let chunkSize = 0;
    for (
      let sample = 0;
      sample < samplesPerChunk && sampleIndex < sampleCount;
      sample += 1, sampleIndex += 1
    ) {
      chunkSize += sampleSizes[sampleIndex];
    }
    const offset = stco
      ? readU32(view, offsetTable.payloadStart + 8 + (chunkNumber - 1) * 4)
      : readU32(view, offsetTable.payloadStart + 8 + (chunkNumber - 1) * 8) *
          4_294_967_296 +
        readU32(view, offsetTable.payloadStart + 12 + (chunkNumber - 1) * 8);
    chunks.push({ offset, size: chunkSize });
    totalAudioBytes += chunkSize;
  }
  if (sampleIndex !== sampleCount) {
    throw new Error(
      `Simplilearn MP4: audio sample table mismatch (${sampleIndex}/${sampleCount})`,
    );
  }

  return {
    ftyp,
    moovBuf,
    moovBox,
    moovChildren,
    audioTrak,
    offsetTable,
    offsetTableIs64: !stco,
    chunks,
    totalAudioBytes,
  };
}

function buildAudioOnlyMp4(
  parsed: ParsedAudioMp4,
  audioData: Uint8Array,
  chunkStarts: number[],
): Uint8Array {
  const { ftyp, moovBuf, moovBox, moovChildren, audioTrak, offsetTable } =
    parsed;
  const newMoovLength =
    moovBuf.byteLength -
    moovChildren
      .filter((child) => child.type === "trak" && child !== audioTrak)
      .reduce((sum, child) => sum + child.size, 0);
  const newMoov = new Uint8Array(newMoovLength);
  newMoov.set(moovBuf.subarray(0, moovBox.headerSize), 0);

  let writePos = moovBox.headerSize;
  for (const child of moovChildren) {
    if (child.type === "trak" && child !== audioTrak) {
      continue;
    }
    newMoov.set(moovBuf.subarray(child.start, child.end), writePos);
    if (child === audioTrak) {
      const entriesOffsetInMoov =
        writePos +
        (offsetTable.payloadStart - child.start) +
        8;
      const newView = new DataView(
        newMoov.buffer,
        newMoov.byteOffset,
        newMoov.byteLength,
      );
      const entrySize = parsed.offsetTableIs64 ? 8 : 4;
      const mdatDataStart =
        ftyp.byteLength + newMoovLength + 8;
      for (let index = 0; index < chunkStarts.length; index += 1) {
        const entryOffset = entriesOffsetInMoov + index * entrySize;
        const value = mdatDataStart + chunkStarts[index];
        if (parsed.offsetTableIs64) {
          newView.setUint32(entryOffset, Math.floor(value / 4_294_967_296), false);
          newView.setUint32(entryOffset + 4, value >>> 0, false);
        } else {
          newView.setUint32(entryOffset, value, false);
        }
      }
    }
    writePos += child.size;
  }

  const newMoovView = new DataView(
    newMoov.buffer,
    newMoov.byteOffset,
    newMoov.byteLength,
  );
  if (moovBox.headerSize === 16) {
    newMoovView.setUint32(0, 1, false);
    newMoovView.setUint32(8, 0, false);
    newMoovView.setUint32(12, newMoovLength, false);
  } else {
    newMoovView.setUint32(0, newMoovLength, false);
  }

  const totalLength =
    ftyp.byteLength + newMoovLength + 8 + audioData.byteLength;
  const output = new Uint8Array(totalLength);
  let position = 0;
  output.set(ftyp, position);
  position += ftyp.byteLength;
  output.set(newMoov, position);
  position += newMoovLength;
  const outputView = new DataView(
    output.buffer,
    output.byteOffset,
    output.byteLength,
  );
  outputView.setUint32(position, 8 + audioData.byteLength, false);
  output[position + 4] = 0x6d;
  output[position + 5] = 0x64;
  output[position + 6] = 0x61;
  output[position + 7] = 0x74;
  position += 8;
  output.set(audioData, position);
  return output;
}

/**
 * Ставит `<video>` на паузу на время скачивания/заливки аудио и возвращает
 * функцию снятия паузы. Без этого плеер тянет 100+ МБ видео и душит сотни
 * мелких Range-запросов аудио-дорожки (канал пользователя не бесконечный).
 * Возобновляет воспроизведение только если оно шло до паузы.
 */
export function holdSimplilearnVideoPlayback(): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  const pausedVideos: HTMLVideoElement[] = [];
  for (const video of document.querySelectorAll<HTMLVideoElement>("video")) {
    if (!video.paused && !video.ended) {
      try {
        video.pause();
        pausedVideos.push(video);
      } catch {
        // ignore
      }
    }
  }
  if (pausedVideos.length === 0) {
    return () => {};
  }
  debug.log("[simplilearn] видео на паузе, пока качаем аудио", {
    videos: pausedVideos.length,
  });
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    for (const video of pausedVideos) {
      if (video.paused) {
        try {
          const played = video.play() as Promise<void> | undefined;
          played?.catch((error: unknown) => {
            debug.log("[simplilearn] не удалось возобновить видео", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } catch {
          // ignore
        }
      }
    }
  };
}

const SIMPLILEARN_AUDIO_CONCURRENCY = 24;

/**
 * Скачивает с CloudFront только аудио-дорожку урока и собирает из неё
 * валидный audio-only MP4 (`ftyp` + урезанный `moov` + `mdat` из аудио-сэмплов
 * с переписанными `stco`).
 *
 * Зачем: ролик — 100+ МБ, а аудио в нём ~4 МБ. Заливать в Яндекс весь файл
 * чанками по 5 МБ слишком долго (минуты на каждый чанк), а для перевода нужен
 * только звук. Аудио-чанки в исходном MP4 мелкие (~16 КБ, вперемешку с видео),
 * поэтому качаем их пачкой параллельных Range-запросов.
 */
export async function fetchSimplilearnAudioMp4(
  url: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const fileSize = await fetchSimplilearnVideoSize(url, signal);

  let ftyp: Uint8Array | undefined;
  let moovBuf: Uint8Array | undefined;
  let offset = 0;
  for (let guard = 0; guard < 32 && offset < fileSize; guard += 1) {
    const header = await fetchSimplilearnChunkWithRetry(
      url,
      offset,
      Math.min(fileSize - 1, offset + 15),
      signal,
    );
    const headerView = new DataView(
      header.buffer,
      header.byteOffset,
      header.byteLength,
    );
    let size = readU32(headerView, 0);
    const type = readFourCC(headerView, 4);
    const headerSize = size === 1 ? 16 : 8;
    if (size === 1) {
      size =
        readU32(headerView, 8) * 4_294_967_296 +
        readU32(headerView, 12);
    } else if (size === 0) {
      size = fileSize - offset;
    }
    if (size < headerSize) {
      break;
    }
    if (type === "ftyp") {
      ftyp = await fetchSimplilearnChunkWithRetry(
        url,
        offset,
        offset + size - 1,
        signal,
      );
    } else if (type === "moov") {
      moovBuf = await fetchSimplilearnChunkWithRetry(
        url,
        offset,
        offset + size - 1,
        signal,
      );
      break;
    }
    offset += size;
  }
  if (!ftyp || !moovBuf) {
    throw new Error("Simplilearn MP4: ftyp/moov not found");
  }

  const parsed = parseAudioMp4(ftyp, moovBuf);
  const { chunks, totalAudioBytes } = parsed;

  debug.log("[simplilearn] аудио-дорожка", {
    chunks: chunks.length,
    totalAudioBytes,
  });

  const audioData = new Uint8Array(totalAudioBytes);
  const chunkStarts = new Array<number>(chunks.length);
  let cursor = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    chunkStarts[index] = cursor;
    cursor += chunks[index].size;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }

  let nextIndex = 0;
  let failure: unknown = null;
  const worker = async () => {
    for (;;) {
      if (failure || controller.signal.aborted) {
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= chunks.length) {
        return;
      }
      const chunk = chunks[index];
      if (chunk.size === 0) {
        continue;
      }
      try {
        const bytes = await fetchSimplilearnChunkWithRetry(
          url,
          chunk.offset,
          chunk.offset + chunk.size - 1,
          controller.signal,
        );
        if (bytes.byteLength !== chunk.size) {
          throw new Error(
            `Simplilearn audio chunk ${index}: got ${bytes.byteLength}, expected ${chunk.size}`,
          );
        }
        audioData.set(bytes, chunkStarts[index]);
      } catch (error) {
        if (!failure) {
          failure = error;
          controller.abort(error);
        }
        throw error;
      }
    }
  };

  try {
    const workerCount = Math.min(
      SIMPLILEARN_AUDIO_CONCURRENCY,
      chunks.length,
    );
    await Promise.all(
      Array.from({ length: workerCount }, () => worker()),
    );
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw makeAbortError();
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (failure) {
    throw failure;
  }

  const result = buildAudioOnlyMp4(parsed, audioData, chunkStarts);
  debug.log("[simplilearn] audio-only MP4 собран", {
    bytes: result.byteLength,
  });
  return result;
}
