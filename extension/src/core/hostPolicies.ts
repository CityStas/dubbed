import { LOCAL_FILE_HOST } from "./localFile";

export const EXTERNAL_VOLUME_HOSTS = new Set(["youtube", "googledrive"]);

export const YOUTUBE_LIKE_HOSTS = EXTERNAL_VOLUME_HOSTS;

export const MUTE_SYNC_DISABLED_HOSTS = new Set(["rutube", "ok"]);
/**
 * Хосты, для которых Яндекс не может скачать видео сам и ждёт от нас загрузку
 * аудио (`AUDIO_REQUESTED` → `requestVtransAudio`).
 *
 * `LOCAL_FILE_HOST` (`custom`) добавлен ради `file:///…/video.mp4`: сервер
 * физически не достанет файл с диска зрителя. Для обычных прямых http-ссылок
 * на mp4 (тот же `custom`) ничего не меняется — Яндекс их скачивает сам, до
 * ветки `AUDIO_REQUESTED` дело не доходит.
 *
 * `bilibili` — Яндекс не может достать видео со страницы Bilibili (отвечает
 * `FAILED` на любой URL), поэтому идём путём загрузки аудио, как для `file://`
 * (см. `src/core/bilibiliAudio.ts`).
 *
 * `simplilearn` — MP4 на cfsigned.simplilearn.com закрыт CloudFront-авторизацией
 * по cookie: без сессии браузера отдаёт 403, поэтому файл заливаем сами
 * (см. `src/core/simplilearnAudio.ts`).
 */
export const TRANSLATION_DOWNLOAD_HOSTS = new Set([
  "youtube",
  "invidious",
  "piped",
  LOCAL_FILE_HOST,
  "bilibili",
  "simplilearn",
]);

export function isExternalVolumeHost(host: string): boolean {
  return EXTERNAL_VOLUME_HOSTS.has(host);
}

export function isYouTubeLikeHost(host: string): boolean {
  return YOUTUBE_LIKE_HOSTS.has(host);
}

export function isMuteSyncDisabledHost(host: string): boolean {
  return MUTE_SYNC_DISABLED_HOSTS.has(host);
}

export function isDesktopYouTubeLikeSite(site: {
  host: string;
  additionalData?: string | null;
}): boolean {
  return isYouTubeLikeHost(site.host) && site.additionalData !== "mobile";
}

export function isTranslationDownloadHost(host: string): boolean {
  return TRANSLATION_DOWNLOAD_HOSTS.has(host);
}
