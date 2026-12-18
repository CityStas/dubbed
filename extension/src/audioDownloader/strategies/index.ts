import { AudioDownloadType } from "@vot.js/core/types/yandex";

import { BILIBILI_STRATEGY, getAudioFromBilibili } from "./bilibili";
import { getAudioFromLocalFile, LOCAL_FILE_STRATEGY } from "./localFile";
import {
  getAudioFromSimplilearn,
  SIMPLILEARN_STRATEGY,
} from "./simplilearn";
import { getAudioFromWebMseProxy } from "./webMseProxy";

export const WEB_MSE_PROXY_STRATEGY = AudioDownloadType.WEB_MSE_PROXY;

export { BILIBILI_STRATEGY, LOCAL_FILE_STRATEGY, SIMPLILEARN_STRATEGY };

export const strategies = {
  [WEB_MSE_PROXY_STRATEGY]: getAudioFromWebMseProxy,
  // [localfile] file:///…/video.mp4 — байты отдаёт ридер расширения.
  [LOCAL_FILE_STRATEGY]: getAudioFromLocalFile,
  // [bilibili] DASH-дорожка со страницы Bilibili (Яндекс сам её не достаёт).
  [BILIBILI_STRATEGY]: getAudioFromBilibili,
  // [simplilearn] MP4 с CloudFront по cookie (Яндекс получает 403).
  [SIMPLILEARN_STRATEGY]: getAudioFromSimplilearn,
} as const;

export type AvailableAudioDownloadType = keyof typeof strategies;
