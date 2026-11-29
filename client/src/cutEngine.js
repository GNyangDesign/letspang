/**
 * 울트라 러프 컷 - 가변 리듬 + 장면 움직임 가중치 + 대용량 MP4 부분 오디오 스냅 엔진
 */
import { createFile as createMP4File } from 'mp4box';

export const RHYTHM_PRESETS = {
  fast: { label: '빠른 호흡 (3~6초)', min: 3, max: 6, avg: 4.5 },
  natural: { label: '자연스러운 호흡 (4~9초)', min: 4, max: 9, avg: 6.2 },
  relaxed: { label: '여유로운 호흡 (6~12초)', min: 6, max: 12, avg: 8.5 },
  bourne: { label: '제이슨 본 스타일 (변칙 랜덤)', min: 1.8, max: 10.5, avg: 4.6, isBourne: true },
};

/**
 * 로컬 영상 파일의 메타데이터(길이, 해상도)만 가볍게 추출 (OOM 방지)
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

/* =========================================================
 * 1. 장면 움직임(Motion) 점수 분석 (64x36 초경량 프레임 비교)
 * ========================================================= */

function seekVideo(video, timeSec, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(video.duration || timeSec, timeSec));
    if (Math.abs(video.currentTime - clamped) < 0.03 && video.readyState >= 2) {
      resolve(true);
      return;
    }

    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onErr);
      resolve(ok);
    };

    const onSeeked = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onErr, { once: true });
    video.currentTime = clamped;
  });
}

async function waitForLoadedData(video, url) {
  return new Promise((resolve, reject) => {
    video.src = url;
    const onLoaded = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onErr);
      reject(new Error('비디오 로드 실패'));
    };
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onErr, { once: true });
    video.load();
  });
}

/**
 * 파일별 후보 지점들의 움직임 점수(0~1)를 측정
 * @param {Array<{fileIndex: number, url: string, localCenter: number, fileDuration: number}>} candidates
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<number[]>}
 */
async function measureMotionScores(candidates, onProgress) {
  const scores = new Array(candidates.length).fill(0.5);
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  // 파일별로 묶어서 시크 효율 극대화
  const byFile = new Map();
  candidates.forEach((c, idx) => {
    if (!byFile.has(c.fileIndex)) byFile.set(c.fileIndex, []);
    byFile.get(c.fileIndex).push({ idx, ...c });
  });

  let processed = 0;
  for (const [, list] of byFile.entries()) {
    try {
      await waitForLoadedData(video, list[0].url);
    } catch {
      continue;
    }

    for (const item of list) {
      processed++;
      onProgress?.(`장면 움직임 분석 중 (${processed}/${candidates.length})...`);

      const t1 = Math.max(0, item.localCenter - 0.5);
      const t2 = Math.min(Math.max(0, item.fileDuration - 0.1), t1 + 1.0);

      const ok1 = await seekVideo(video, t1);
      if (!ok1) continue;
      ctx.drawImage(video, 0, 0, 64, 36);
      const frame1 = ctx.getImageData(0, 0, 64, 36).data;

      const ok2 = await seekVideo(video, t2);
      if (!ok2) continue;
      ctx.drawImage(video, 0, 0, 64, 36);
      const frame2 = ctx.getImageData(0, 0, 64, 36).data;

      let diffSum = 0;
      const pixelCount = 64 * 36;
      for (let p = 0; p < frame1.length; p += 4) {
        diffSum +=
          Math.abs(frame1[p] - frame2[p]) +
          Math.abs(frame1[p + 1] - frame2[p + 1]) +
          Math.abs(frame1[p + 2] - frame2[p + 2]);
      }
      // 평균 채널 차이(0~255) -> 보통 주행 영상은 8~55 범위
      const mad = diffSum / (pixelCount * 3);
      scores[item.idx] = Math.max(0, Math.min(1, (mad - 4) / 38));
    }
  }

  video.removeAttribute('src');
  video.load();

  // 상대적 분포가 고르게 반영되도록 정규화 보정
  const minS = Math.min(...scores);
  const maxS = Math.max(...scores);
  if (maxS - minS > 0.08) {
    return scores.map((s) => (s - minS) / (maxS - minS));
  }
  return scores;
}

