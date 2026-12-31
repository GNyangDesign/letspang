/**
 * 울트라 러프 컷 - 다중 지점 탐색 + 5지표 종합 채점(적정 움직임·선명도·색감·오디오 활력·중복 방지)
 * + 대용량 MP4 분할 오디오 스냅 엔진
 */
import { createFile as createMP4File } from 'mp4box';
import { feedMp4MoovToBox } from './mp4MoovLoader.js';

export const RHYTHM_PRESETS = {
  fast: { label: '빠른 호흡 (3~6초)', min: 3, max: 6, avg: 4.5 },
  natural: { label: '자연스러운 호흡 (4~9초)', min: 4, max: 9, avg: 6.2 },
  relaxed: { label: '여유로운 호흡 (6~12초)', min: 6, max: 12, avg: 8.5 },
  bourne: { label: '제이슨 본 스타일 (1.2~6초 변칙)', min: 1.2, max: 6.0, avg: 2.9, isBourne: true },
};

/**
 * 파일명 내 촬영/생성 시각 파싱 (예: DJI_20261228165051_0004_D.MP4, 2026-12-28_16-50-51.mp4)
 */
function parseFilenameTimestampMs(fileName) {
  if (!fileName) return null;

  let y, mo, d, h, mi, s;
  const compact = fileName.match(
    /(?:^|[^\d])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])[_-]?([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?:[^\d]|$)/
  );
  if (compact) {
    [, y, mo, d, h, mi, s] = compact.map(Number);
  } else {
    const separated = fileName.match(
      /(?:^|[^\d])(20\d{2})[-_./](0[1-9]|1[0-2])[-_./](0[1-9]|[12]\d|3[01])[\sT_-]+([01]\d|2[0-3])[-_.:]([0-5]\d)(?:[-_.:]([0-5]\d))?(?:[^\d]|$)/
    );
    if (!separated) return null;
    y = Number(separated[1]);
    mo = Number(separated[2]);
    d = Number(separated[3]);
    h = Number(separated[4]);
    mi = Number(separated[5]);
    s = separated[6] ? Number(separated[6]) : 0;
  }

  const dt = new Date(y, mo - 1, d, h, mi, s);
  if (
    dt.getFullYear() !== y ||
    dt.getMonth() !== mo - 1 ||
    dt.getDate() !== d ||
    dt.getHours() !== h ||
    dt.getMinutes() !== mi ||
    dt.getSeconds() !== s
  ) {
    return null;
  }
  return dt.getTime();
}

/**
 * MP4/MOV 헤더(mvhd.creation_time)에서 실제 생성 시각 추출 (mdat 본문 스킵)
 */
async function extractMp4CreationTimeMs(file) {
  if (!file?.name?.toLowerCase().match(/\.(mp4|mov|m4v)$/)) return null;

  const mp4 = createMP4File();
  mp4.allowInvalidBoxTypes = true;
  let readyInfo = null;
  mp4.onReady = (info) => {
    readyInfo = info;
  };
  mp4.onError = () => {};

  try {
    await feedMp4MoovToBox(file, mp4);
    const created = readyInfo?.created;
    if (!(created instanceof Date)) return null;
    const ms = created.getTime();
    if (!Number.isFinite(ms)) return null;
    const yr = created.getUTCFullYear();
    if (yr < 2000 || yr > 2100) return null;
    return ms;
  } catch {
    return null;
  }
}

async function detectVideoCreatedAtMs(file) {
  const fromName = parseFilenameTimestampMs(file.name);
  if (fromName !== null) return { createdAtMs: fromName, createdSource: 'filename' };

  const fromMp4 = await extractMp4CreationTimeMs(file);
  if (fromMp4 !== null) return { createdAtMs: fromMp4, createdSource: 'mp4' };

  return {
    createdAtMs: Number.isFinite(file.lastModified) ? file.lastModified : 0,
    createdSource: 'file',
  };
}

export function sortVideoItemsByCreated(videos) {
  return [...videos].sort((a, b) => {
    const diff = (a.createdAtMs || 0) - (b.createdAtMs || 0);
    if (diff !== 0) return diff;
    return (a.file?.name || '').localeCompare(b.file?.name || '', undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  });
}

export function formatShortDateTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const dt = new Date(ms);
  const yr = dt.getFullYear();
  if (yr < 2000 || yr > 2100) return '';
  const mo = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  const h = String(dt.getHours()).padStart(2, '0');
  const mi = String(dt.getMinutes()).padStart(2, '0');
  return `${mo}/${d} ${h}:${mi}`;
}

/**
 * 로컬 영상 파일의 메타데이터(길이, 해상도, 생성 시각)만 가볍게 추출 (OOM 방지)
 */
