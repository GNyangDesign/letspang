/**
 * 울트라 러프 컷 - WebCodecs + mp4box + mp4-muxer 로컬 MP4 내보내기 엔진
 * COOP/COEP 헤더 없이 GPU 하드웨어 가속으로 대용량 MP4 컷 구간만 스트리밍 인코딩
 * - 고속 경로(mp4box + VideoDecoder) 실패/0프레임 시 호환 모드(<video> 시크) 자동 폴백
 * - 하드웨어 인코더 실패 시 소프트웨어 H.264 인코더 자동 재시도
 */
import { createFile as createMP4File, DataStream, Endianness } from 'mp4box';
import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from 'mp4-muxer';
import { feedMp4MoovToBox } from './mp4MoovLoader.js';
import {
  drawFrameForAspect,
  drawManualBlurs,
  drawTitleOverlay,
  drawLogoWatermark,
  drawVideoFade,
  applyCutAudioDsp,
  normalizeBgmChannels,
} from './postEffects.js';

const DEFAULT_FPS = 30;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('사용자가 내보내기를 취소했습니다.', 'AbortError');
  }
}

/**
 * MP4Box 비디오 트랙에서 WebCodecs VideoDecoder용 description(avcC/hvcC/vpcC/av1C) 추출
 */
function extractVideoDescription(trak) {
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  if (!entry) return undefined;
  const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  if (!box) return undefined;
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream);
  return new Uint8Array(stream.buffer, 8);
}

/**
 * MP4Box 오디오 트랙에서 WebCodecs AudioDecoder용 AudioSpecificConfig 추출
 */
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

/**
 * file.slice()로 MP4 파일의 moov 인덱스만 가볍게 파싱해 비디오/오디오 샘플 테이블 반환
 */
async function parseMp4FileIndex(file) {
  if (!file.name.toLowerCase().match(/\.(mp4|mov|m4v)$/)) return null;

  const mp4 = createMP4File();
  mp4.allowInvalidBoxTypes = true;
  let readyInfo = null;
  mp4.onReady = (info) => {
    readyInfo = info;
  };
  mp4.onError = () => {};

  try {
    await feedMp4MoovToBox(file, mp4);

    if (!readyInfo) return null;

    let video = null;
    if (readyInfo.videoTracks?.length) {
      const vInfo = readyInfo.videoTracks[0];
      const vTrak = mp4.getTrackById(vInfo.id);
      if (vTrak?.samples?.length) {
        const vConfig = {
          codec: vInfo.codec,
          codedWidth: vInfo.video?.width || vInfo.track_width,
          codedHeight: vInfo.video?.height || vInfo.track_height,
          description: extractVideoDescription(vTrak),
        };
        try {
          const vSupport = await window.VideoDecoder.isConfigSupported(vConfig);
          if (vSupport.supported) {
            video = {
              config: vConfig,
              timescale: vInfo.timescale,
              samples: vTrak.samples,
            };
          } else {
            console.info(`[MP4] 비디오 고속 디코더 미지원(${vInfo.codec}) → 호환 모드 사용`);
          }
        } catch {
          video = null;
        }
      }
    }

    let audio = null;
    if (readyInfo.audioTracks?.length) {
      const aInfo = readyInfo.audioTracks[0];
      const aTrak = mp4.getTrackById(aInfo.id);
      if (aTrak?.samples?.length) {
        const entry = aTrak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
        const rawType = (entry?.type || aInfo.codec || '').toLowerCase();
        const sampleRate = aInfo.audio?.sample_rate || entry?.samplerate || 48000;
        const numberOfChannels = aInfo.audio?.channel_count || entry?.channel_count || 2;
        const bitsPerSample = aInfo.audio?.sample_size || entry?.samplesize || 16;

        // 소니 XAVC-S / 액션캠 등의 비압축 LPCM 오디오 직접 디코딩 지원
        if (['twos', 'sowt', 'lpcm', 'in24', 'fl32'].includes(rawType)) {
          audio = {
            isPcm: true,
            pcmType: rawType,
            bitsPerSample,
            config: {
              codec: rawType,
              sampleRate,
              numberOfChannels,
            },
            timescale: aInfo.timescale || sampleRate,
            samples: aTrak.samples,
          };
          console.info(`[MP4] 오디오 트랙 감지(LPCM: ${rawType}, ${sampleRate}Hz, ${numberOfChannels}ch)`);
        } else if (typeof window.AudioDecoder !== 'undefined') {
          const baseConfig = {
            codec: aInfo.codec || 'mp4a.40.2',
            sampleRate,
            numberOfChannels,
          };
          const aDesc = extractAudioDescription(aTrak);
          const candidates = aDesc ? [{ ...baseConfig, description: aDesc }, baseConfig] : [baseConfig];

          for (const cfg of candidates) {
            try {
              const aSupport = await window.AudioDecoder.isConfigSupported(cfg);
              if (aSupport.supported) {
                audio = {
                  isPcm: false,
                  config: cfg,
                  timescale: aInfo.timescale || sampleRate,
                  samples: aTrak.samples,
                };
                console.info(`[MP4] 오디오 트랙 감지(WebCodecs: ${cfg.codec}, ${sampleRate}Hz, ${numberOfChannels}ch)`);
                break;
              }
            } catch {
              // try next
            }
          }
          if (!audio) {
            console.warn(`[MP4] AudioDecoder 미지원 오디오 코덱(${aInfo.codec || rawType}) → WebAudio 폴백 시도`);
          }
        }
      }
    }

    if (!video && !audio) return null;
    return { file, video, audio };
  } catch {
    return null;
  }
}

/**
 * 출력 해상도(짝수 보장) 계산 — 프리뷰/내보내기 종횡비(16:9 / 9:16 쇼츠) 통일용
 */
export function computeOutputDimensions(videos, cuts, resolution = '1080p', aspectMode = '16:9') {
  const firstVideo = (cuts?.length ? videos?.[cuts[0].fileIndex] : null) || videos?.[0];
  let outW = firstVideo?.width || 1920;
  let outH = firstVideo?.height || 1080;

  if (aspectMode === '9:16') {
    if (resolution === '1080p') {
      return { width: 1080, height: 1920 };
    }
    if (resolution === '720p') {
      return { width: 720, height: 1280 };
    }
    const baseH = Math.max(720, firstVideo?.height || 1920);
    const evenH = baseH % 2 === 0 ? baseH : baseH + 1;
    let evenW = Math.round((evenH * 9) / 16);
    evenW = evenW % 2 === 0 ? evenW : evenW + 1;
    return { width: evenW, height: evenH };
  }

  if (resolution === '1080p') {
    const ratio = outW / outH;
    outH = 1080;
    outW = Math.round(outH * ratio);
  } else if (resolution === '720p') {
    const ratio = outW / outH;
    outH = 720;
    outW = Math.round(outH * ratio);
  }
  outW = outW % 2 === 0 ? outW : outW + 1;
  outH = outH % 2 === 0 ? outH : outH + 1;
  return { width: outW, height: outH };
}

/**
 * 전체 타임라인 기준 원본 오디오 인트로 0.5s 페이드인 / 엔딩 1.5s 페이드아웃 계수
 */
