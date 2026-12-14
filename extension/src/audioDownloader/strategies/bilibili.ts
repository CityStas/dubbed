import {
  BILIBILI_CHUNK_SIZE,
  fetchBilibiliAudioBuffer,
  resolveBilibiliAudioSource,
} from "../../core/bilibiliAudio";
import type { GetAudioFromAPIOptions } from "../../types/audioDownloader";
import { makeAbortError } from "../../utils/errors";
import debug from "../../utils/debug";

/**
 * Стратегия загрузки аудио для Bilibili.
 *
 * Формат отдачи совпадает с `localfile`/`webMseProxy`, поэтому чанкованная
 * загрузка в Яндекс, ожидание готовности и ретраи переиспользуются как есть.
 * Отличие только в источнике байтов: DASH-дорожка из `window.__playinfo__`
 * (или `durl`/Performance Resource Timing), скачанная из MAIN-мира страницы.
 */
export const BILIBILI_STRATEGY = "bilibili" as const;

function randomId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return uuid;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function getAudioFromBilibili({ signal }: GetAudioFromAPIOptions) {
  // Плеер может ещё не успеть запросить аудио (или ссылки в performance
  // протухли) — ждём/достаём через playurl API, а не падаем сразу.
  const source = await resolveBilibiliAudioSource({ waitMs: 8_000, signal });
  if (!source) {
    throw new Error("Bilibili audio source not found");
  }

  debug.log("[bilibili] качаю аудиодорожку", {
    url: source.urls[0]?.slice(0, 160),
    backups: source.urls.length - 1,
  });

  const buffer = await fetchBilibiliAudioBuffer(source.urls, signal);
  const total = buffer.byteLength;
  const parts = Math.max(1, Math.ceil(total / BILIBILI_CHUNK_SIZE));

  debug.log("[bilibili] аудио получено", { total, parts });

  return {
    fileId: `random-${BILIBILI_STRATEGY}-${randomId()}`,
    mediaPartsLength: parts,
    size: total,
    getMediaBuffers: async function* () {
      for (let index = 0; index < parts; index += 1) {
        if (signal?.aborted) {
          const reason = signal.reason;
          throw makeAbortError(
            reason instanceof Error ? reason.message : undefined,
          );
        }

        const start = index * BILIBILI_CHUNK_SIZE;
        const end = Math.min(total, start + BILIBILI_CHUNK_SIZE);
        yield {
          buffer: new Uint8Array(buffer.slice(start, end)),
          isLastChunk: index === parts - 1,
        };
      }
    },
  };
}
