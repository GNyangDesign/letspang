/**
 * 울트라 러프 컷 - 자동 컷 계산 및 말 끊김 회피(오디오 RMS 스냅) 엔진
 */

/**
 * 로컬 영상 파일의 메타데이터(길이, 해상도)만 가볍게 추출 (OOM 방지)
 * @param {File} file
 * @returns {Promise<{file: File, url: string, duration: number, width: number, height: number}>}
 */
export function loadVideoMetadata(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.src = url;

    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 1920;
      const height = video.videoHeight || 1080;
      video.removeAttribute('src');
      video.load();
      resolve({ file, url, duration, width, height });
    };

    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`영상 메타데이터를 읽을 수 없습니다: ${file.name}`));
    };
  });
}

/**
 * 중소형 파일(<= 150MB)에 대해 Web Audio API로 오디오 버퍼 디코딩
 * 대용량 파일은 브라우저 OOM 방지를 위해 전체 디코딩을 건너뜀
 * @param {File} file
 * @returns {Promise<AudioBuffer | null>}
 */
async function tryDecodeAudioForSnap(file) {
  const MAX_DIRECT_DECODE_BYTES = 150 * 1024 * 1024; // 150MB
  if (file.size > MAX_DIRECT_DECODE_BYTES) {
    return null;
  }

  try {
    const arrayBuffer = await file.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    await ctx.close();
    return audioBuffer;
  } catch {
    return null;
  }
}

/**
 * 지정된 시간(centerSec) 전후 searchRadiusSec 범위에서
 * RMS 볼륨이 가장 낮은 지점(말 끊김 회피 포인트)을 탐색
 * @param {AudioBuffer} audioBuffer
 * @param {number} centerSec
 * @param {number} searchRadiusSec
 * @returns {number}
 */
function findQuietestPoint(audioBuffer, centerSec, searchRadiusSec = 1.8) {
  const sampleRate = audioBuffer.sampleRate;
  const channelData = audioBuffer.getChannelData(0);
  const totalSamples = channelData.length;

  const windowSamples = Math.floor(sampleRate * 0.12); // 120ms 분석 창
  const stepSamples = Math.floor(sampleRate * 0.04);   // 40ms 간격 이동

  const startSec = Math.max(0, centerSec - searchRadiusSec);
  const endSec = Math.min(audioBuffer.duration, centerSec + searchRadiusSec);

  const startIdx = Math.floor(startSec * sampleRate);
  const endIdx = Math.min(totalSamples - windowSamples, Math.floor(endSec * sampleRate));

  if (endIdx <= startIdx) return centerSec;

  let minRms = Infinity;
  let bestSampleIdx = Math.floor(centerSec * sampleRate);

  for (let i = startIdx; i <= endIdx; i += stepSamples) {
    let sumSq = 0;
    for (let j = 0; j < windowSamples; j += 4) {
      const v = channelData[i + j];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / (windowSamples / 4));
    if (rms < minRms) {
      minRms = rms;
      bestSampleIdx = i + Math.floor(windowSamples / 2);
    }
  }

  return bestSampleIdx / sampleRate;
}

/**
 * 다중 영상 타임라인을 목표 길이(3/5/7/9분)에 맞춰 균등 분할 + 말 끊김 회피 스냅
 * @param {Array<{file: File, url: string, duration: number}>} videoItems
 * @param {object} options
 * @param {number} options.targetMinutes - 목표 길이 (분)
 * @param {number} options.clipLengthSec - 클립당 기본 길이 (초)
 * @param {boolean} options.enableSilenceSnap - 말 끊김 회피 스냅 여부
 * @param {(msg: string) => void} [options.onProgress]
 */
export async function generateAutoCuts(videoItems, options) {
  const { targetMinutes, clipLengthSec, enableSilenceSnap, onProgress } = options;
  const totalSourceDuration = videoItems.reduce((acc, v) => acc + v.duration, 0);
  if (totalSourceDuration <= 0) return [];

  const targetTotalSec = Math.min(targetMinutes * 60, totalSourceDuration);
  const numCuts = Math.max(1, Math.round(targetTotalSec / clipLengthSec));
  const actualClipLen = Math.min(clipLengthSec, targetTotalSec / numCuts);

  // 각 파일의 글로벌 타임라인 오프셋 계산
  const fileSpans = [];
  let cursor = 0;
  for (let i = 0; i < videoItems.length; i++) {
    fileSpans.push({
      fileIndex: i,
      item: videoItems[i],
      globalStart: cursor,
      globalEnd: cursor + videoItems[i].duration,
    });
    cursor += videoItems[i].duration;
  }

  // 오디오 스냅이 켜져 있으면 분석 가능한 파일들의 오디오 버퍼 준비
  const audioBuffers = new Map();
  if (enableSilenceSnap) {
    for (let i = 0; i < videoItems.length; i++) {
      onProgress?.(`오디오 파형 스캔 중 (${i + 1}/${videoItems.length}): ${videoItems[i].file.name}`);
      const buf = await tryDecodeAudioForSnap(videoItems[i].file);
      if (buf) audioBuffers.set(i, buf);
    }
  }

  onProgress?.('균등 컷 구간 및 말 끊김 회피 포인트 계산 중...');

  const cuts = [];
  const stride = totalSourceDuration / numCuts;

  for (let i = 0; i < numCuts; i++) {
    const centerGlobal = stride * (i + 0.5);
    const rawGlobalStart = Math.max(0, centerGlobal - actualClipLen / 2);

    // 어느 파일에 속하는지 찾기
    const span =
      fileSpans.find((s) => rawGlobalStart >= s.globalStart && rawGlobalStart < s.globalEnd) ||
      fileSpans[fileSpans.length - 1];

    let localStart = Math.max(0, rawGlobalStart - span.globalStart);
    let localEnd = Math.min(span.item.duration, localStart + actualClipLen);

    // 파일 끝에 걸려 너무 짧아지면 앞으로 당김
    if (localEnd - localStart < actualClipLen * 0.5 && span.item.duration >= actualClipLen) {
      localStart = Math.max(0, span.item.duration - actualClipLen);
      localEnd = span.item.duration;
    }

    let snapped = false;
    const audioBuf = audioBuffers.get(span.fileIndex);
    if (enableSilenceSnap && audioBuf) {
      const snappedStart = findQuietestPoint(audioBuf, localStart, 1.5);
      const snappedEnd = findQuietestPoint(audioBuf, localEnd, 1.5);
      if (snappedEnd - snappedStart >= Math.max(1.5, actualClipLen * 0.45)) {
        localStart = snappedStart;
        localEnd = snappedEnd;
        snapped = true;
      }
    }

    cuts.push({
      id: i + 1,
      fileIndex: span.fileIndex,
      fileName: span.item.file.name,
      url: span.item.url,
      start: Number(localStart.toFixed(2)),
      end: Number(localEnd.toFixed(2)),
      duration: Number((localEnd - localStart).toFixed(2)),
      snapped,
    });
  }

  return cuts;
}

export function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