function getGlobalAudioFadeFactor(globalSampleIdx, totalExpectedSamples, sampleRate, fadeEnabled) {
  if (!fadeEnabled || !totalExpectedSamples || !sampleRate) return 1;
  let factor = 1;
  const inSamples = Math.floor(sampleRate * 0.5);
  const outSamples = Math.floor(sampleRate * 1.5);
  if (inSamples > 0 && globalSampleIdx < inSamples) {
    factor = Math.min(factor, Math.max(0, globalSampleIdx / inSamples));
  }
  if (outSamples > 0 && totalExpectedSamples > outSamples && globalSampleIdx >= totalExpectedSamples - outSamples) {
    const rem = Math.max(0, totalExpectedSamples - globalSampleIdx);
    factor = Math.min(factor, rem / outSamples);
  }
  return factor;
}

/**
 * MP4 고속 경로: 컷 1개의 비디오 구간만 키프레임부터 부분 디코딩 → 얼굴 합성 → 인코딩
 * 반환값: { durationUs, encodedCount }
 */
async function processVideoCutFast({
  media,
  cut,
  timelineOffsetUs,
  totalTimelineSec,
  aspectMode = '16:9',
  titleOptions = null,
  logoImg = null,
  logoOptions = null,
  fadeEnabled = true,
  canvas,
  ctx,
  videoEncoder,
  faceEngine,
  faceBlurEnabled,
  faceOptions,
  fps = DEFAULT_FPS,
  frameDurationUs = Math.round(1_000_000 / fps),
  signal,
  onFrameProgress,
}) {
  const speed = Math.max(1, Number(cut.speed) || 1);
  const { samples, timescale, config } = media.video;
  const baseCts = samples[0]?.cts || 0;
  const startTs = baseCts + cut.start * timescale;
  const endTs = baseCts + cut.end * timescale;

  // 컷 시작 지점 이전 가장 가까운 키프레임(is_sync) 탐색
  let firstInRangeIdx = -1;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].cts >= startTs) {
      firstInRangeIdx = i;
      break;
    }
  }
  if (firstInRangeIdx === -1) return { durationUs: 0, encodedCount: 0 };

  let syncIdx = firstInRangeIdx;
  while (syncIdx > 0 && !samples[syncIdx].is_sync) {
    syncIdx--;
  }

  // 컷 종료 지점 이후 약간의 여유(B-frame 디코딩용)까지 수집
  let endIdx = firstInRangeIdx;
  while (endIdx < samples.length && samples[endIdx].cts <= endTs + timescale * 0.5) {
    endIdx++;
  }
  const targetSamples = samples.slice(syncIdx, endIdx);
  if (targetSamples.length === 0) return { durationUs: 0, encodedCount: 0 };

  const cutStartUs = Math.round(((startTs - baseCts) / timescale) * 1_000_000);
  const cutEndUs = Math.round(((endTs - baseCts) / timescale) * 1_000_000);
  let firstFrameTs = null;
  let lastOutRelUs = -1;
  let lastFrameDurUs = frameDurationUs;
  let encodedCount = 0;

  const decodedFrames = [];
  let decoderError = null;

  const decoder = new window.VideoDecoder({
    output: (frame) => {
      const ts = frame.timestamp;
      if (ts < cutStartUs - 20_000 || ts > cutEndUs + 20_000) {
        frame.close();
        return;
      }
      decodedFrames.push(frame);
    },
    error: (err) => {
      decoderError = err;
    },
  });

  decoder.configure(config);

  const flushDecodedQueue = async () => {
    decodedFrames.sort((a, b) => a.timestamp - b.timestamp);

    while (decodedFrames.length > 0) {
      throwIfAborted(signal);
      const frame = decodedFrames.shift();
      try {
        if (firstFrameTs === null) {
          firstFrameTs = frame.timestamp;
        }
        const rawRelUs = Math.max(0, frame.timestamp - firstFrameTs);
        let relUs = speed > 1 ? Math.round(rawRelUs / speed) : rawRelUs;
        if (speed > 1 && lastOutRelUs >= 0 && relUs - lastOutRelUs < frameDurationUs * 0.85) {
          continue;
        }
        if (relUs <= lastOutRelUs) {
          relUs = lastOutRelUs + 1000;
        }
        const durUs =
          speed > 1
            ? frameDurationUs
            : frame.duration && frame.duration > 0
              ? frame.duration
              : lastFrameDurUs;
        lastOutRelUs = relUs;
        lastFrameDurUs = durUs;

        const contentRect = drawFrameForAspect(
          ctx,
          frame,
          frame.displayWidth || frame.codedWidth,
          frame.displayHeight || frame.codedHeight,
          canvas.width,
          canvas.height,
          aspectMode
        );

        if (faceBlurEnabled && faceEngine?.ready) {
          faceEngine.applyPrivacyOnCanvas(ctx, faceOptions, relUs / 1000, contentRect);
        }

        if (cut.manualBlurs?.length) {
          drawManualBlurs(ctx, cut.manualBlurs, faceOptions);
        }

        const outTs = timelineOffsetUs + relUs;
        const globalSec = outTs / 1_000_000;
        if (titleOptions || cut.subtitle) {
          drawTitleOverlay(ctx, globalSec, totalTimelineSec, {
            ...(titleOptions || {}),
            cutSubtitle: cut.subtitle || '',
            cutElapsedSec: relUs / 1_000_000,
            cutDurationSec: cut.duration / speed,
            subtitleFade: true,
          });
        }
        if (logoImg) {
          drawLogoWatermark(ctx, logoImg, { ...logoOptions, aspectMode });
        }
        if (fadeEnabled) {
          drawVideoFade(ctx, globalSec, totalTimelineSec, { enabled: true });
        }

        while (videoEncoder.encodeQueueSize > 12) {
          throwIfAborted(signal);
          await sleep(10);
        }

        const outFrame = new window.VideoFrame(canvas, {
          timestamp: outTs,
          duration: durUs,
        });
        videoEncoder.encode(outFrame, { keyFrame: encodedCount === 0 || encodedCount % 60 === 0 });
        outFrame.close();
        encodedCount++;
        onFrameProgress?.(Math.min(1, rawRelUs / Math.max(1, cutEndUs - cutStartUs)));
      } finally {
        frame.close();
      }
    }
  };

  try {
    let batchStart = 0;
    while (batchStart < targetSamples.length) {
      throwIfAborted(signal);
      let batchEnd = batchStart;
      let minOff = targetSamples[batchStart].offset;
      let maxOff = targetSamples[batchStart].offset + targetSamples[batchStart].size;

      while (batchEnd + 1 < targetSamples.length) {
        const next = targetSamples[batchEnd + 1];
        const nextMin = Math.min(minOff, next.offset);
        const nextMax = Math.max(maxOff, next.offset + next.size);
        if (nextMax - nextMin > 6 * 1024 * 1024) break;
        minOff = nextMin;
        maxOff = nextMax;
        batchEnd++;
      }

      const sliceBytes = new Uint8Array(await media.file.slice(minOff, maxOff).arrayBuffer());

      for (let i = batchStart; i <= batchEnd; i++) {
        throwIfAborted(signal);
        if (decoderError) throw decoderError;

        const s = targetSamples[i];
        const rel = s.offset - minOff;
        const data = sliceBytes.subarray(rel, rel + s.size);

        while (decoder.decodeQueueSize > 16) {
          await sleep(8);
          await flushDecodedQueue();
        }

        decoder.decode(
          new window.EncodedVideoChunk({
            type: s.is_sync ? 'key' : 'delta',
            timestamp: Math.round(((s.cts - baseCts) / timescale) * 1_000_000),
            duration: Math.round((s.duration / timescale) * 1_000_000),
            data,
          })
        );

        if (decodedFrames.length >= 8) {
          await flushDecodedQueue();
        }
      }

      batchStart = batchEnd + 1;
    }

    await decoder.flush();
    if (decoderError) throw decoderError;
    await flushDecodedQueue();
  } finally {
    while (decodedFrames.length > 0) {
      decodedFrames.pop().close();
    }
    try {
      decoder.close();
    } catch {
      // ignore
    }
  }

  return {
    durationUs: encodedCount > 0 ? Math.max(lastFrameDurUs, lastOutRelUs + lastFrameDurUs) : 0,
    encodedCount,
    actualStartSec: firstFrameTs !== null ? firstFrameTs / 1_000_000 : cut.start,
  };
}