export function loadVideoMetadata(file) {
  const createdPromise = detectVideoCreatedAtMs(file);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.src = url;

    video.onloadedmetadata = async () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 1920;
      const height = video.videoHeight || 1080;
      video.removeAttribute('src');
      video.load();
      const { createdAtMs, createdSource } = await createdPromise;
      resolve({ file, url, duration, width, height, createdAtMs, createdSource });
    };

    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`영상 메타데이터를 읽을 수 없습니다: ${file.name}`));
    };
  });
}

/* =========================================================
 * 1. 영상 품질 4지표 분석 (적정 움직임 · 선명도 · 색감/노출 · 구도 시그니처)
 * ========================================================= */

const PROBE_W = 96;
const PROBE_H = 54;

function createAbortError() {
  const err = new Error('자동 컷 계산이 중단되었습니다.');
  err.name = 'AbortError';
  return err;
}

function checkAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function seekVideo(video, timeSec, timeoutMs = 1500, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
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
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };

    const onSeeked = () => finish(true);
    const onErr = () => finish(false);
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.currentTime = clamped;
  });
}

async function waitForLoadedData(video, url, signal = null) {
  if (signal?.aborted) throw createAbortError();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('비디오 로드 실패'));
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    video.src = url;
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    video.load();
  });
}

/**
 * 96x54 프레임 2장을 분석해
 * - rawMotion (0~1): 원본 움직임 크기
 * - optimalMotion (0~1): 정지·과도한 흔들림 감점, 적정 액션/주행 최고점
 * - sharpness (0~1): 인접 픽셀 경계선 기반 선명도
 * - visualRichness (0~1): 적정 노출 + 명암 대비 + 색감 풍부도
 * - signature (Float32Array[12]): 직전 컷 중복 판별용 4x3 컬러 시그니처
 */
function evaluateFramePair(frame1, frame2) {
  const pixelCount = PROBE_W * PROBE_H;
  const lum = new Float32Array(pixelCount);

  let diffSum = 0;
  let lumSum = 0;
  let satSum = 0;

  // 4x3 구역별 밝기/색감 시그니처 (중복 장면 방지용)
  const sig = new Float32Array(12);
  const sigCount = new Uint16Array(12);

  for (let y = 0; y < PROBE_H; y++) {
    const gy = Math.min(2, Math.floor((y * 3) / PROBE_H));
    for (let x = 0; x < PROBE_W; x++) {
      const idx = y * PROBE_W + x;
      const p = idx * 4;
      const r1 = frame1[p];
      const g1 = frame1[p + 1];
      const b1 = frame1[p + 2];

      diffSum +=
        Math.abs(r1 - frame2[p]) +
        Math.abs(g1 - frame2[p + 1]) +
        Math.abs(b1 - frame2[p + 2]);

      const l = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
      lum[idx] = l;
      lumSum += l;

      const maxC = Math.max(r1, g1, b1);
      const minC = Math.min(r1, g1, b1);
      satSum += maxC - minC;

      const gx = Math.min(3, Math.floor((x * 4) / PROBE_W));
      const cell = gy * 4 + gx;
      sig[cell] += l / 255;
      sigCount[cell]++;
    }
  }

  for (let c = 0; c < 12; c++) {
    if (sigCount[c] > 0) sig[c] /= sigCount[c];
  }

  // 1) 적정 움직임 점수 (정지 < 5 감점, 적정 주행/행동 12~40 최고점, 극심한 흔들림 > 62 감점)
  const mad = diffSum / (pixelCount * 3);
  const rawMotion = Math.max(0, Math.min(1, (mad - 3) / 42));
  let optimalMotion;
  if (mad < 4) {
    optimalMotion = 0.12 + (mad / 4) * 0.2;
  } else if (mad <= 36) {
    optimalMotion = 0.35 + ((mad - 4) / 32) * 0.65;
  } else if (mad <= 65) {
    optimalMotion = 1.0 - ((mad - 36) / 29) * 0.35;
  } else {
    optimalMotion = Math.max(0.25, 0.65 - ((mad - 65) / 50) * 0.4);
  }

  // 2) 선명도 (수평·수직 휘도 기울기 평균)
  let edgeSum = 0;
  let edgeCount = 0;
  for (let y = 1; y < PROBE_H - 1; y++) {
    for (let x = 1; x < PROBE_W - 1; x++) {
      const idx = y * PROBE_W + x;
      const gx = Math.abs(lum[idx + 1] - lum[idx - 1]);
      const gy = Math.abs(lum[idx + PROBE_W] - lum[idx - PROBE_W]);
      edgeSum += gx + gy;
      edgeCount++;
    }
  }
  const avgEdge = edgeSum / Math.max(1, edgeCount);
  const sharpness = Math.max(0, Math.min(1, (avgEdge - 6) / 34));

  // 3) 노출·명암 대비·색감 풍부도
  const meanLum = lumSum / pixelCount;
  let varSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const d = lum[i] - meanLum;
    varSum += d * d;
  }
  const stdLum = Math.sqrt(varSum / pixelCount);
  const contrastScore = Math.max(0, Math.min(1, (stdLum - 12) / 48));
  const colorScore = Math.max(0, Math.min(1, (satSum / pixelCount - 8) / 45));

  // 암전(주머니/터널)이나 완전 과노출 감점
  let exposureFactor = 1.0;
  if (meanLum < 24) exposureFactor = Math.max(0.15, meanLum / 24);
  else if (meanLum > 235) exposureFactor = Math.max(0.2, (255 - meanLum) / 20);

  const visualRichness = exposureFactor * (contrastScore * 0.6 + colorScore * 0.4);

  return {
    rawMotion,
    optimalMotion,
    sharpness,
    visualRichness,
    signature: sig,
  };
}

