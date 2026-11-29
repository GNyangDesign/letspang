/**
 * 울트라 러프 컷 - WebCodecs + mp4box + mp4-muxer 로컬 MP4 내보내기 엔진
 * COOP/COEP 헤더 없이 GPU 하드웨어 가속으로 대용량 MP4 컷 구간만 스트리밍 인코딩
 * - 고속 경로(mp4box + VideoDecoder) 실패/0프레임 시 호환 모드(<video> 시크) 자동 폴백
 * - 하드웨어 인코더 실패 시 소프트웨어 H.264 인코더 자동 재시도
 */
import { createFile as createMP4File, DataStream, Endianness } from 'mp4box';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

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
  let readyInfo = null;
  mp4.onReady = (info) => {
    readyInfo = info;
  };
  mp4.onError = () => {};

  const appendSlice = async (start, end) => {
    const s = Math.max(0, start);
    const e = Math.min(file.size, end);
    if (e <= s) return;
    const buf = await file.slice(s, e).arrayBuffer();
    buf.fileStart = s;
    mp4.appendBuffer(buf);
  };

  try {
    await appendSlice(0, 2 * 1024 * 1024);
    if (!readyInfo && file.size > 2 * 1024 * 1024) {
      for (const tailSize of [6 * 1024 * 1024, 24 * 1024 * 1024]) {
        if (readyInfo) break;
        const start = Math.max(2 * 1024 * 1024, file.size - tailSize);
        await appendSlice(start, file.size);
      }
    }

    if (!readyInfo || !readyInfo.videoTracks?.length) return null;

    const vInfo = readyInfo.videoTracks[0];
    const vTrak = mp4.getTrackById(vInfo.id);
    if (!vTrak?.samples?.length) return null;

    const vConfig = {
      codec: vInfo.codec,
      codedWidth: vInfo.video?.width || vInfo.track_width,
      codedHeight: vInfo.video?.height || vInfo.track_height,
      description: extractVideoDescription(vTrak),
    };
    const vSupport = await window.VideoDecoder.isConfigSupported(vConfig);
    if (!vSupport.supported) return null;

    let audio = null;
    if (readyInfo.audioTracks?.length && typeof window.AudioDecoder !== 'undefined') {
      const aInfo = readyInfo.audioTracks[0];
      const aTrak = mp4.getTrackById(aInfo.id);
      if (aTrak?.samples?.length) {
        const aConfig = {
          codec: aInfo.codec || 'mp4a.40.2',
          sampleRate: aInfo.audio?.sample_rate || 48000,
          numberOfChannels: aInfo.audio?.channel_count || 2,
        };
        const aDesc = extractAudioDescription(aTrak);
        if (aDesc) aConfig.description = aDesc;
        try {
          const aSupport = await window.AudioDecoder.isConfigSupported(aConfig);
          if (aSupport.supported) {
            audio = {
              config: aConfig,
              timescale: aInfo.timescale || aConfig.sampleRate,
              samples: aTrak.samples,
            };
          }
        } catch {
          audio = null;
        }
      }
    }

    return {
      file,
      video: {
        config: vConfig,
        timescale: vInfo.timescale,
        samples: vTrak.samples,
      },
      audio,
    };
  } catch {
    return null;
  }
}

/**
 * 캔버스에 비율을 유지하며(contain/letterbox) 소스 프레임 그리기
 */
function drawContain(ctx, source, srcW, srcH, dstW, dstH) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, dstW, dstH);
  const scale = Math.min(dstW / srcW, dstH / srcH);
  const w = Math.round(srcW * scale);
  const h = Math.round(srcH * scale);
  const x = Math.round((dstW - w) / 2);
  const y = Math.round((dstH - h) / 2);
  ctx.drawImage(source, x, y, w, h);
}

/**
 * MP4 고속 경로: 컷 1개의 비디오 구간만 키프레임부터 부분 디코딩 → 얼굴 합성 → 인코딩
 * 반환값: { durationUs, encodedCount }
 */