/**
 * 로컬 BGM 오디오 파일을 디코딩하고 영상 오디오 샘플레이트/채널 수에 맞게 리샘플링
 * - AudioContext({ sampleRate }) 우선 사용으로 불필요한 전체 리샘플링 방지
 * - OfflineAudioContext 폴백 시 maxDurationSec만큼만 렌더링해 장시간 파일 메모리 초과 방지
 */
async function prepareBgmData(
  bgmFile,
  targetSampleRate,
  targetChannels,
  maxDurationSec = 0,
  normalize = true
) {
  if (!bgmFile) return null;
  const arrayBuffer = await bgmFile.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try {
    ctx = new AudioCtx({ sampleRate: targetSampleRate });
  } catch {
    ctx = new AudioCtx();
  }
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    await ctx.close();
  }

  let finalBuf = decoded;
  if (decoded.sampleRate !== targetSampleRate || decoded.numberOfChannels < targetChannels) {
    const renderDur =
      maxDurationSec > 0 ? Math.min(decoded.duration, maxDurationSec) : decoded.duration;
    const outLength = Math.max(1, Math.ceil(renderDur * targetSampleRate));
    const offline = new OfflineAudioContext(targetChannels, outLength, targetSampleRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    finalBuf = await offline.startRendering();
  }

  const channels = [];
  for (let ch = 0; ch < targetChannels; ch++) {
    channels.push(
      ch < finalBuf.numberOfChannels
        ? finalBuf.getChannelData(ch)
        : new Float32Array(finalBuf.getChannelData(0))
    );
  }
  if (normalize) {
    normalizeBgmChannels(channels, 0.18);
  }
  return {
    sampleRate: targetSampleRate,
    length: finalBuf.length,
    channels,
  };
}

/**
 * 전체 타임라인 기준 globalSampleIdx 위치의 BGM 샘플값 반환 (자동 반복 + 엔딩 2초 페이드 아웃)
 */
function sampleBgmAt(bgmData, ch, globalSampleIdx, totalExpectedSamples) {
  if (!bgmData || bgmData.length === 0) return 0;
  const len = bgmData.length;
  const loopIdx = ((globalSampleIdx % len) + len) % len;
  let val = bgmData.channels[ch][loopIdx];

  // 루프 경계 30ms 부드러운 페이드 (반복 시 틱 소리 방지)
  const loopFade = Math.min(Math.floor(bgmData.sampleRate * 0.03), Math.floor(len / 8));
  if (loopFade > 0) {
    if (loopIdx < loopFade && globalSampleIdx >= len) {
      val *= loopIdx / loopFade;
    } else if (loopIdx >= len - loopFade) {
      val *= (len - 1 - loopIdx) / loopFade;
    }
  }

  // 전체 영상 엔딩 2초 BGM 자동 페이드 아웃
  const endFade = Math.floor(bgmData.sampleRate * 2.0);
  if (totalExpectedSamples > endFade && globalSampleIdx >= totalExpectedSamples - endFade) {
    const rem = Math.max(0, totalExpectedSamples - globalSampleIdx);
    val *= rem / endFade;
  }

  return val;
}

function softClip(x) {
  const knee = 0.88;
  const abs = Math.abs(x);
  if (abs <= knee) return x;
  const headroom = 1 - knee;
  return Math.sign(x) * (knee + headroom * Math.tanh((abs - knee) / headroom));
}

/**
 * 네이티브 Web Audio API 폴백: mp4box/AudioDecoder가 못 읽은 영상 파일의 오디오를 직접 디코딩
 * (메모리 보호를 위해 500MB 이하 파일에 적용)
 */
async function prepareFallbackVideoAudio(file, targetSampleRate, targetChannels) {
  const MAX_FALLBACK_BYTES = 500 * 1024 * 1024;
  if (!file || file.size > MAX_FALLBACK_BYTES) return null;
  try {
    const data = await prepareBgmData(file, targetSampleRate, targetChannels, 0, false);
    if (data) {
      console.info(`[WebAudio 폴백] 본 영상 오디오 추출 성공: ${file.name} (${data.sampleRate}Hz)`);
    }
    return data;
  } catch (err) {
    console.warn(`[WebAudio 폴백] 본 영상 오디오 디코딩 실패(${file.name}):`, err);
    return null;
  }
}

/**
 * WebAudio 폴백 버퍼에서 컷 구간 본 영상 오디오 + BGM 믹싱 인코딩
 */
async function processAudioCutFromBuffer({
  audioDataBuf,
  cut,
  actualStartSec,
  targetDurationUs,
  timelineOffsetUs,
  totalExpectedAudioSamples,
  bgmData,
  originalVolume = 1,
  bgmVolume = 0.35,
  audioDspOptions = null,
  fadeEnabled = true,
  audioEncoder,
  targetSampleRate,
  targetChannels,
  signal,
}) {
  if (!audioDataBuf || !audioEncoder) return false;

  const sampleRate = audioDataBuf.sampleRate || targetSampleRate;
  const cutStartSec = Number.isFinite(actualStartSec) ? actualStartSec : cut.start;
  const cutDurSec =
    targetDurationUs && targetDurationUs > 0 ? targetDurationUs / 1_000_000 : cut.duration;

  const startSample = Math.max(0, Math.round(cutStartSec * sampleRate));
  const totalFrames = Math.max(1, Math.round(cutDurSec * sampleRate));
  const fadeFrames = Math.min(Math.floor(sampleRate * 0.025), Math.floor(totalFrames / 4));
  const cutStartGlobalSample = Math.round((timelineOffsetUs / 1_000_000) * sampleRate);

  const origChannels = [];
  for (let ch = 0; ch < targetChannels; ch++) {
    const srcChData = audioDataBuf.channels[Math.min(ch, audioDataBuf.channels.length - 1)];
    const buf = new Float32Array(totalFrames);
    for (let f = 0; f < totalFrames; f++) {
      const srcIdx = startSample + f;
      buf[f] = srcIdx < srcChData.length ? srcChData[srcIdx] : 0;
    }
    origChannels.push(buf);
  }

  if (audioDspOptions && (audioDspOptions.enableHighpass || audioDspOptions.enableNormalize)) {
    applyCutAudioDsp(origChannels, sampleRate, audioDspOptions);
  }

  const chunkSize = 1024;
  let runningUs = timelineOffsetUs;
  let offset = 0;

  while (offset < totalFrames) {
    throwIfAborted(signal);
    const takeFrames = Math.min(chunkSize, totalFrames - offset);
    const planar = new Float32Array(takeFrames * targetChannels);

    for (let ch = 0; ch < targetChannels; ch++) {
      const srcBuf = origChannels[ch];
      const dest = planar.subarray(ch * takeFrames, (ch + 1) * takeFrames);

      for (let f = 0; f < takeFrames; f++) {
        const globalCutIdx = offset + f;
        const gIdx = cutStartGlobalSample + globalCutIdx;
        let orig = srcBuf[globalCutIdx] * originalVolume;

        if (fadeFrames > 0) {
          if (globalCutIdx < fadeFrames) {
            orig *= 0.5 * (1 - Math.cos((Math.PI * globalCutIdx) / fadeFrames));
          } else if (globalCutIdx >= totalFrames - fadeFrames) {
            const rem = totalFrames - 1 - globalCutIdx;
            orig *= 0.5 * (1 - Math.cos((Math.PI * rem) / fadeFrames));
          }
        }
        orig *= getGlobalAudioFadeFactor(gIdx, totalExpectedAudioSamples, sampleRate, fadeEnabled);

        if (bgmData && bgmVolume > 0) {
          const bgmVal = sampleBgmAt(bgmData, ch, gIdx, totalExpectedAudioSamples) * bgmVolume;
          dest[f] = softClip(orig + bgmVal);
        } else {
          dest[f] = softClip(orig);
        }
      }
    }

    const outData = new window.AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: takeFrames,
      numberOfChannels: targetChannels,
      timestamp: runningUs,
      data: planar,
    });

    while (audioEncoder.encodeQueueSize > 20) {
      await sleep(5);
    }
    audioEncoder.encode(outData);
    outData.close();

    offset += takeFrames;
    runningUs += Math.round((takeFrames / sampleRate) * 1_000_000);
  }
  return true;
}