function compareSignatures(sigA, sigB) {
  if (!sigA || !sigB) return 0;
  let diff = 0;
  for (let i = 0; i < sigA.length; i++) {
    diff += Math.abs(sigA[i] - sigB[i]);
  }
  // 0 = 완전 다름, 1 = 완전 동일
  return Math.max(0, 1 - diff / (sigA.length * 0.35));
}

/**
 * 모든 후보 지점(파일별 묶음 시크)의 시각 품질 지표를 일괄 측정
 */
async function analyzeAllProbesVisually(allProbes, onProgress, signal = null) {
  const canvas = document.createElement('canvas');
  canvas.width = PROBE_W;
  canvas.height = PROBE_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const byFile = new Map();
  allProbes.forEach((p) => {
    if (!byFile.has(p.fileIndex)) byFile.set(p.fileIndex, []);
    byFile.get(p.fileIndex).push(p);
  });

  let done = 0;
  const total = allProbes.length;

  try {
    for (const [, list] of byFile.entries()) {
      checkAborted(signal);
      // 시간순 정렬해 디코더 시크 효율 극대화
      list.sort((a, b) => a.localCenter - b.localCenter);
      try {
        await waitForLoadedData(video, list[0].url, signal);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        done += list.length;
        continue;
      }

      for (const probe of list) {
        checkAborted(signal);
        done++;
        if (done === 1 || done % 3 === 0 || done === total) {
          onProgress?.(`영상 장면 정밀 탐색 중 (${done}/${total} 지점 · ${probe.fileName})...`);
        }

        const t1 = Math.max(0, probe.localCenter - 0.4);
        const t2 = Math.min(Math.max(0, probe.fileDuration - 0.1), t1 + 0.8);

        const ok1 = await seekVideo(video, t1, 1500, signal);
        checkAborted(signal);
        if (!ok1) continue;
        ctx.drawImage(video, 0, 0, PROBE_W, PROBE_H);
        const f1 = ctx.getImageData(0, 0, PROBE_W, PROBE_H).data;

        const ok2 = await seekVideo(video, t2, 1500, signal);
        checkAborted(signal);
        if (!ok2) continue;
        ctx.drawImage(video, 0, 0, PROBE_W, PROBE_H);
        const f2 = ctx.getImageData(0, 0, PROBE_W, PROBE_H).data;

        const metrics = evaluateFramePair(f1, f2);
        probe.rawMotion = metrics.rawMotion;
        probe.optimalMotion = metrics.optimalMotion;
        probe.sharpness = metrics.sharpness;
        probe.visualRichness = metrics.visualRichness;
        probe.signature = metrics.signature;
      }
    }
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

/* =========================================================
 * 2. 대용량 MP4 분할 오디오 스캐너 (활력 채점 + 무음 스냅)
 *    - 2MB 분할 읽기로 고비트레이트 대용량 MP4 지원
 *    - LPCM(twos/sowt/in24/fl32) 직접 지원 + Web Audio 폴백
 * ========================================================= */

function extractAudioDescription(trak) {
  try {
    const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
    const dsi = entry?.esds?.esd?.descs?.[0]?.descs?.[0];
    if (dsi?.data && dsi.data.length > 0) {
      return new Uint8Array(dsi.data);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function decodePcmMonoSamples(bytes, pcmType, bitsPerSample, channels) {
  const bytesPerSample = Math.max(2, Math.floor(bitsPerSample / 8));
  const frameBytes = bytesPerSample * channels;
  const numFrames = Math.floor(bytes.byteLength / frameBytes);
  if (numFrames <= 0) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mono = new Float32Array(numFrames);
  const isBigEndian = pcmType === 'twos' || pcmType === 'lpcm';

  for (let f = 0; f < numFrames; f++) {
    const off = f * frameBytes;
    if (pcmType === 'fl32' && bytesPerSample === 4) {
      mono[f] = view.getFloat32(off, true);
    } else if (bytesPerSample === 3) {
      const b0 = bytes[off], b1 = bytes[off + 1], b2 = bytes[off + 2];
      let raw = isBigEndian ? (b0 << 16) | (b1 << 8) | b2 : b0 | (b1 << 8) | (b2 << 16);
      if (raw & 0x800000) raw |= 0xff000000;
      mono[f] = raw / 8388608;
    } else {
      mono[f] = view.getInt16(off, !isBigEndian) / 32768;
    }
  }
  return mono;
}

class LargeMp4AudioScanner {
  constructor(file) {
    this.file = file;
    this.ready = false;
    this.isPcm = false;
    this.pcmType = '';
    this.bitsPerSample = 16;
    this.decoderConfig = null;
    this.samples = [];
    this.timescale = 48000;
    this.baseCts = 0;
  }

  async init(signal = null) {
    if (!this.file.name.toLowerCase().match(/\.(mp4|mov|m4v)$/)) return false;

    const mp4 = createMP4File();
    mp4.allowInvalidBoxTypes = true;
    let readyInfo = null;
    mp4.onReady = (info) => {
      readyInfo = info;
    };
    mp4.onError = () => {};

    try {
      await feedMp4MoovToBox(this.file, mp4, signal);

      if (!readyInfo || !readyInfo.audioTracks?.length) return false;

      const aInfo = readyInfo.audioTracks[0];
      const trak = mp4.getTrackById(aInfo.id);
      if (!trak?.samples?.length) return false;

      const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
      const rawType = (entry?.type || aInfo.codec || '').toLowerCase();
      const sampleRate = aInfo.audio?.sample_rate || entry?.samplerate || 48000;
      const numberOfChannels = aInfo.audio?.channel_count || entry?.channel_count || 2;
      const bitsPerSample = aInfo.audio?.sample_size || entry?.samplesize || 16;

      if (['twos', 'sowt', 'lpcm', 'in24', 'fl32'].includes(rawType)) {
        this.isPcm = true;
        this.pcmType = rawType;
        this.bitsPerSample = bitsPerSample;
        this.decoderConfig = { codec: rawType, sampleRate, numberOfChannels };
      } else {
        if (typeof window.AudioDecoder === 'undefined') return false;
        const config = {
          codec: aInfo.codec || 'mp4a.40.2',
          sampleRate,
          numberOfChannels,
        };
        const desc = extractAudioDescription(trak);
        if (desc) config.description = desc;
        const support = await window.AudioDecoder.isConfigSupported(config);
        if (!support.supported) return false;
        this.decoderConfig = config;
      }

      this.timescale = aInfo.timescale || sampleRate;
      this.samples = trak.samples;
      this.baseCts = trak.samples[0]?.cts || 0;
      this.ready = true;
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      return false;
    }
  }

  async _decodeWindowFrames(centerSec, radiusSec, signal = null) {
    if (!this.ready || this.samples.length === 0) return [];
    checkAborted(signal);

    const startTs = this.baseCts + Math.max(0, centerSec - radiusSec) * this.timescale;
    const endTs = this.baseCts + (centerSec + radiusSec) * this.timescale;

    const targetSamples = [];
    for (let i = 0; i < this.samples.length; i++) {
      const s = this.samples[i];
      if (s.cts + s.duration < startTs) continue;
      if (s.cts > endTs) break;
      targetSamples.push(s);
    }
    if (targetSamples.length < 2) return [];

    const decodedFrames = [];
    const MAX_BATCH = 2 * 1024 * 1024;

    const readBatched = async (onSample) => {
      let i = 0;
      while (i < targetSamples.length) {
        checkAborted(signal);
        let batchEnd = i;
        let minOff = targetSamples[i].offset;
        let maxOff = targetSamples[i].offset + targetSamples[i].size;
        while (batchEnd + 1 < targetSamples.length) {
          const next = targetSamples[batchEnd + 1];
          const nMin = Math.min(minOff, next.offset);
          const nMax = Math.max(maxOff, next.offset + next.size);
          if (nMax - nMin > MAX_BATCH) break;
          minOff = nMin;
          maxOff = nMax;
          batchEnd++;
        }
        const buf = new Uint8Array(await this.file.slice(minOff, maxOff).arrayBuffer());
        for (let k = i; k <= batchEnd; k++) {
          const s = targetSamples[k];
          const rel = s.offset - minOff;
          onSample(s, buf.subarray(rel, rel + s.size));
        }
        i = batchEnd + 1;
      }
    };

    if (this.isPcm) {
      await readBatched((s, data) => {
        const mono = decodePcmMonoSamples(
          data,
          this.pcmType,
          this.bitsPerSample,
          this.decoderConfig.numberOfChannels
        );
        if (mono) {
          decodedFrames.push({
            timestampSec: (s.cts - this.baseCts) / this.timescale,
            sampleRate: this.decoderConfig.sampleRate,
            pcm: mono,
          });
        }
      });
      return decodedFrames;
    }

    let decoderError = false;
    const decoder = new window.AudioDecoder({
      output: (audioData) => {
        try {
          const numFrames = audioData.numberOfFrames;
          const pcm = new Float32Array(numFrames);
          try {
            audioData.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
          } catch {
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
      await readBatched((s, data) => {
        decoder.decode(
          new window.EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(((s.cts - this.baseCts) / this.timescale) * 1_000_000),
            duration: Math.round((s.duration / this.timescale) * 1_000_000),
            data,
          })
        );
      });
      await decoder.flush();
      decoder.close();
    } catch (err) {
      try {
        decoder.close();
      } catch {
        // ignore
      }
      if (err?.name === 'AbortError') throw err;
      return [];
    }

    return decoderError ? [] : decodedFrames;
  }

  /**
   * 후보 지점의 오디오 활력(변동성 + 적정 에너지) 점수 (0~1)
   * 일정한 소음(바람/엔진)보다 대화·현장 이벤트 변화가 있는 구간에 높은 점수
   */
  async measureAudioDynamics(centerSec, radiusSec = 0.9, signal = null) {
    const frames = await this._decodeWindowFrames(centerSec, radiusSec, signal);
    if (frames.length === 0) return 0.5;

    const rmsList = [];
    for (const f of frames) {
      const pcm = f.pcm;
      let sumSq = 0;
      let cnt = 0;
      for (let i = 0; i < pcm.length; i += 4) {
        sumSq += pcm[i] * pcm[i];
        cnt++;
      }
      if (cnt > 0) rmsList.push(Math.sqrt(sumSq / cnt));
    }
    if (rmsList.length < 2) return 0.5;

    const mean = rmsList.reduce((a, b) => a + b, 0) / rmsList.length;
    let varSum = 0;
    for (const r of rmsList) varSum += (r - mean) * (r - mean);
    const std = Math.sqrt(varSum / rmsList.length);

    // 변동성(대화/이벤트) + 적정 볼륨(무음 감점)
    const energyScore = Math.max(0, Math.min(1, mean / 0.14));
    const dynamicScore = Math.max(0, Math.min(1, std / 0.055));
    return energyScore * 0.4 + dynamicScore * 0.6;
  }

  /**
   * centerSec 전후 searchRadiusSec 구간에서 RMS 볼륨이 가장 낮은 지점(초) 반환
   */
  async findQuietestPoint(centerSec, searchRadiusSec = 1.6, signal = null) {
    const frames = await this._decodeWindowFrames(centerSec, searchRadiusSec, signal);
    if (frames.length === 0) return null;

    let minRms = Infinity;
    let bestSec = centerSec;
    let accSq = 0;
    let accCount = 0;
    let winStartSec = frames[0].timestampSec;

    for (const frame of frames) {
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

async function tryDecodeAudioFallback(file, signal = null) {
  const MAX_DIRECT_DECODE_BYTES = 150 * 1024 * 1024;
  if (file.size > MAX_DIRECT_DECODE_BYTES) return null;

  try {
    checkAborted(signal);
    const arrayBuffer = await file.arrayBuffer();
    checkAborted(signal);
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    await ctx.close();
    return audioBuffer;
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return null;
  }
}

function measureAudioDynamicsFromBuffer(audioBuffer, centerSec, radiusSec = 0.9) {
  const sr = audioBuffer.sampleRate;
  const data = audioBuffer.getChannelData(0);
  const startIdx = Math.max(0, Math.floor((centerSec - radiusSec) * sr));
  const endIdx = Math.min(data.length, Math.floor((centerSec + radiusSec) * sr));
  const step = Math.floor(sr * 0.08);
  if (endIdx - startIdx < step * 2) return 0.5;

  const rmsList = [];
  for (let i = startIdx; i + step <= endIdx; i += step) {
    let sumSq = 0;
    let cnt = 0;
    for (let j = 0; j < step; j += 4) {
      sumSq += data[i + j] * data[i + j];
      cnt++;
    }
    rmsList.push(Math.sqrt(sumSq / Math.max(1, cnt)));
  }
  const mean = rmsList.reduce((a, b) => a + b, 0) / rmsList.length;
  let varSum = 0;
  for (const r of rmsList) varSum += (r - mean) * (r - mean);
  const std = Math.sqrt(varSum / rmsList.length);
  return Math.max(0, Math.min(1, mean / 0.14)) * 0.4 + Math.max(0, Math.min(1, std / 0.055)) * 0.6;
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
 * 3. 통합 자동 컷 생성 (다중 탐색 + 5지표 채점 + 중복 방지 + 가변 리듬)
 * ========================================================= */

const RHYTHM_WAVE = [0.35, 0.25, 0.85, 0.5, 0.2, 0.9, 0.45, 0.7, 0.3, 0.8];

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
    if (mode === 'burst') val = Math.random() * 0.17;
    else if (mode === 'long') val = 0.69 + Math.random() * 0.31;
    else val = 0.29 + Math.random() * 0.25;

    waves.push({ val, mode });
    remaining--;
  }
  return waves;
}

function pickWeightedTopCandidate(scoredProbes) {
  const sorted = [...scoredProbes].sort((a, b) => b.finalScore - a.finalScore);
  const best = sorted[0];
  // 최상위 후보 점수의 68% 이상인 우수 후보(최대 3개)만 풀에 유지해 불량 컷 배제
  const pool = sorted.filter((p) => p.finalScore >= best.finalScore * 0.68).slice(0, 3);
  if (pool.length === 1) return pool[0];

  const weights = pool.map((p) => Math.pow(Math.max(0.05, p.finalScore), 3));
  const sumW = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * sumW;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r <= 0) return pool[i];
  }
  return pool[0];
}

function getCutBadge(probe) {
  if (probe.finalScore >= 0.72) return { code: 'highlight', label: '하이라이트' };
  if (probe.rawMotion >= 0.58) return { code: 'dynamic', label: '역동' };
  if (probe.rawMotion <= 0.25) return { code: 'static', label: '정적' };
  return { code: 'normal', label: '보통' };
}

export async function generateAutoCuts(videoItems, options) {
  const {
    targetMinutes,
    rhythmPreset = 'bourne',
    enableMotionWeight = true,
    enableSilenceSnap = true,
    signal = null,
    onProgress,
  } = options;

  checkAborted(signal);

  const preset = RHYTHM_PRESETS[rhythmPreset] || RHYTHM_PRESETS.bourne;
  const totalSourceDuration = videoItems.reduce((acc, v) => acc + v.duration, 0);
  if (totalSourceDuration <= 0) return [];

  const targetTotalSec = Math.min(targetMinutes * 60, totalSourceDuration);
  const numCuts = Math.max(1, Math.round(targetTotalSec / preset.avg));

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

  // 1) 구간당 다중 후보 지점 생성 (최대 5개, 매 실행마다 미세 랜덤 오프셋으로 신선한 탐색)
  const stride = totalSourceDuration / numCuts;
  const probesPerBucket = enableMotionWeight
    ? Math.max(2, Math.min(5, Math.floor(stride / 3.5) || 2))
    : 1;

  const buckets = [];
  const allProbes = [];

  for (let i = 0; i < numCuts; i++) {
    const bStart = i * stride;
    const bEnd = (i + 1) * stride;
    const slotW = (bEnd - bStart) / probesPerBucket;
    const bucketProbes = [];

    for (let k = 0; k < probesPerBucket; k++) {
      const randJitter = (Math.random() - 0.5) * slotW * 0.5;
      const centerGlobal = Math.max(
        preset.min / 2,
        Math.min(totalSourceDuration - preset.min / 2, bStart + slotW * (k + 0.5) + randJitter)
      );
      const span =
        fileSpans.find((s) => centerGlobal >= s.globalStart && centerGlobal < s.globalEnd) ||
        fileSpans[fileSpans.length - 1];

      const probe = {
        bucketIdx: i,
        fileIndex: span.fileIndex,
        fileName: span.item.file.name,
        url: span.item.url,
        fileDuration: span.item.duration,
        localCenter: Math.max(0, centerGlobal - span.globalStart),
        rawMotion: 0.5,
        optimalMotion: 0.5,
        sharpness: 0.5,
        visualRichness: 0.5,
        audioDynamics: 0.5,
        signature: null,
        finalScore: 0.5,
      };
      bucketProbes.push(probe);
      allProbes.push(probe);
    }
    buckets.push(bucketProbes);
  }

  // 2) 영상 시각 품질 4지표 일괄 분석 (적정 움직임 · 선명도 · 색감/노출 · 구도 시그니처)
  if (enableMotionWeight) {
    await analyzeAllProbesVisually(allProbes, onProgress, signal);
  }

  // 3) 오디오 스캐너 준비 (활력 채점 + 말 끊김 회피 스냅)
  const mp4Scanners = new Map();
  const fallbackBuffers = new Map();

  if (enableSilenceSnap || enableMotionWeight) {
    for (let i = 0; i < videoItems.length; i++) {
      checkAborted(signal);
      onProgress?.(`오디오 인덱스 준비 중 (${i + 1}/${videoItems.length}): ${videoItems[i].file.name}`);
      const scanner = new LargeMp4AudioScanner(videoItems[i].file);
      const ok = await scanner.init(signal);
      if (ok) {
        mp4Scanners.set(i, scanner);
      } else {
        const buf = await tryDecodeAudioFallback(videoItems[i].file, signal);
        if (buf) fallbackBuffers.set(i, buf);
      }
    }
  }

  // 4) 구간별 시각 상위 후보들에 대해 오디오 활력(소리 변동성) 채점 + 중복 장면 감점 → 최종 후보 선정
  const selectedProbes = [];
  let prevSignature = null;

  for (let i = 0; i < buckets.length; i++) {
    checkAborted(signal);
    onProgress?.(`베스트 컷 선별 중 (${i + 1}/${buckets.length} 구간)...`);
    const bucketProbes = buckets[i];

    // 시각 점수로 1차 정렬 후 상위 3개만 오디오 활력 측정 (정밀도 유지 + 속도 최적화)
    for (const p of bucketProbes) {
      p.visualScore = p.optimalMotion * 0.45 + p.sharpness * 0.32 + p.visualRichness * 0.23;
    }
    bucketProbes.sort((a, b) => b.visualScore - a.visualScore);
    const topForAudio = bucketProbes.slice(0, 3);

    for (const p of topForAudio) {
      checkAborted(signal);
      const scanner = mp4Scanners.get(p.fileIndex);
      if (scanner) {
        p.audioDynamics = await scanner.measureAudioDynamics(p.localCenter, 0.9, signal);
      } else {
        const buf = fallbackBuffers.get(p.fileIndex);
        if (buf) p.audioDynamics = measureAudioDynamicsFromBuffer(buf, p.localCenter, 0.9);
      }

      // 5지표 종합 채점
      let score =
        p.optimalMotion * 0.34 +
        p.sharpness * 0.24 +
        p.visualRichness * 0.18 +
        p.audioDynamics * 0.24;

      // 직전 컷과 화면 구도/색감이 너무 비슷하면 감점 (장면 전환감 강화)
      if (prevSignature && p.signature) {
        const sim = compareSignatures(p.signature, prevSignature);
        if (sim > 0.82) {
          score *= 0.58;
        } else if (sim > 0.72) {
          score *= 0.8;
        }
      }
      p.finalScore = score;
    }

    const chosen = pickWeightedTopCandidate(topForAudio);
    selectedProbes.push(chosen);
    prevSignature = chosen.signature;
  }

  // 5) 가변 호흡 길이 배분 (제이슨 본 변칙 랜덤 / 일반 프리셋) + 목표 길이 정규화
  const bourneWaves = preset.isBourne ? generateBourneWaves(numCuts) : null;
  const rawLengths = selectedProbes.map((p, i) => {
    const waveObj = bourneWaves ? bourneWaves[i] : null;
    const wave = waveObj ? waveObj.val : RHYTHM_WAVE[i % RHYTHM_WAVE.length];
    const qualityBoost = p.finalScore;
    const weight = enableMotionWeight
      ? preset.isBourne
        ? waveObj.mode === 'burst'
          ? wave * 0.85 + qualityBoost * 0.15
          : wave * 0.65 + qualityBoost * 0.35
        : qualityBoost * 0.65 + wave * 0.35
      : wave;
    return preset.min + weight * (preset.max - preset.min);
  });

  const rawSum = rawLengths.reduce((a, b) => a + b, 0);
  const scale = targetTotalSec / rawSum;
  const minFloor = preset.isBourne ? preset.min : Math.max(1.8, preset.min * 0.8);
  const maxCap = preset.isBourne ? preset.max : preset.max * 1.15;
  const targetLengths = rawLengths.map((len) =>
    Math.max(minFloor, Math.min(maxCap, len * scale))
  );

  // 6) 최종 컷 구간 산출 + 경계 말 끊김 회피(무음 스냅)
  const cuts = [];
  for (let i = 0; i < selectedProbes.length; i++) {
    checkAborted(signal);
    const p = selectedProbes[i];
    const desiredLen = targetLengths[i];

    let localStart = Math.max(0, p.localCenter - desiredLen / 2);
    let localEnd = Math.min(p.fileDuration, localStart + desiredLen);

    if (localEnd - localStart < desiredLen * 0.6 && p.fileDuration >= desiredLen) {
      localStart = Math.max(0, p.fileDuration - desiredLen);
      localEnd = p.fileDuration;
    }

    let snapped = false;
    if (enableSilenceSnap) {
      onProgress?.(`말 끊김 회피 스냅 중 (${i + 1}/${selectedProbes.length})...`);
      let snappedStart = null;
      let snappedEnd = null;

      const isBurst = Boolean(bourneWaves && bourneWaves[i]?.mode === 'burst');
      const snapRadius = isBurst ? 0.6 : 1.6;

      const scanner = mp4Scanners.get(p.fileIndex);
      if (scanner) {
        snappedStart = await scanner.findQuietestPoint(localStart, snapRadius, signal);
        snappedEnd = await scanner.findQuietestPoint(localEnd, snapRadius, signal);
      } else {
        const audioBuf = fallbackBuffers.get(p.fileIndex);
        if (audioBuf) {
          snappedStart = findQuietestPointFromBuffer(audioBuf, localStart, snapRadius);
          snappedEnd = findQuietestPointFromBuffer(audioBuf, localEnd, snapRadius);
        }
      }

      const minSnapLen = preset.isBourne ? preset.min : Math.max(1.8, preset.min * 0.65);
      const maxSnapLen = preset.isBourne ? preset.max : Infinity;
      if (
        snappedStart !== null &&
        snappedEnd !== null &&
        snappedEnd - snappedStart >= minSnapLen &&
        snappedEnd - snappedStart <= maxSnapLen
      ) {
        localStart = Math.max(0, snappedStart);
        localEnd = Math.min(p.fileDuration, snappedEnd);
        snapped = true;
      }
    }

    const badge = getCutBadge(p);
    cuts.push({
      id: i + 1,
      fileIndex: p.fileIndex,
      fileName: p.fileName,
      url: p.url,
      start: Number(localStart.toFixed(2)),
      end: Number(localEnd.toFixed(2)),
      duration: Number((localEnd - localStart).toFixed(2)),
      speed: 1,
      manualBlurs: [],
      subtitle: '',
      thumbnail: null,
      snapped,
      motionScore: Number(p.finalScore.toFixed(2)),
      motionCode: badge.code,
      motionLabel: badge.label,
    });
  }

  return cuts;
}

/**
 * 각 컷의 중간 지점 프레임에서 160x90 경량 썸네일(JPEG DataURL) 추출
 * 파일별 묶음 시크로 메모리·속도 최적화
 */
export async function generateCutThumbnails(cuts, onProgress, signal = null) {
  if (!cuts || cuts.length === 0) return;
  checkAborted(signal);

  const THUMB_W = 160;
  const THUMB_H = 90;
  const canvas = document.createElement('canvas');
  canvas.width = THUMB_W;
  canvas.height = THUMB_H;
  const ctx = canvas.getContext('2d');

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const byFile = new Map();
  cuts.forEach((c) => {
    if (!byFile.has(c.fileIndex)) byFile.set(c.fileIndex, []);
    byFile.get(c.fileIndex).push(c);
  });

  let done = 0;
  const total = cuts.length;

  try {
    for (const [, list] of byFile.entries()) {
      checkAborted(signal);
      list.sort((a, b) => (a.start + a.end) / 2 - (b.start + b.end) / 2);
      try {
        await waitForLoadedData(video, list[0].url, signal);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        done += list.length;
        continue;
      }

      const vw = video.videoWidth || THUMB_W;
      const vh = video.videoHeight || THUMB_H;

      for (const cut of list) {
        checkAborted(signal);
        done++;
        if (done === 1 || done % 4 === 0 || done === total) {
          onProgress?.(`컷 썸네일 생성 중 (${done}/${total})...`);
        }
        const mid = (cut.start + cut.end) / 2;
        const ok = await seekVideo(video, mid, 1200, signal);
        checkAborted(signal);
        if (!ok) continue;

        ctx.fillStyle = '#07080b';
        ctx.fillRect(0, 0, THUMB_W, THUMB_H);
        const scale = Math.min(THUMB_W / vw, THUMB_H / vh);
        const dw = Math.round(vw * scale);
        const dh = Math.round(vh * scale);
        const dx = Math.round((THUMB_W - dw) / 2);
        const dy = Math.round((THUMB_H - dh) / 2);
        ctx.drawImage(video, dx, dy, dw, dh);
        try {
          cut.thumbnail = canvas.toDataURL('image/jpeg', 0.65);
        } catch {
          cut.thumbnail = null;
        }
      }
    }
  } finally {
    video.removeAttribute('src');
    video.load();
  }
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