/* =========================================================
 * 2. 대용량 MP4 부분 오디오 RMS 스캔 (mp4box + WebCodecs)
 *    + 중소형 파일 Web Audio API 폴백
 * ========================================================= */

/**
 * MP4Box 오디오 트랙의 stsd 엔트리에서 WebCodecs AudioDecoder용 AudioSpecificConfig 추출
 */
function extractAudioDescription(trak) {
  try {
    const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
    const esds = entry?.esds;
    const dcd = esds?.esd?.descs?.[0];
    const dsi = dcd?.descs?.[0];
    if (dsi?.data && dsi.data.length > 0) {
      return new Uint8Array(dsi.data);
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * 대용량 MP4 파일에서 file.slice()로 moov 인덱스만 읽고,
 * 필요한 경계 구간의 오디오 샘플만 WebCodecs AudioDecoder로 디코딩해 무음 지점을 탐색
 */
class LargeMp4AudioScanner {
  constructor(file) {
    this.file = file;
    this.ready = false;
    this.decoderConfig = null;
    this.samples = [];
    this.timescale = 48000;
  }

  async init() {
    if (typeof window.AudioDecoder === 'undefined') return false;
    if (!this.file.name.toLowerCase().match(/\.(mp4|mov|m4v)$/)) return false;

    const mp4 = createMP4File();
    let readyInfo = null;

    mp4.onReady = (info) => {
      readyInfo = info;
    };
    mp4.onError = () => {};

    const appendSlice = async (start, end) => {
      const clampedStart = Math.max(0, start);
      const clampedEnd = Math.min(this.file.size, end);
      if (clampedEnd <= clampedStart) return;
      const buf = await this.file.slice(clampedStart, clampedEnd).arrayBuffer();
      buf.fileStart = clampedStart;
      mp4.appendBuffer(buf);
    };

    try {
      // 1) 파일 앞부분 2MB 스캔 (faststart MP4)
      await appendSlice(0, 2 * 1024 * 1024);

      // 2) 앞부분에 moov가 없으면 끝부분 점진 스캔 (오스모 액션 등 카메라 원본 MP4)
      if (!readyInfo && this.file.size > 2 * 1024 * 1024) {
        const tailSizes = [6 * 1024 * 1024, 20 * 1024 * 1024];
        for (const tailSize of tailSizes) {
          if (readyInfo) break;
          const tailStart = Math.max(2 * 1024 * 1024, this.file.size - tailSize);
          await appendSlice(tailStart, this.file.size);
        }
      }

      if (!readyInfo || !readyInfo.audioTracks || readyInfo.audioTracks.length === 0) {
        return false;
      }

      const audioTrackInfo = readyInfo.audioTracks[0];
      const trak = mp4.getTrackById(audioTrackInfo.id);
      if (!trak || !trak.samples || trak.samples.length === 0) {
        return false;
      }

      const config = {
        codec: audioTrackInfo.codec || 'mp4a.40.2',
        sampleRate: audioTrackInfo.audio?.sample_rate || 48000,
        numberOfChannels: audioTrackInfo.audio?.channel_count || 2,
      };
      const description = extractAudioDescription(trak);
      if (description) {
        config.description = description;
      }

      const support = await window.AudioDecoder.isConfigSupported(config);
      if (!support.supported) {
        return false;
      }

      this.decoderConfig = config;
      this.timescale = audioTrackInfo.timescale || config.sampleRate;
      this.samples = trak.samples;
      this.ready = true;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * centerSec 전후 searchRadiusSec 구간의 오디오만 부분 추출해 가장 조용한 지점(초) 반환
   */
  async findQuietestPoint(centerSec, searchRadiusSec = 1.6) {
    if (!this.ready || this.samples.length === 0) return null;

    const startTs = Math.max(0, (centerSec - searchRadiusSec) * this.timescale);
    const endTs = (centerSec + searchRadiusSec) * this.timescale;

    // 대상 시간 범위의 샘플 수집
    const targetSamples = [];
    for (let i = 0; i < this.samples.length; i++) {
      const s = this.samples[i];
      if (s.cts + s.duration < startTs) continue;
      if (s.cts > endTs) break;
      targetSamples.push(s);
    }

    if (targetSamples.length < 4) return null;

    // 바이트 범위 계산 (단 1회 slice로 읽기, 최대 4MB 안전 제한)
    let minOffset = Infinity;
    let maxOffset = 0;
    for (const s of targetSamples) {
      if (s.offset < minOffset) minOffset = s.offset;
      if (s.offset + s.size > maxOffset) maxOffset = s.offset + s.size;
    }
    if (maxOffset - minOffset > 4 * 1024 * 1024 || maxOffset <= minOffset) {
      return null;
    }

    const chunkBuf = new Uint8Array(await this.file.slice(minOffset, maxOffset).arrayBuffer());

    const decodedFrames = [];
    let decoderError = false;

    const decoder = new window.AudioDecoder({
      output: (audioData) => {
        try {
          const numFrames = audioData.numberOfFrames;
          const pcm = new Float32Array(numFrames);
          try {
            audioData.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
          } catch {
            // 인터리브 포맷 폴백
            const interleaved = new Float32Array(numFrames * audioData.numberOfChannels);
            audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
            const ch = audioData.numberOfChannels;
            for (let k = 0; k < numFrames; k++) pcm[k] = interleaved[k * ch];
          }
          decodedFrames.push({
            timestampSec: audioData.timestamp / 1_000_000,
            sampleRate: audioData.sampleRate,
            pcm,
          });
        } finally {
          audioData.close();
        }
      },
      error: () => {
        decoderError = true;
      },
    });

    try {
      decoder.configure(this.decoderConfig);
      for (const s of targetSamples) {
        const relStart = s.offset - minOffset;
        const data = chunkBuf.subarray(relStart, relStart + s.size);
        const tsUs = Math.round((s.cts / this.timescale) * 1_000_000);
        const durUs = Math.round((s.duration / this.timescale) * 1_000_000);
        decoder.decode(
          new window.EncodedAudioChunk({
            type: 'key',
            timestamp: tsUs,
            duration: durUs,
            data,
          })
        );
      }
      await decoder.flush();
      decoder.close();
    } catch {
      try {
        decoder.close();
      } catch {
        // ignore
      }
      return null;
    }

    if (decoderError || decodedFrames.length === 0) return null;

    // 120ms 단위 윈도우로 RMS 최솟값 지점 탐색
    let minRms = Infinity;
    let bestSec = centerSec;
    let accSq = 0;
    let accCount = 0;
    let winStartSec = decodedFrames[0].timestampSec;

    for (const frame of decodedFrames) {
      const pcm = frame.pcm;
      const winTarget = Math.max(256, Math.floor(frame.sampleRate * 0.12));
      for (let i = 0; i < pcm.length; i += 4) {
        const v = pcm[i];
        accSq += v * v;
        accCount++;
        if (accCount >= winTarget / 4) {
          const rms = Math.sqrt(accSq / accCount);
          const curSec = frame.timestampSec + i / frame.sampleRate;
          if (rms < minRms) {
            minRms = rms;
            bestSec = (winStartSec + curSec) / 2;
          }
          accSq = 0;
          accCount = 0;
          winStartSec = curSec;
        }
      }
    }

    return bestSec;
  }
}

/**
 * 중소형 파일(<= 150MB) Web Audio API 폴백
 */
async function tryDecodeAudioFallback(file) {
  const MAX_DIRECT_DECODE_BYTES = 150 * 1024 * 1024;
  if (file.size > MAX_DIRECT_DECODE_BYTES) return null;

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

function findQuietestPointFromBuffer(audioBuffer, centerSec, searchRadiusSec = 1.6) {
  const sampleRate = audioBuffer.sampleRate;
  const channelData = audioBuffer.getChannelData(0);
  const totalSamples = channelData.length;

  const windowSamples = Math.floor(sampleRate * 0.12);
  const stepSamples = Math.floor(sampleRate * 0.04);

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

/* =========================================================
 * 3. 통합 자동 컷 생성 (가변 리듬 + 움직임 가중치 + 무음 스냅)
 * ========================================================= */

// 인위적 균등함을 깨기 위한 유기적 편집 리듬 패턴 (짧-짧-길-중-짧-길...)
const RHYTHM_WAVE = [0.35, 0.25, 0.85, 0.5, 0.2, 0.9, 0.45, 0.7, 0.3, 0.8];

/**
 * 제이슨 본 스타일 변칙 랜덤 리듬 생성:
 * 단타 연타(2~4회) <-> 숨 고르기 롱 컷(1~2회) <-> 중타(1~2회) 상태를 확률적으로 전이
 */
function generateBourneWaves(numCuts) {
  const waves = [];
  let mode = Math.random() < 0.65 ? 'burst' : 'mid';
  let remaining = mode === 'burst' ? 2 + Math.floor(Math.random() * 3) : 1;

  for (let i = 0; i < numCuts; i++) {
    if (remaining <= 0) {
      const r = Math.random();
      if (mode === 'burst') {
        mode = r < 0.6 ? 'long' : 'mid';
        remaining = mode === 'long' ? (Math.random() < 0.75 ? 1 : 2) : 1 + Math.floor(Math.random() * 2);
      } else if (mode === 'long') {
        mode = r < 0.75 ? 'burst' : 'mid';
        remaining = mode === 'burst' ? 2 + Math.floor(Math.random() * 3) : 1;
      } else {
        mode = r < 0.65 ? 'burst' : 'long';
        remaining = mode === 'burst' ? 2 + Math.floor(Math.random() * 3) : 1;
      }
    }

    let val;
    if (mode === 'burst') {
      val = Math.random() * 0.18; // 단타 (1.8~3.3초대)
    } else if (mode === 'long') {
      val = 0.68 + Math.random() * 0.32; // 롱 컷 (7.7~10.5초대)
    } else {
      val = 0.3 + Math.random() * 0.25; // 중타 (4.4~6.6초대)
    }
    waves.push(val);
    remaining--;
  }

  return waves;
}

function getMotionLevel(score) {
  if (score >= 0.65) return { code: 'dynamic', label: '역동' };
  if (score <= 0.32) return { code: 'static', label: '정적' };
  return { code: 'normal', label: '보통' };
}

/**
 * 다중 영상 타임라인을 목표 길이(3/5/7/9분)에 맞춰
 * 가변 리듬 + 장면 움직임 가중치 + 말 끊김 회피로 자동 컷 생성
 */
export async function generateAutoCuts(videoItems, options) {
  const {
    targetMinutes,
    rhythmPreset = 'natural',
    enableMotionWeight = true,
    enableSilenceSnap = true,
    onProgress,
  } = options;

  const preset = RHYTHM_PRESETS[rhythmPreset] || RHYTHM_PRESETS.natural;
  const totalSourceDuration = videoItems.reduce((acc, v) => acc + v.duration, 0);
  if (totalSourceDuration <= 0) return [];

  const targetTotalSec = Math.min(targetMinutes * 60, totalSourceDuration);
  const numCuts = Math.max(1, Math.round(targetTotalSec / preset.avg));

  // 파일별 글로벌 타임라인 구간 계산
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

  // 1) 후보 중심 지점 생성 (균등 분포 + 미세 지터로 기계적 간격 완화)
  const stride = totalSourceDuration / numCuts;
  const candidates = [];
  for (let i = 0; i < numCuts; i++) {
    const jitter = ((i % 3) - 1) * Math.min(stride * 0.08, 3);
    const centerGlobal = Math.max(
      preset.min / 2,
      Math.min(totalSourceDuration - preset.min / 2, stride * (i + 0.5) + jitter)
    );
    const span =
      fileSpans.find((s) => centerGlobal >= s.globalStart && centerGlobal < s.globalEnd) ||
      fileSpans[fileSpans.length - 1];

    candidates.push({
      fileIndex: span.fileIndex,
      fileName: span.item.file.name,
      url: span.item.url,
      fileDuration: span.item.duration,
      localCenter: Math.max(0, centerGlobal - span.globalStart),
    });
  }

  // 2) 장면 움직임(Motion) 점수 측정
  let motionScores = new Array(numCuts).fill(0.5);
  if (enableMotionWeight) {
    motionScores = await measureMotionScores(candidates, onProgress);
  }

  // 3) 가변 길이 계산 후 목표 총 길이로 정규화
  const bourneWaves = preset.isBourne ? generateBourneWaves(numCuts) : null;
  const rawLengths = candidates.map((_, i) => {
    const wave = bourneWaves ? bourneWaves[i] : RHYTHM_WAVE[i % RHYTHM_WAVE.length];
    // 제이슨 본 스타일은 변칙 리듬 비중(65%)을 높이고, 일반 프리셋은 움직임 비중(65%)을 높임
    const weight = enableMotionWeight
      ? preset.isBourne
        ? wave * 0.65 + motionScores[i] * 0.35
        : motionScores[i] * 0.65 + wave * 0.35
      : wave;
    return preset.min + weight * (preset.max - preset.min);
  });

  const rawSum = rawLengths.reduce((a, b) => a + b, 0);
  const scale = targetTotalSec / rawSum;
  const minFloor = Math.max(1.8, preset.min * 0.8);
  const targetLengths = rawLengths.map((len) =>
    Math.max(minFloor, Math.min(preset.max * 1.15, len * scale))
  );

  // 4) 대용량 MP4 부분 오디오 스캐너 (또는 중소형 폴백 버퍼) 준비
  const mp4Scanners = new Map();
  const fallbackBuffers = new Map();

  if (enableSilenceSnap) {
    for (let i = 0; i < videoItems.length; i++) {
      onProgress?.(`오디오 인덱스 준비 중 (${i + 1}/${videoItems.length}): ${videoItems[i].file.name}`);
      const scanner = new LargeMp4AudioScanner(videoItems[i].file);
      const ok = await scanner.init();
      if (ok) {
        mp4Scanners.set(i, scanner);
      } else {
        const buf = await tryDecodeAudioFallback(videoItems[i].file);
        if (buf) fallbackBuffers.set(i, buf);
      }
    }
  }

  // 5) 최종 컷 구간 산출 + 경계 말 끊김 회피(무음 스냅)
  const cuts = [];
  for (let i = 0; i < numCuts; i++) {
    const c = candidates[i];
    const desiredLen = targetLengths[i];

    let localStart = Math.max(0, c.localCenter - desiredLen / 2);
    let localEnd = Math.min(c.fileDuration, localStart + desiredLen);

    if (localEnd - localStart < desiredLen * 0.6 && c.fileDuration >= desiredLen) {
      localStart = Math.max(0, c.fileDuration - desiredLen);
      localEnd = c.fileDuration;
    }

    let snapped = false;
    if (enableSilenceSnap) {
      onProgress?.(`말 끊김 회피 스냅 중 (${i + 1}/${numCuts})...`);
      let snappedStart = null;
      let snappedEnd = null;

      const scanner = mp4Scanners.get(c.fileIndex);
      if (scanner) {
        snappedStart = await scanner.findQuietestPoint(localStart, 1.5);
        snappedEnd = await scanner.findQuietestPoint(localEnd, 1.5);
      } else {
        const audioBuf = fallbackBuffers.get(c.fileIndex);
        if (audioBuf) {
          snappedStart = findQuietestPointFromBuffer(audioBuf, localStart, 1.5);
          snappedEnd = findQuietestPointFromBuffer(audioBuf, localEnd, 1.5);
        }
      }

      if (
        snappedStart !== null &&
        snappedEnd !== null &&
        snappedEnd - snappedStart >= Math.max(2.0, preset.min * 0.65)
      ) {
        localStart = Math.max(0, snappedStart);
        localEnd = Math.min(c.fileDuration, snappedEnd);
        snapped = true;
      }
    }

    const motion = getMotionLevel(motionScores[i]);
    cuts.push({
      id: i + 1,
      fileIndex: c.fileIndex,
      fileName: c.fileName,
      url: c.url,
      start: Number(localStart.toFixed(2)),
      end: Number(localEnd.toFixed(2)),
      duration: Number((localEnd - localStart).toFixed(2)),
      snapped,
      motionScore: Number(motionScores[i].toFixed(2)),
      motionCode: motion.code,
      motionLabel: motion.label,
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