/**
 * 원본 오디오가 없거나 배속(타임랩스) 컷에 대해 BGM 단독(또는 무음) 오디오 프레임 생성 및 AAC 인코딩
 */
async function processBgmOnlyCut({
  bgmData,
  bgmVolume,
  targetDurationUs,
  timelineOffsetUs,
  totalExpectedAudioSamples,
  audioEncoder,
  targetSampleRate,
  targetChannels,
  signal,
}) {
  if (!audioEncoder) return;

  const sampleRate = targetSampleRate;
  const totalFrames = Math.max(1, Math.round((targetDurationUs / 1_000_000) * sampleRate));
  const chunkSize = 1024;
  const cutStartGlobalSample = Math.round((timelineOffsetUs / 1_000_000) * sampleRate);
  const useBgm = Boolean(bgmData && bgmVolume > 0);

  let runningUs = timelineOffsetUs;
  let offset = 0;

  while (offset < totalFrames) {
    throwIfAborted(signal);
    const takeFrames = Math.min(chunkSize, totalFrames - offset);
    const planar = new Float32Array(takeFrames * targetChannels);

    if (useBgm) {
      for (let ch = 0; ch < targetChannels; ch++) {
        const dest = planar.subarray(ch * takeFrames, (ch + 1) * takeFrames);
        for (let f = 0; f < takeFrames; f++) {
          const gIdx = cutStartGlobalSample + offset + f;
          dest[f] = softClip(sampleBgmAt(bgmData, ch, gIdx, totalExpectedAudioSamples) * bgmVolume);
        }
      }
    }

    const outData = new window.AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: takeFrames,
      numberOfChannels: targetChannels,
      timestamp: runningUs,
      data: planar,
    });

    while (audioEncoder.encodeQueueSize > 20) {
      await sleep(5);
    }
    audioEncoder.encode(outData);
    outData.close();

    offset += takeFrames;
    runningUs += Math.round((takeFrames / sampleRate) * 1_000_000);
  }
}

/**
 * 비압축 LPCM 바이트(twos/sowt/in24/fl32)를 WebCodecs AudioData(f32-planar)로 직접 변환
 */
function decodePcmChunkToAudioData(bytes, pcmType, bitsPerSample, sampleRate, channels, timestampUs) {
  const bytesPerSample = Math.max(2, Math.floor(bitsPerSample / 8));
  const frameBytes = bytesPerSample * channels;
  const numFrames = Math.floor(bytes.byteLength / frameBytes);
  if (numFrames <= 0) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const planar = new Float32Array(numFrames * channels);
  const isBigEndian = pcmType === 'twos' || pcmType === 'lpcm';

  for (let f = 0; f < numFrames; f++) {
    const base = f * frameBytes;
    for (let ch = 0; ch < channels; ch++) {
      const off = base + ch * bytesPerSample;
      let val = 0;
      if (pcmType === 'fl32' && bytesPerSample === 4) {
        val = view.getFloat32(off, true);
      } else if (bytesPerSample === 3) {
        // 24-bit signed PCM
        const b0 = bytes[off];
        const b1 = bytes[off + 1];
        const b2 = bytes[off + 2];
        let raw = isBigEndian ? (b0 << 16) | (b1 << 8) | b2 : b0 | (b1 << 8) | (b2 << 16);
        if (raw & 0x800000) raw |= 0xff000000;
        val = raw / 8388608;
      } else {
        // 16-bit signed PCM (twos = BE, sowt = LE)
        val = view.getInt16(off, !isBigEndian) / 32768;
      }
      planar[ch * numFrames + f] = val;
    }
  }

  return new window.AudioData({
    format: 'f32-planar',
    sampleRate,
    numberOfFrames: numFrames,
    numberOfChannels: channels,
    timestamp: timestampUs,
    data: planar,
  });
}

/**
 * 오디오 샘플들을 2MB 이하의 근접 바이트 그룹으로 묶어 분할 file.slice() 읽기
 * (고비트레이트 비디오와 인터리브된 MP4에서도 12MB 제한 없이 100% 읽기 가능)
 */
async function readAudioSamplesBatched(file, targetSamples, signal, onSample) {
  const MAX_BATCH_BYTES = 2 * 1024 * 1024;
  let i = 0;
  while (i < targetSamples.length) {
    throwIfAborted(signal);
    let batchEnd = i;
    let minOff = targetSamples[i].offset;
    let maxOff = targetSamples[i].offset + targetSamples[i].size;

    while (batchEnd + 1 < targetSamples.length) {
      const next = targetSamples[batchEnd + 1];
      const nextMin = Math.min(minOff, next.offset);
      const nextMax = Math.max(maxOff, next.offset + next.size);
      if (nextMax - nextMin > MAX_BATCH_BYTES) break;
      minOff = nextMin;
      maxOff = nextMax;
      batchEnd++;
    }

    const sliceBytes = new Uint8Array(await file.slice(minOff, maxOff).arrayBuffer());
    for (let k = i; k <= batchEnd; k++) {
      const s = targetSamples[k];
      const rel = s.offset - minOff;
      onSample(s, sliceBytes.subarray(rel, rel + s.size));
    }
    i = batchEnd + 1;
  }
}

/**
 * MP4 고속 경로: 컷 1개의 오디오 구간을 비디오 실제 시작점과 길이에 맞춰 정밀 트리밍 + BGM 믹싱 → AAC 인코딩
 */
