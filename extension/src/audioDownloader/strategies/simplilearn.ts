import {
  SIMPLILEARN_CHUNK_SIZE,
  fetchSimplilearnAudioMp4,
  fetchSimplilearnChunk,
  fetchSimplilearnVideoSize,
  holdSimplilearnVideoPlayback,
  resolveSimplilearnMediaUrl,
} from "../../core/simplilearnAudio";
import type { GetAudioFromAPIOptions } from "../../types/audioDownloader";
import debug from "../../utils/debug";
import { isAbortError, makeAbortError } from "../../utils/errors";

/**
 * Стратегия загрузки аудио для `lms.simplilearn.com`.
 *
 * MP4 на `cfsigned.simplilearn.com` закрыт CloudFront-авторизацией по cookie,
 * поэтому Яндекс не может скачать его сам. Забираем файл со страницы (cookie
 * уходят, CORS открывает DNR-правило расширения):
 *
 *  1. Основной путь — вытащить из MP4 только аудио-дорожку (`moov` → `stbl`
 *     аудио-трека → Range-запросы на каждый аудио-чанк) и собрать audio-only
 *     MP4. Ролик весит 100+ МБ, а звук в нём ~4 МБ: заливать в Яндекс весь
 *     файл чанками по 5 МБ слишком долго.
 *  2. Фолбэк — если разобрать `moov` не вышло, качаем файл целиком чанками
 *     (как раньше), чтобы не остаться совсем без перевода.
 */
export const SIMPLILEARN_STRATEGY = "simplilearn" as const;

function randomId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return uuid;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function abortReason(signal?: AbortSignal): Error | undefined {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : undefined;
}

function createChunkedResult(
  buffer: Uint8Array,
  fileId: string,
  onDone?: () => void,
) {
  const total = buffer.byteLength;
  const parts = Math.max(1, Math.ceil(total / SIMPLILEARN_CHUNK_SIZE));
  return {
    fileId,
    mediaPartsLength: parts,
    size: total,
    getMediaBuffers: async function* () {
      try {
        for (let index = 0; index < parts; index += 1) {
          const start = index * SIMPLILEARN_CHUNK_SIZE;
          const end = Math.min(total, start + SIMPLILEARN_CHUNK_SIZE);
          yield {
            buffer: new Uint8Array(buffer.slice(start, end)),
            isLastChunk: index === parts - 1,
          };
        }
      } finally {
        onDone?.();
      }
    },
  };
}

export async function getAudioFromSimplilearn({
  signal,
}: GetAudioFromAPIOptions) {
  const url = await resolveSimplilearnMediaUrl({ waitMs: 8_000, signal });
  if (!url) {
    throw new Error("Simplilearn video url not found");
  }

  const fileId = `random-${SIMPLILEARN_STRATEGY}-${randomId()}`;
  const releaseVideo = holdSimplilearnVideoPlayback();

  try {
    debug.log("[simplilearn] качаю аудио-дорожку", {
      url: url.slice(0, 160),
    });
    const audioBuffer = await fetchSimplilearnAudioMp4(url, signal);
    const parts = Math.max(
      1,
      Math.ceil(audioBuffer.byteLength / SIMPLILEARN_CHUNK_SIZE),
    );
    debug.log("[simplilearn] audio-only MP4 готов", {
      bytes: audioBuffer.byteLength,
      parts,
    });
    // Пауза видео держится до конца заливки последнего чанка в Яндекс:
    // генератор завершается уже после того, как чанк отправлен.
    return createChunkedResult(audioBuffer, fileId, releaseVideo);
  } catch (error) {
    releaseVideo();
    if (signal?.aborted || isAbortError(error)) {
      throw makeAbortError(abortReason(signal)?.message);
    }
    debug.warn("[simplilearn] не удалось вытащить аудио, фолбэк на полный файл", {
      error: error instanceof Error ? error.message : String(error),
    });
    console.warn(
      "[Dubbed][simplilearn] не удалось вытащить аудио-дорожку, качаю файл целиком:",
      error instanceof Error ? error.message : String(error),
    );
  }

  debug.log("[simplilearn] качаю видео целиком для заливки аудио", {
    url: url.slice(0, 160),
  });
  const size = await fetchSimplilearnVideoSize(url, signal);
  const parts = Math.max(1, Math.ceil(size / SIMPLILEARN_CHUNK_SIZE));

  debug.log("[simplilearn] размер получен", { size, parts });

  return {
    fileId,
    mediaPartsLength: parts,
    size,
    getMediaBuffers: async function* () {
      for (let index = 0; index < parts; index += 1) {
        if (signal?.aborted) {
          throw makeAbortError(abortReason(signal)?.message);
        }

        const start = index * SIMPLILEARN_CHUNK_SIZE;
        const end = Math.min(size, start + SIMPLILEARN_CHUNK_SIZE) - 1;
        const buffer = await fetchSimplilearnChunk(url, start, end, signal);

        yield {
          buffer,
          isLastChunk: index === parts - 1,
        };
      }
    },
  };
}