async function processVideoCutFast({
  media,
  cut,
  timelineOffsetUs,
  canvas,
  ctx,
  videoEncoder,
  faceEngine,
  faceReplaceEnabled,
  characterImg,
  faceScale,
  faceHoldMs,
  fps = DEFAULT_FPS,
  frameDurationUs = Math.round(1_000_000 / fps),
  signal,
  onFrameProgress,
}) {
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
        // 원본 프레임 타임스탬프를 그대로 유지 (첫 프레임 기준 0부터 시작, 단조 증가 보장)
        let relUs = Math.max(0, frame.timestamp - firstFrameTs);
        if (relUs <= lastOutRelUs) {
          relUs = lastOutRelUs + 1000;
        }
        const durUs = frame.duration && frame.duration > 0 ? frame.duration : lastFrameDurUs;
        lastOutRelUs = relUs;
        lastFrameDurUs = durUs;

        drawContain(
          ctx,
          frame,
          frame.displayWidth || frame.codedWidth,
          frame.displayHeight || frame.codedHeight,
          canvas.width,
          canvas.height
        );

        if (faceReplaceEnabled && faceEngine?.ready) {
          faceEngine.overlayFacesOnCanvas(ctx, characterImg, faceScale, faceHoldMs);
        }

        while (videoEncoder.encodeQueueSize > 12) {
          throwIfAborted(signal);
          await sleep(10);
        }

        const outTs = timelineOffsetUs + relUs;
        const outFrame = new window.VideoFrame(canvas, {
          timestamp: outTs,
          duration: durUs,
        });
        videoEncoder.encode(outFrame, { keyFrame: encodedCount === 0 || encodedCount % 60 === 0 });
        outFrame.close();
        encodedCount++;
        onFrameProgress?.(Math.min(1, relUs / Math.max(1, cutEndUs - cutStartUs)));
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
 * MP4 고속 경로: 컷 1개의 오디오 구간을 비디오 실제 시작점과 길이에 맞춰 정밀 트리밍 → AAC 인코딩
 */
async function processAudioCutFast({
  media,
  cut,
  actualStartSec,
  targetDurationUs,
  timelineOffsetUs,
  audioEncoder,
  targetSampleRate,
  targetChannels,
  signal,
}) {
  if (!media?.audio || !audioEncoder) return;

  const { samples, timescale, config } = media.audio;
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
  if (targetSamples.length === 0) return;

  let minOff = Infinity;
  let maxOff = 0;
  for (const s of targetSamples) {
    if (s.offset < minOff) minOff = s.offset;
    if (s.offset + s.size > maxOff) maxOff = s.offset + s.size;
  }
  if (maxOff <= minOff || maxOff - minOff > 12 * 1024 * 1024) return;

  const sliceBytes = new Uint8Array(await media.file.slice(minOff, maxOff).arrayBuffer());
  const decodedAudio = [];

  const decoder = new window.AudioDecoder({
    output: (audioData) => {
      decodedAudio.push(audioData);
    },
    error: () => {},
  });

  try {
    decoder.configure(config);
    for (const s of targetSamples) {
      throwIfAborted(signal);
      const rel = s.offset - minOff;
      decoder.decode(
        new window.EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round(((s.cts - baseCts) / timescale) * 1_000_000),
          duration: Math.round((s.duration / timescale) * 1_000_000),
          data: sliceBytes.subarray(rel, rel + s.size),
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
    while (decodedAudio.length > 0) decodedAudio.pop().close();
    return;
  }

  if (decodedAudio.length === 0) return;

  // 비디오 컷 길이(targetDurationUs)에 정확히 맞춰 샘플 단위 트리밍 + 25ms 미세 페이드
  const sampleRate = decodedAudio[0].sampleRate || targetSampleRate;
  const targetTotalFrames = Math.max(1, Math.round(cutDurSec * sampleRate));
  const decodedTotalFrames = decodedAudio.reduce((sum, ad) => sum + ad.numberOfFrames, 0);
  const actualTotalFrames = Math.min(decodedTotalFrames, targetTotalFrames);
  const fadeFrames = Math.min(Math.floor(sampleRate * 0.025), Math.floor(actualTotalFrames / 4));

  let runningUs = timelineOffsetUs;
  let processedFrames = 0;

  for (const ad of decodedAudio) {
    try {
      throwIfAborted(signal);
      const remaining = actualTotalFrames - processedFrames;
      if (remaining <= 0) continue;

      const srcFrames = ad.numberOfFrames;
      const takeFrames = Math.min(srcFrames, remaining);
      const srcCh = ad.numberOfChannels;
      const planar = new Float32Array(takeFrames * targetChannels);

      for (let ch = 0; ch < targetChannels; ch++) {
        const readCh = Math.min(ch, srcCh - 1);
        const dest = planar.subarray(ch * takeFrames, (ch + 1) * takeFrames);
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
        dest.set(fullCh.subarray(0, takeFrames));

        if (fadeFrames > 0) {
          for (let f = 0; f < takeFrames; f++) {
            const globalIdx = processedFrames + f;
            if (globalIdx < fadeFrames) {
              const gain = 0.5 * (1 - Math.cos((Math.PI * globalIdx) / fadeFrames));
              dest[f] *= gain;
            } else if (globalIdx >= actualTotalFrames - fadeFrames) {
              const rem = actualTotalFrames - 1 - globalIdx;
              const gain = 0.5 * (1 - Math.cos((Math.PI * rem) / fadeFrames));
              dest[f] *= gain;
            }
          }
        }
      }

      processedFrames += takeFrames;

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

      runningUs += Math.round((takeFrames / sampleRate) * 1_000_000);
    } finally {
      ad.close();
    }
  }
}

/**
 * 폴백 경로 (호환 모드): <video> 시크 기반 프레임 캡처 → VideoEncoder
 * 반환값: { durationUs, encodedCount }
 */
async function processVideoCutFallback({
  cut,
  timelineOffsetUs,
  canvas,
  ctx,
  videoEncoder,
  faceEngine,
  faceReplaceEnabled,
  characterImg,
  faceScale,
  faceHoldMs,
  fps = DEFAULT_FPS,
  frameDurationUs = Math.round(1_000_000 / fps),
  signal,
  onFrameProgress,
}) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = cut.url;

  await new Promise((resolve, reject) => {
    video.onloadeddata = () => resolve();
    video.onerror = () => reject(new Error('폴백 비디오 로드 실패'));
  });

  const totalFrames = Math.max(1, Math.round(cut.duration * fps));
  let encodedCount = 0;

  try {
    for (let f = 0; f < totalFrames; f++) {
      throwIfAborted(signal);
      const t = Math.min(cut.end, cut.start + f / fps);

      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        const onSeeked = () => {
          clearTimeout(timer);
          resolve();
        };
        video.addEventListener('seeked', onSeeked, { once: true });
        video.currentTime = t;
      });

      drawContain(
        ctx,
        video,
        video.videoWidth || canvas.width,
        video.videoHeight || canvas.height,
        canvas.width,
        canvas.height
      );

      if (faceReplaceEnabled && faceEngine?.ready) {
        faceEngine.overlayFacesOnCanvas(ctx, characterImg, faceScale, faceHoldMs);
      }

      while (videoEncoder.encodeQueueSize > 12) {
        throwIfAborted(signal);
        await sleep(10);
      }

      const outFrame = new window.VideoFrame(canvas, {
        timestamp: timelineOffsetUs + f * frameDurationUs,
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
  const is1080Plus = outH >= 1080;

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
    qualityPreset === 'h264-std'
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
  enableAudio,
  audioSampleRate,
  audioChannels,
  hardwareAcceleration,
  forceFallbackVideo,
  faceEngine,
  faceReplaceEnabled,
  characterImg,
  faceScale,
  faceHoldMs,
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

  const target = new ArrayBufferTarget();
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
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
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
  if (enableAudio) {
    audioEncoder = new window.AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: () => {},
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

      if (media && !forceFallbackVideo) {
        try {
          cutResult = await processVideoCutFast({
            media,
            cut,
            timelineOffsetUs,
            canvas,
            ctx,
            videoEncoder,
            faceEngine,
            faceReplaceEnabled,
            characterImg,
            faceScale,
            faceHoldMs,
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
          canvas,
          ctx,
          videoEncoder,
          faceEngine,
          faceReplaceEnabled,
          characterImg,
          faceScale,
          faceHoldMs,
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

      if (enableAudio && media?.audio) {
        await processAudioCutFast({
          media,
          cut,
          actualStartSec: cutResult.actualStartSec,
          targetDurationUs: cutResult.durationUs,
          timelineOffsetUs,
          audioEncoder,
          targetSampleRate: audioSampleRate,
          targetChannels: audioChannels,
          signal,
        });
      }

      totalEncodedFrames += cutResult.encodedCount;
      timelineOffsetUs +=
        cutResult.durationUs > 0 ? cutResult.durationUs : Math.round(cut.duration * 1_000_000);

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

    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    onProgress?.({ percent: 100, message: `완료! (${(blob.size / (1024 * 1024)).toFixed(1)} MB)` });
    return blob;
  } finally {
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
  fps = DEFAULT_FPS,
  qualityPreset = 'h264-high',
  faceEngine,
  faceReplaceEnabled,
  characterImg,
  faceScale,
  faceHoldMs,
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
  const firstVideo = videos[cuts[0].fileIndex] || videos[0];
  let outW = firstVideo?.width || 1920;
  let outH = firstVideo?.height || 1080;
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

  onProgress?.({ percent: 2, message: 'MP4 트랙 인덱스 분석 중...' });

  const usedFileIndices = [...new Set(cuts.map((c) => c.fileIndex))];
  const mediaMap = new Map();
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
  }

  let enableAudio = false;
  if (hasAnyAudio && typeof window.AudioEncoder !== 'undefined') {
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

  const baseParams = {
    videos,
    cuts,
    outW,
    outH,
    fps,
    qualityPreset,
    mediaMap,
    enableAudio,
    audioSampleRate,
    audioChannels,
    faceEngine,
    faceReplaceEnabled,
    characterImg,
    faceScale,
    faceHoldMs,
    signal,
    onProgress,
  };

  // 1차: 선택한 코덱·GPU 하드웨어 가속 우선 시도 → 실패 시 호환 H.264 소프트웨어 인코더로 자동 재시도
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
}