async function processAudioCutFast({
  media,
  cut,
  actualStartSec,
  targetDurationUs,
  timelineOffsetUs,
  totalExpectedAudioSamples,
  bgmData,
  originalVolume = 1,
  bgmVolume = 0.35,
  audioDspOptions = null,
  fadeEnabled = true,
  audioEncoder,
  targetSampleRate,
  targetChannels,
  signal,
}) {
  if (!media?.audio || !audioEncoder) return false;

  const { samples, timescale, config, isPcm, pcmType, bitsPerSample } = media.audio;
  const baseCts = samples[0]?.cts || 0;
  const cutStartSec = Number.isFinite(actualStartSec) ? actualStartSec : cut.start;
  const cutDurSec =
    targetDurationUs && targetDurationUs > 0 ? targetDurationUs / 1_000_000 : cut.duration;
  const startTs = baseCts + cutStartSec * timescale;
  const endTs = baseCts + (cutStartSec + cutDurSec + 0.05) * timescale;

  const targetSamples = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.cts + s.duration < startTs) continue;
    if (s.cts > endTs) break;
    targetSamples.push(s);
  }
  if (targetSamples.length === 0) return false;

  const decodedAudio = [];

  if (isPcm) {
    try {
      await readAudioSamplesBatched(media.file, targetSamples, signal, (s, data) => {
        const tsUs = Math.round(((s.cts - baseCts) / timescale) * 1_000_000);
        const ad = decodePcmChunkToAudioData(
          data,
          pcmType,
          bitsPerSample,
          config.sampleRate,
          config.numberOfChannels,
          tsUs
        );
        if (ad) decodedAudio.push(ad);
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      console.warn('LPCM 오디오 읽기 실패:', err);
      while (decodedAudio.length > 0) decodedAudio.pop().close();
      return false;
    }
  } else {
    const decoder = new window.AudioDecoder({
      output: (audioData) => {
        decodedAudio.push(audioData);
      },
      error: (err) => {
        console.warn('AudioDecoder 오류:', err);
      },
    });

    try {
      decoder.configure(config);
      await readAudioSamplesBatched(media.file, targetSamples, signal, (s, data) => {
        decoder.decode(
          new window.EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(((s.cts - baseCts) / timescale) * 1_000_000),
            duration: Math.round((s.duration / timescale) * 1_000_000),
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
      while (decodedAudio.length > 0) decodedAudio.pop().close();
      if (err.name === 'AbortError') throw err;
      console.warn('AudioDecoder 처리 실패:', err);
      return false;
    }
  }

  if (decodedAudio.length === 0) return false;

  // 다중 영상 간 샘플레이트 불일치 시 AudioEncoder 오류 방지를 위해 WebAudio 리샘플 폴백으로 위임
  if (decodedAudio[0].sampleRate && decodedAudio[0].sampleRate !== targetSampleRate) {
    console.info(
      `[MP4] 오디오 샘플레이트 불일치(${decodedAudio[0].sampleRate}Hz != ${targetSampleRate}Hz) → WebAudio 리샘플 폴백`
    );
    while (decodedAudio.length > 0) decodedAudio.pop().close();
    return false;
  }

  // 비디오 컷 길이(targetDurationUs)에 정확히 맞춰 샘플 단위 수집 → DSP(하이패스+자동 음량정규화) → 페이드/BGM 믹싱
  const sampleRate = decodedAudio[0].sampleRate || targetSampleRate;
  const targetTotalFrames = Math.max(1, Math.round(cutDurSec * sampleRate));
  const decodedTotalFrames = decodedAudio.reduce((sum, ad) => sum + ad.numberOfFrames, 0);
  const actualTotalFrames = Math.min(decodedTotalFrames, targetTotalFrames);
  const fadeFrames = Math.min(Math.floor(sampleRate * 0.025), Math.floor(actualTotalFrames / 4));

  const origChannels = Array.from({ length: targetChannels }, () => new Float32Array(actualTotalFrames));
  let copiedFrames = 0;

  for (const ad of decodedAudio) {
    try {
      const remaining = actualTotalFrames - copiedFrames;
      if (remaining <= 0) continue;

      const srcFrames = ad.numberOfFrames;
      const takeFrames = Math.min(srcFrames, remaining);
      const srcCh = ad.numberOfChannels;

      for (let ch = 0; ch < targetChannels; ch++) {
        const readCh = Math.min(ch, srcCh - 1);
        const fullCh = new Float32Array(srcFrames);
        try {
          ad.copyTo(fullCh, { planeIndex: readCh, format: 'f32-planar' });
        } catch {
          const interleaved = new Float32Array(srcFrames * srcCh);
          ad.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
          for (let f = 0; f < srcFrames; f++) {
            fullCh[f] = interleaved[f * srcCh + readCh];
          }
        }
        origChannels[ch].set(fullCh.subarray(0, takeFrames), copiedFrames);
      }

      copiedFrames += takeFrames;
    } finally {
      ad.close();
    }
  }

  if (audioDspOptions && (audioDspOptions.enableHighpass || audioDspOptions.enableNormalize)) {
    applyCutAudioDsp(origChannels, sampleRate, audioDspOptions);
  }

  const cutStartGlobalSample = Math.round((timelineOffsetUs / 1_000_000) * sampleRate);
  const chunkSize = 1024;
  let runningUs = timelineOffsetUs;
  let offset = 0;

  while (offset < actualTotalFrames) {
    throwIfAborted(signal);
    const takeFrames = Math.min(chunkSize, actualTotalFrames - offset);
    const planar = new Float32Array(takeFrames * targetChannels);

    for (let ch = 0; ch < targetChannels; ch++) {
      const srcBuf = origChannels[ch];
      const dest = planar.subarray(ch * takeFrames, (ch + 1) * takeFrames);

      for (let f = 0; f < takeFrames; f++) {
        const globalCutIdx = offset + f;
        const gIdx = cutStartGlobalSample + globalCutIdx;
        let orig = srcBuf[globalCutIdx] * originalVolume;

        if (fadeFrames > 0) {
          if (globalCutIdx < fadeFrames) {
            orig *= 0.5 * (1 - Math.cos((Math.PI * globalCutIdx) / fadeFrames));
          } else if (globalCutIdx >= actualTotalFrames - fadeFrames) {
            const rem = actualTotalFrames - 1 - globalCutIdx;
            orig *= 0.5 * (1 - Math.cos((Math.PI * rem) / fadeFrames));
          }
        }
        orig *= getGlobalAudioFadeFactor(gIdx, totalExpectedAudioSamples, sampleRate, fadeEnabled);

        if (bgmData && bgmVolume > 0) {
          const bgmVal = sampleBgmAt(bgmData, ch, gIdx, totalExpectedAudioSamples) * bgmVolume;
          dest[f] = softClip(orig + bgmVal);
        } else {
          dest[f] = softClip(orig);
        }
      }
    }

    const outData = new window.AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: takeFrames,
      numberOfChannels: targetChannels,
      timestamp: runningUs,
      data: planar,
    });

    while (audioEncoder.encodeQueueSize > 20) {
      await sleep(5);
    }
    audioEncoder.encode(outData);
    outData.close();

    offset += takeFrames;
    runningUs += Math.round((takeFrames / sampleRate) * 1_000_000);
  }
  return true;
}

/**
 * 폴백 경로 (호환 모드): <video> 시크 기반 프레임 캡처 → VideoEncoder
 * 반환값: { durationUs, encodedCount }
 */
async function processVideoCutFallback({
  cut,
  timelineOffsetUs,
  totalTimelineSec,
  aspectMode = '16:9',
  titleOptions = null,
  logoImg = null,
  logoOptions = null,
  fadeEnabled = true,
  canvas,
  ctx,
  videoEncoder,
  faceEngine,
  faceBlurEnabled,
  faceOptions,
  fps = DEFAULT_FPS,
  frameDurationUs = Math.round(1_000_000 / fps),
  signal,
  onFrameProgress,
}) {
  const speed = Math.max(1, Number(cut.speed) || 1);
  const effectiveDuration = cut.duration / speed;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = cut.url;

  await new Promise((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error('폴백 비디오 로드 실패'));
  });

  const totalFrames = Math.max(1, Math.round(effectiveDuration * fps));
  let encodedCount = 0;

  try {
    for (let f = 0; f < totalFrames; f++) {
      throwIfAborted(signal);
      const t = Math.min(cut.end, cut.start + (f / fps) * speed);

      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        const onSeeked = () => {
          clearTimeout(timer);
          resolve();
        };
        video.addEventListener('seeked', onSeeked, { once: true });
        video.currentTime = t;
      });

      const contentRect = drawFrameForAspect(
        ctx,
        video,
        video.videoWidth || canvas.width,
        video.videoHeight || canvas.height,
        canvas.width,
        canvas.height,
        aspectMode
      );

      if (faceBlurEnabled && faceEngine?.ready) {
        faceEngine.applyPrivacyOnCanvas(
          ctx,
          faceOptions,
          (f * frameDurationUs) / 1000,
          contentRect
        );
      }

      if (cut.manualBlurs?.length) {
        drawManualBlurs(ctx, cut.manualBlurs, faceOptions);
      }

      const outTs = timelineOffsetUs + f * frameDurationUs;
      const globalSec = outTs / 1_000_000;
      if (titleOptions || cut.subtitle) {
        drawTitleOverlay(ctx, globalSec, totalTimelineSec, {
          ...(titleOptions || {}),
          cutSubtitle: cut.subtitle || '',
          cutElapsedSec: (f * frameDurationUs) / 1_000_000,
          cutDurationSec: effectiveDuration,
          subtitleFade: true,
        });
      }
      if (logoImg) {
        drawLogoWatermark(ctx, logoImg, { ...logoOptions, aspectMode });
      }
      if (fadeEnabled) {
        drawVideoFade(ctx, globalSec, totalTimelineSec, { enabled: true });
      }

      while (videoEncoder.encodeQueueSize > 12) {
        throwIfAborted(signal);
        await sleep(10);
      }

      const outFrame = new window.VideoFrame(canvas, {
        timestamp: outTs,
        duration: frameDurationUs,
      });
      videoEncoder.encode(outFrame, { keyFrame: f === 0 || f % 60 === 0 });
      outFrame.close();
      encodedCount++;
      onFrameProgress?.((f + 1) / totalFrames);
    }
  } finally {
    video.removeAttribute('src');
    video.load();
  }

  return {
    durationUs: encodedCount * frameDurationUs,
    encodedCount,
  };
}

async function selectVideoEncoderConfig(outW, outH, hardwareAcceleration, fps, qualityPreset) {
  const is1080Plus = Math.min(outW, outH) >= 1080;

  // H.265 (HEVC) 우선 시도 옵션 — MP4 패키징용 format: 'hevc' 명시 필수
  if (qualityPreset === 'hevc') {
    const hevcCandidates = ['hvc1.1.6.L120.B0', 'hev1.1.6.L120.B0', 'hvc1.1.6.L93.B0'];
    const hevcBitrate = is1080Plus ? 10_000_000 : 5_500_000;
    for (const codec of hevcCandidates) {
      const cfg = {
        codec,
        width: outW,
        height: outH,
        bitrate: hevcBitrate,
        framerate: fps,
        hardwareAcceleration,
        hevc: { format: 'hevc' },
      };
      try {
        const res = await window.VideoEncoder.isConfigSupported(cfg);
        if (res.supported) return { config: cfg, muxerCodec: 'hevc' };
      } catch {
        // try next
      }
    }
  }

  // H.264 (AVC): 고화질은 High Profile 우선, 호환/표준은 Baseline(avc1.420028) 우선 + format: 'avc' 명시
  const avcCandidates =
    qualityPreset === 'h264-high'
      ? ['avc1.640028', 'avc1.4d0028', 'avc1.420028', 'avc1.42001f']
      : ['avc1.420028', 'avc1.4d0028', 'avc1.640028', 'avc1.42001f'];

  const avcBitrate =
    qualityPreset === 'h264-std' || qualityPreset === 'h264-compat'
      ? is1080Plus
        ? 6_000_000
        : 3_500_000
      : is1080Plus
        ? 12_000_000
        : 7_000_000;

  for (const codec of avcCandidates) {
    const cfg = {
      codec,
      width: outW,
      height: outH,
      bitrate: avcBitrate,
      framerate: fps,
      hardwareAcceleration,
      avc: { format: 'avc' },
    };
    try {
      const res = await window.VideoEncoder.isConfigSupported(cfg);
      if (res.supported) return { config: cfg, muxerCodec: 'avc' };
    } catch {
      // try next
    }
  }
  return null;
}

async function runExportPass({
  videos,
  cuts,
  outW,
  outH,
  fps,
  qualityPreset,
  mediaMap,
  fallbackAudioMap,
  enableAudio,
  audioSampleRate,
  audioChannels,
  bgmData,
  originalVolume,
  bgmVolume,
  totalExpectedAudioSamples,
  totalTimelineSec,
  aspectMode = '16:9',
  audioDspOptions = null,
  titleOptions = null,
  logoImg = null,
  logoOptions = null,
  fadeEnabled = true,
  hardwareAcceleration,
  forceFallbackVideo,
  fileHandle = null,
  faceEngine,
  faceBlurEnabled,
  faceOptions,
  signal,
  onProgress,
}) {
  const selected = await selectVideoEncoderConfig(
    outW,
    outH,
    hardwareAcceleration,
    fps,
    qualityPreset
  );
  if (!selected) {
    throw new Error(`비디오 인코더(${hardwareAcceleration})를 초기화할 수 없습니다.`);
  }
  const frameDurationUs = Math.round(1_000_000 / fps);

  let writableStream = null;
  let streamClosed = false;
  let target;
  if (fileHandle) {
    writableStream = await fileHandle.createWritable();
    target = new FileSystemWritableFileStreamTarget(writableStream);
  } else {
    target = new ArrayBufferTarget();
  }

  const muxer = new Muxer({
    target,
    video: {
      codec: selected.muxerCodec,
      width: outW,
      height: outH,
    },
    audio: enableAudio
      ? {
          codec: 'aac',
          numberOfChannels: audioChannels,
          sampleRate: audioSampleRate,
        }
      : undefined,
    fastStart: fileHandle ? false : 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  // 파일별 마지막 컷 인덱스 (폴백 오디오 버퍼 즉시 해제용)
  const lastCutIndexByFile = new Map();
  cuts.forEach((c, idx) => {
    lastCutIndexByFile.set(c.fileIndex, idx);
  });

  let encodeError = null;
  let muxedVideoChunks = 0;
  let receivedVideoDecoderConfig = false;

  const videoEncoder = new window.VideoEncoder({
    output: (chunk, meta) => {
      try {
        if (meta?.decoderConfig) {
          receivedVideoDecoderConfig = true;
        }
        muxedVideoChunks++;
        muxer.addVideoChunk(chunk, meta);
      } catch (err) {
        encodeError = err;
      }
    },
    error: (err) => {
      encodeError = err;
    },
  });
  videoEncoder.configure(selected.config);

  let audioEncoder = null;
  let audioEncodeError = null;
  if (enableAudio) {
    audioEncoder = new window.AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        audioEncodeError = err;
        console.warn('AudioEncoder 오류:', err);
      },
    });
    audioEncoder.configure({
      codec: 'mp4a.40.2',
      sampleRate: audioSampleRate,
      numberOfChannels: audioChannels,
      bitrate: 128_000,
    });
  }

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');

  let timelineOffsetUs = 0;
  let totalEncodedFrames = 0;

  try {
    for (let i = 0; i < cuts.length; i++) {
      throwIfAborted(signal);
      if (encodeError) throw encodeError;

      const cut = cuts[i];
      faceEngine?.resetTracking?.();
      const media = mediaMap.get(cut.fileIndex);
      const basePct = 5 + (i / cuts.length) * 90;
      const stepPct = 90 / cuts.length;

      onProgress?.({
        percent: Math.round(basePct),
        message: `컷 ${i + 1}/${cuts.length} 인코딩 중 (${cut.fileName})...`,
      });

      let cutResult = { durationUs: 0, encodedCount: 0 };

      if (media?.video && !forceFallbackVideo) {
        try {
          cutResult = await processVideoCutFast({
            media,
            cut,
            timelineOffsetUs,
            totalTimelineSec,
            aspectMode,
            titleOptions,
            logoImg,
            logoOptions,
            fadeEnabled,
            canvas,
            ctx,
            videoEncoder,
            faceEngine,
            faceBlurEnabled,
            faceOptions,
            fps,
            frameDurationUs,
            signal,
            onFrameProgress: (p) => {
              onProgress?.({
                percent: Math.round(basePct + p * stepPct * 0.85),
                message: `컷 ${i + 1}/${cuts.length} 고속 인코딩 중...`,
              });
            },
          });
        } catch (err) {
          if (err.name === 'AbortError') throw err;
          console.warn(`컷 #${cut.id} 고속 디코딩 실패, 호환 모드로 전환:`, err);
          cutResult = { durationUs: 0, encodedCount: 0 };
        }
      }

      // 고속 경로에서 0프레임이거나 실패한 경우 즉시 호환 모드(<video> 시크)로 자동 폴백
      if (cutResult.encodedCount === 0) {
        cutResult = await processVideoCutFallback({
          cut,
          timelineOffsetUs,
          totalTimelineSec,
          aspectMode,
          titleOptions,
          logoImg,
          logoOptions,
          fadeEnabled,
          canvas,
          ctx,
          videoEncoder,
          faceEngine,
          faceBlurEnabled,
          faceOptions,
          fps,
          frameDurationUs,
          signal,
          onFrameProgress: (p) => {
            onProgress?.({
              percent: Math.round(basePct + p * stepPct),
              message: `컷 ${i + 1}/${cuts.length} 호환 모드 인코딩 중...`,
            });
          },
        });
      }

      if (enableAudio) {
        const cutSpeed = Math.max(1, Number(cut.speed) || 1);
        const effCutDur = cut.duration / cutSpeed;
        let audioEncoded = false;
        const cutDurUs =
          cutResult.durationUs > 0 ? cutResult.durationUs : Math.round(effCutDur * 1_000_000);

        // 배속(타임랩스) 컷은 원본 변조음 대신 BGM(또는 무음)으로 자연스럽게 채움
        if (cutSpeed > 1) {
          await processBgmOnlyCut({
            bgmData,
            bgmVolume,
            targetDurationUs: cutDurUs,
            timelineOffsetUs,
            totalExpectedAudioSamples,
            audioEncoder,
            targetSampleRate: audioSampleRate,
            targetChannels: audioChannels,
            signal,
          });
          audioEncoded = true;
        }

        if (!audioEncoded && media?.audio) {
          audioEncoded = await processAudioCutFast({
            media,
            cut,
            actualStartSec: cutResult.actualStartSec,
            targetDurationUs: cutDurUs,
            timelineOffsetUs,
            totalExpectedAudioSamples,
            bgmData,
            originalVolume,
            bgmVolume,
            audioDspOptions,
            fadeEnabled,
            audioEncoder,
            targetSampleRate: audioSampleRate,
            targetChannels: audioChannels,
            signal,
          });
        }

        // 고속 오디오 디코딩이 불가/실패한 경우 네이티브 WebAudio 폴백 버퍼 사용
        if (!audioEncoded) {
          let fbBuf = fallbackAudioMap.get(cut.fileIndex);
          if (fbBuf === undefined) {
            fbBuf = await prepareFallbackVideoAudio(
              videos[cut.fileIndex].file,
              audioSampleRate,
              audioChannels
            );
            fallbackAudioMap.set(cut.fileIndex, fbBuf);
          }
          if (fbBuf) {
            audioEncoded = await processAudioCutFromBuffer({
              audioDataBuf: fbBuf,
              cut,
              actualStartSec: cutResult.actualStartSec,
              targetDurationUs: cutDurUs,
              timelineOffsetUs,
              totalExpectedAudioSamples,
              bgmData,
              originalVolume,
              bgmVolume,
              audioDspOptions,
              fadeEnabled,
              audioEncoder,
              targetSampleRate: audioSampleRate,
              targetChannels: audioChannels,
              signal,
            });
          }
        }

        // 본 영상 오디오가 아예 없는 무음 영상이면 BGM 단독(또는 무음) 출력
        if (!audioEncoded) {
          await processBgmOnlyCut({
            bgmData,
            bgmVolume,
            targetDurationUs: cutDurUs,
            timelineOffsetUs,
            totalExpectedAudioSamples,
            audioEncoder,
            targetSampleRate: audioSampleRate,
            targetChannels: audioChannels,
            signal,
          });
        }

        // 해당 파일의 마지막 컷 처리 직후 폴백 오디오 PCM 버퍼 즉시 해제 (메모리 절감)
        if (lastCutIndexByFile.get(cut.fileIndex) === i) {
          fallbackAudioMap.delete(cut.fileIndex);
        }
      }

      totalEncodedFrames += cutResult.encodedCount;
      const fallbackDurUs = Math.round((cut.duration / Math.max(1, Number(cut.speed) || 1)) * 1_000_000);
      timelineOffsetUs += cutResult.durationUs > 0 ? cutResult.durationUs : fallbackDurUs;

      // 조기 검증: 1번째 컷 완료 시점에서 인코더가 decoderConfig를 뱉지 못하면 97%까지 기다리지 않고 즉시 폴백 유도
      if (i === 0 && muxedVideoChunks > 0 && !receivedVideoDecoderConfig) {
        throw new Error(`인코더(${selected.config.codec})가 MP4 메타데이터(decoderConfig)를 출력하지 않았습니다.`);
      }
    }

    onProgress?.({ percent: 97, message: '최종 MP4 파일 패키징 중...' });
    await videoEncoder.flush();
    if (audioEncoder) await audioEncoder.flush();

    // flush 직후 비동기 인코더 오류 및 decoderConfig 수신 여부 검증 (colorSpace null 크래시 원천 차단)
    if (encodeError) throw encodeError;
    if (totalEncodedFrames === 0 || muxedVideoChunks === 0) {
      throw new Error('인코딩된 비디오 프레임이 0개입니다.');
    }
    if (!receivedVideoDecoderConfig) {
      throw new Error(`인코더(${selected.config.codec})가 MP4 메타데이터(decoderConfig)를 출력하지 않았습니다.`);
    }

    const hasBgmApplied = Boolean(bgmData && bgmVolume > 0);
    const audioSuffix = audioEncodeError
      ? ' · 오디오 인코딩 경고'
      : hasBgmApplied
        ? ' · BGM 포함'
        : '';

    muxer.finalize();
    if (writableStream) {
      await writableStream.close();
      streamClosed = true;
      let sizeText = '';
      try {
        const savedFile = await fileHandle.getFile();
        sizeText = ` (${(savedFile.size / (1024 * 1024)).toFixed(1)} MB)`;
      } catch {
        // ignore
      }
      onProgress?.({ percent: 100, message: `디스크 저장 완료!${sizeText}${audioSuffix}` });
      return { blob: null, savedToDisk: true, fileName: fileHandle.name };
    }
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    onProgress?.({
      percent: 100,
      message: `완료! (${(blob.size / (1024 * 1024)).toFixed(1)} MB)${audioSuffix}`,
    });
    return { blob, savedToDisk: false };
  } finally {
    if (writableStream && !streamClosed) {
      await writableStream.abort().catch(() => {});
    }
    try {
      videoEncoder.close();
    } catch {
      // ignore
    }
    try {
      audioEncoder?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * 전체 컷 리스트를 단일 MP4(H.264 + AAC) Blob으로 로컬 내보내기
 */
export async function exportCutsToMp4({
  videos,
  cuts,
  resolution = '1080p',
  aspectMode = '16:9',
  fps = DEFAULT_FPS,
  qualityPreset = 'h264-high',
  fileHandle = null,
  faceEngine,
  faceBlurEnabled,
  faceOptions,
  bgmFile = null,
  originalVolume = 1,
  bgmVolume = 0.35,
  audioDspOptions = { enableHighpass: true, enableNormalize: true },
  titleOptions = null,
  logoImg = null,
  logoOptions = null,
  fadeEnabled = true,
  signal,
  onProgress,
}) {
  if (typeof window.VideoEncoder === 'undefined') {
    throw new Error('이 브라우저는 WebCodecs(VideoEncoder)를 지원하지 않습니다. 데스크톱 Chrome/Edge를 사용해 주세요.');
  }
  if (!cuts || cuts.length === 0) {
    throw new Error('내보낼 컷이 없습니다.');
  }

  // 출력 해상도 결정 (짝수 보장)
  const { width: outW, height: outH } = computeOutputDimensions(
    videos,
    cuts,
    resolution,
    aspectMode
  );

  onProgress?.({ percent: 2, message: 'MP4 트랙 인덱스 분석 중...' });

  const usedFileIndices = [...new Set(cuts.map((c) => c.fileIndex))];
  const mediaMap = new Map();
  const fallbackAudioMap = new Map();
  let audioSampleRate = 48000;
  let audioChannels = 2;
  let hasAnyAudio = false;

  for (const idx of usedFileIndices) {
    throwIfAborted(signal);
    const parsed = await parseMp4FileIndex(videos[idx].file);
    if (parsed) {
      mediaMap.set(idx, parsed);
      if (parsed.audio && !hasAnyAudio) {
        hasAnyAudio = true;
        audioSampleRate = parsed.audio.config.sampleRate || 48000;
        audioChannels = Math.min(2, parsed.audio.config.numberOfChannels || 2);
      }
    }
    // 오디오 존재 여부 확인이 아직 필요할 때만 폴백 버퍼를 선제 추출 (나머지는 컷 처리 시 지연 로드 후 즉시 해제)
    if (!parsed?.audio && !hasAnyAudio && !bgmFile) {
      onProgress?.({
        percent: 3,
        message: `본 영상 오디오 호환 추출 중 (${videos[idx].file.name})...`,
      });
      const fbBuf = await prepareFallbackVideoAudio(
        videos[idx].file,
        audioSampleRate,
        audioChannels
      );
      fallbackAudioMap.set(idx, fbBuf);
      if (fbBuf) {
        hasAnyAudio = true;
      }
    }
  }

  let enableAudio = false;
  if ((hasAnyAudio || bgmFile) && typeof window.AudioEncoder !== 'undefined') {
    try {
      const aCheck = await window.AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        sampleRate: audioSampleRate,
        numberOfChannels: audioChannels,
        bitrate: 128_000,
      });
      enableAudio = aCheck.supported;
    } catch {
      enableAudio = false;
    }
  }

  const totalExpectedSec = cuts.reduce(
    (sum, c) => sum + c.duration / Math.max(1, Number(c.speed) || 1),
    0
  );
  const totalExpectedAudioSamples = Math.round(totalExpectedSec * audioSampleRate);

  if (bgmFile && !enableAudio) {
    throw new Error('브라우저 AAC 오디오 인코더를 사용할 수 없어 BGM을 포함할 수 없습니다.');
  }

  let bgmData = null;
  if (enableAudio && bgmFile) {
    onProgress?.({ percent: 4, message: 'BGM 오디오 디코딩 및 리샘플링 중...' });
    try {
      bgmData = await prepareBgmData(
        bgmFile,
        audioSampleRate,
        audioChannels,
        totalExpectedSec + 4,
        true
      );
    } catch (err) {
      console.error('BGM 디코딩 실패:', err);
      throw new Error(
        `BGM 디코딩 실패 (${bgmFile.name}): ${err.message || '지원되지 않는 오디오 형식'}. 다른 MP3/WAV 파일을 선택하거나 BGM을 제거한 뒤 다시 시도해 주세요.`
      );
    }
  }

  const baseParams = {
    videos,
    cuts,
    outW,
    outH,
    fps,
    qualityPreset,
    mediaMap,
    fallbackAudioMap,
    enableAudio,
    audioSampleRate,
    audioChannels,
    bgmData,
    originalVolume,
    bgmVolume,
    totalExpectedAudioSamples,
    totalTimelineSec: totalExpectedSec,
    aspectMode,
    audioDspOptions: {
      ...audioDspOptions,
      hasBgm: Boolean(bgmData && bgmVolume > 0),
    },
    titleOptions,
    logoImg,
    logoOptions,
    fadeEnabled,
    fileHandle,
    faceEngine,
    faceBlurEnabled,
    faceOptions,
    signal,
    onProgress,
  };

  // 1차: 선택한 코덱·GPU 하드웨어 가속 우선 시도 → 실패 시 호환 H.264 소프트웨어 인코더로 자동 재시도
  try {
    try {
      return await runExportPass({
        ...baseParams,
        hardwareAcceleration: 'prefer-hardware',
        forceFallbackVideo: false,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      console.warn('1차 인코딩 실패, 호환 H.264 소프트웨어 인코더로 자동 재시도:', err);
      onProgress?.({
        percent: 5,
        message: '코덱 호환성 문제 감지 — H.264 안전 모드로 자동 재시도 중...',
      });
      return await runExportPass({
        ...baseParams,
        qualityPreset: 'h264-compat',
        hardwareAcceleration: 'prefer-software',
        forceFallbackVideo: false,
      });
    }
  } finally {
    fallbackAudioMap.clear();
  }
}
