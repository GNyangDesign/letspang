/**
 * 울트라 러프 컷 - MediaPipe FaceDetector (full_range) + 분할 확대 검출
 * + 부드러운 타원 블러 / 모자이크 자동 가림 엔진
 */
import { FaceDetector, FilesetResolver } from '@mediapipe/tasks-vision';

const WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm';
const FULL_RANGE_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite';
const SHORT_RANGE_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

/**
 * 캔버스에 비율을 유지하며(contain/letterbox) 소스 프레임 그리기
 * 그린 영역의 위치/크기({ x, y, width, height })를 반환
 */
export function drawContain(ctx, source, srcW, srcH, dstW, dstH) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, dstW, dstH);
  const safeSrcW = Math.max(1, srcW || dstW);
  const safeSrcH = Math.max(1, srcH || dstH);
  const scale = Math.min(dstW / safeSrcW, dstH / safeSrcH);
  const width = Math.round(safeSrcW * scale);
  const height = Math.round(safeSrcH * scale);
  const x = Math.round((dstW - width) / 2);
  const y = Math.round((dstH - height) / 2);
  ctx.drawImage(source, x, y, width, height);
  return { x, y, width, height };
}

function computeIoU(a, b) {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return interArea / Math.max(1, areaA + areaB - interArea);
}

function applyNms(boxes, iouThreshold = 0.35) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of sorted) {
    let suppressed = false;
    for (const k of kept) {
      if (computeIoU(box, k) >= iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(box);
  }
  return kept;
}

export class FacePrivacyEngine {
  constructor() {
    this.detector = null;
    this.ready = false;
    this.loading = false;
    this.lastVideoTime = -1;
    this.lastTileScan = null;
    this.lastMinConfidence = null;
    this.lastExportFrameTimeMs = null;
    this.trackedFaces = [];

    this._tileCanvas = null;
    this._tileCtx = null;
    this._fxCanvas = null;
    this._fxCtx = null;
    this._tmpCanvas = null;
    this._tmpCtx = null;
  }

  _ensureCanvas(keyCanvas, keyCtx, width, height) {
    if (!this[keyCanvas]) {
      const c = document.createElement('canvas');
      this[keyCanvas] = c;
      this[keyCtx] = c.getContext('2d');
    }
    const canvas = this[keyCanvas];
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    return { canvas, ctx: this[keyCtx] };
  }

  async init(onStatus) {
    if (this.ready || this.loading) return;
    this.loading = true;
    try {
      onStatus?.('얼굴 검출 WASM/AI 모델 로드 중 (CDN)...');
      const vision = await FilesetResolver.forVisionTasks(WASM_CDN);

      const candidates = [
        {
          model: FULL_RANGE_MODEL_CDN,
          delegate: 'GPU',
          label: '원거리 풀레인지 · GPU 가속',
        },
        {
          model: SHORT_RANGE_MODEL_CDN,
          delegate: 'GPU',
          label: '근거리 모델 폴백 · GPU 가속',
        },
        {
          model: FULL_RANGE_MODEL_CDN,
          delegate: 'CPU',
          label: '원거리 풀레인지 · CPU 모드',
        },
      ];

      let lastErr = null;
      for (const c of candidates) {
        try {
          this.detector = await FaceDetector.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: c.model,
              delegate: c.delegate,
            },
            runningMode: 'IMAGE',
            minDetectionConfidence: 0.4,
            minSuppressionThreshold: 0.3,
          });
          this.ready = true;
          onStatus?.(`얼굴 검출 모델 준비 완료 (${c.label})`);
          return;
        } catch (err) {
          lastErr = err;
          console.warn(`FaceDetector 초기화 실패(${c.label}):`, err);
        }
      }

      throw lastErr || new Error('사용 가능한 얼굴 검출 모델을 찾지 못했습니다.');
    } catch (err) {
      console.error(err);
      onStatus?.(`얼굴 모델 로드 실패: ${err.message}`);
    } finally {
      this.loading = false;
    }
  }

  /**
   * 컷 전환/시크 시 호출해 이전 컷의 가림 잔상이 남지 않도록 추적 상태 초기화
   */
  resetTracking() {
    this.trackedFaces = [];
    this.lastVideoTime = -1;
    this.lastExportFrameTimeMs = null;
    this.lastTileScan = null;
    this.lastMinConfidence = null;
  }

  /**
   * 일시정지 상태에서 검출 옵션 변경 시 현재 프레임 재검출 유도
   */
  invalidateCache() {
    this.lastVideoTime = -1;
  }

  /**
   * 바운딩 박스 종횡비 + 6개 얼굴 키포인트(양눈·코·입) 기하 배치 검증
   */
  _isValidFaceGeometry(bb, keypoints, inputW, inputH) {
    const ratio = bb.width / Math.max(1, bb.height);
    if (ratio < 0.6 || ratio > 1.6) return false;

    if (!keypoints || keypoints.length < 4) return true;
    const re = keypoints[0];
    const le = keypoints[1];
    const nose = keypoints[2];
    const mouth = keypoints[3];
    if (!re || !le || !nose || !mouth) return true;

    const bw = Math.max(1, bb.width);
    const bh = Math.max(1, bb.height);
    for (const kp of [re, le, nose, mouth]) {
      const rx = (kp.x * inputW - bb.originX) / bw;
      const ry = (kp.y * inputH - bb.originY) / bh;
      if (rx < -0.25 || rx > 1.25 || ry < -0.25 || ry > 1.25) return false;
    }

    const eyeDist = Math.hypot((le.x - re.x) * inputW, (le.y - re.y) * inputH) / bw;
    if (eyeDist < 0.1 || eyeDist > 0.88) return false;

    const eyeMidY = ((re.y + le.y) / 2) * inputH;
    const noseY = nose.y * inputH;
    const mouthY = mouth.y * inputH;

    if (mouthY - eyeMidY < bh * 0.08) return false;
    if (noseY < eyeMidY - bh * 0.15 || noseY > mouthY + bh * 0.15) return false;

    return true;
  }

  _collectMappedBoxes(
    result,
    inputW,
    inputH,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
    outBoxes,
    filterOpts = {}
  ) {
    const detections = result?.detections;
    if (!detections || detections.length === 0) return;

    const { minScore = 0.55, minFacePx = 18, maxFacePx = Infinity } = filterOpts;

    for (const det of detections) {
      const bb = det.boundingBox;
      if (!bb) continue;

      const score = det.categories?.[0]?.score ?? 0.5;
      if (score < minScore) continue;

      if (!this._isValidFaceGeometry(bb, det.keypoints, inputW, inputH)) continue;

      const x1 = offsetX + bb.originX * scaleX;
      const y1 = offsetY + bb.originY * scaleY;
      const w = bb.width * scaleX;
      const h = bb.height * scaleY;

      if (Math.min(w, h) < minFacePx || Math.max(w, h) > maxFacePx) continue;

      outBoxes.push({ x1, y1, x2: x1 + w, y2: y1 + h, score });
    }
  }

  /**
   * 전체 프레임 검출 + 선택적 겹침 2분할 타일 확대 검출 후 NMS 병합
   * - source: <video> 또는 <canvas>
   * - srcW/srcH: source 자체 크기
   * - dstRect: 캔버스 내 실제 영상이 그려진 영역({ x, y, width, height })
   * - sourceRegion: 타일 크롭 대상 영역({ sx, sy, sw, sh })
   * - isFullCanvasCoord: source가 이미 dstRect를 포함하는 출력 캔버스인지 여부
   */
  _detectOnSource(
    source,
    srcW,
    srcH,
    dstRect,
    tileScan,
    sourceRegion,
    isFullCanvasCoord,
    minConfidence = 0.55
  ) {
    const rawBoxes = [];
    const shortSide = Math.min(dstRect.width, dstRect.height);
    const minFacePx = Math.max(18, shortSide * 0.028);

    // 1) 전체 프레임 검출
    try {
      const fullResult = this.detector.detect(source);
      const fullFilter = { minScore: minConfidence, minFacePx };
      if (isFullCanvasCoord) {
        this._collectMappedBoxes(fullResult, srcW, srcH, 1, 1, 0, 0, rawBoxes, fullFilter);
      } else {
        this._collectMappedBoxes(
          fullResult,
          srcW,
          srcH,
          dstRect.width / Math.max(1, srcW),
          dstRect.height / Math.max(1, srcH),
          dstRect.x,
          dstRect.y,
          rawBoxes,
          fullFilter
        );
      }
    } catch (err) {
      console.warn('전체 프레임 얼굴 검출 오류:', err);
    }

    // 2) 원거리·광각 대응: 겹침 있는 2분할 타일 확대 재검출 (작은 얼굴만 엄격 임계값으로 보완)
    const { sx, sy, sw, sh } = sourceRegion;
    if (tileScan && sw >= 32 && sh >= 32) {
      const aspect = sw / sh;
      const tiles = [];

      if (aspect > 1.2) {
        const tw = Math.min(sw, Math.round(sw * 0.56));
        tiles.push({ tx: sx, ty: sy, tw, th: sh });
        tiles.push({ tx: sx + sw - tw, ty: sy, tw, th: sh });
      } else if (aspect < 1 / 1.2) {
        const th = Math.min(sh, Math.round(sh * 0.56));
        tiles.push({ tx: sx, ty: sy, tw: sw, th });
        tiles.push({ tx: sx, ty: sy + sh - th, tw: sw, th });
      }

      const maxTileDim = 384;
      const tileFilter = {
        minScore: Math.min(0.85, minConfidence + 0.08),
        minFacePx,
        maxFacePx: shortSide * 0.28,
      };
      for (const t of tiles) {
        const tileScale = Math.min(1, maxTileDim / Math.max(t.tw, t.th));
        const cw = Math.max(64, Math.round(t.tw * tileScale));
        const ch = Math.max(64, Math.round(t.th * tileScale));
        const { canvas: tileCanvas, ctx: tileCtx } = this._ensureCanvas(
          '_tileCanvas',
          '_tileCtx',
          cw,
          ch
        );

        tileCtx.drawImage(source, t.tx, t.ty, t.tw, t.th, 0, 0, cw, ch);

        try {
          const tileResult = this.detector.detect(tileCanvas);
          // 타일 픽셀 → sourceRegion 내 상대 위치 → dstRect 좌표로 매핑
          const dstScaleX = dstRect.width / Math.max(1, sw);
          const dstScaleY = dstRect.height / Math.max(1, sh);
          const mapScaleX = (t.tw / cw) * dstScaleX;
          const mapScaleY = (t.th / ch) * dstScaleY;
          const mapOffX = dstRect.x + (t.tx - sx) * dstScaleX;
          const mapOffY = dstRect.y + (t.ty - sy) * dstScaleY;
          this._collectMappedBoxes(
            tileResult,
            cw,
            ch,
            mapScaleX,
            mapScaleY,
            mapOffX,
            mapOffY,
            rawBoxes,
            tileFilter
          );
        } catch (err) {
          console.warn('타일 얼굴 검출 오류:', err);
        }
      }
    }

    const merged = applyNms(rawBoxes, 0.35);
    return merged.map((b) => {
      const baseW = b.x2 - b.x1;
      const baseH = b.y2 - b.y1;
      return {
        cx: (b.x1 + b.x2) / 2,
        // 이마·눈썹 커버를 위해 중심을 미세하게 상향 보정
        cy: (b.y1 + b.y2) / 2 - baseH * 0.04,
        baseW,
        baseH,
        score: b.score,
      };
    });
  }

  /**
   * 시간축 스무딩(EMA) + 트랙 확정 히스테리시스(1~2프레임 오탐 차단) + 확정 트랙 holdMs 유지
   */
  _updateTrackedFaces(detections, nowMs, holdMs) {
    const HIGH_CONF_IMMEDIATE = 0.72;
    const CONFIRM_HITS = 3;
    const matchedTracks = new Set();
    const alpha = 0.65;

    for (const det of detections) {
      let bestIdx = -1;
      let bestDist = Infinity;

      for (let t = 0; t < this.trackedFaces.length; t++) {
        if (matchedTracks.has(t)) continue;
        const tr = this.trackedFaces[t];
        const dist = Math.hypot(tr.cx - det.cx, tr.cy - det.cy);
        const maxGate = Math.max(tr.baseW, det.baseW, 60) * 1.4;
        if (dist < maxGate && dist < bestDist) {
          bestDist = dist;
          bestIdx = t;
        }
      }

      if (bestIdx >= 0) {
        matchedTracks.add(bestIdx);
        const tr = this.trackedFaces[bestIdx];
        const dt = Math.max(1, nowMs - tr.lastUpdateMs);
        tr.vx = ((det.cx - tr.cx) / dt) * 0.5 + tr.vx * 0.5;
        tr.vy = ((det.cy - tr.cy) / dt) * 0.5 + tr.vy * 0.5;
        tr.cx = tr.cx * (1 - alpha) + det.cx * alpha;
        tr.cy = tr.cy * (1 - alpha) + det.cy * alpha;
        tr.baseW = tr.baseW * (1 - alpha) + det.baseW * alpha;
        tr.baseH = tr.baseH * (1 - alpha) + det.baseH * alpha;
        tr.score = det.score;
        tr.hits = (tr.hits || 1) + 1;
        tr.confirmed = tr.confirmed || det.score >= HIGH_CONF_IMMEDIATE || tr.hits >= CONFIRM_HITS;
        tr.lastSeenMs = nowMs;
        tr.lastUpdateMs = nowMs;
      } else {
        this.trackedFaces.push({
          ...det,
          vx: 0,
          vy: 0,
          hits: 1,
          confirmed: det.score >= HIGH_CONF_IMMEDIATE,
          lastSeenMs: nowMs,
          lastUpdateMs: nowMs,
        });
        matchedTracks.add(this.trackedFaces.length - 1);
      }
    }

    const nextTracks = [];
    for (let t = 0; t < this.trackedFaces.length; t++) {
      const tr = this.trackedFaces[t];
      if (matchedTracks.has(t)) {
        nextTracks.push(tr);
        continue;
      }
      // 미확정 오탐 후보는 즉시 폐기하고, 확정 트랙에만 holdMs 유지 적용
      const elapsed = nowMs - tr.lastSeenMs;
      if (tr.confirmed && holdMs > 0 && elapsed <= holdMs) {
        const dt = Math.min(40, nowMs - tr.lastUpdateMs);
        tr.cx += tr.vx * dt * 0.6;
        tr.cy += tr.vy * dt * 0.6;
        tr.lastUpdateMs = nowMs;
        nextTracks.push(tr);
      }
    }
    this.trackedFaces = nextTracks;
    return this.trackedFaces;
  }

  _drawPrivacyEffects(ctx, faces, options = {}) {
    if (!faces || faces.length === 0) return;

    const { effect = 'blur', strength = 12, scale = 1.3 } = options;
    const canvasW = ctx.canvas.width;
    const canvasH = ctx.canvas.height;

    for (const f of faces) {
      const rx = Math.max(8, (f.baseW * scale) / 2);
      const ry = Math.max(8, (f.baseH * scale * 1.1) / 2);

      const x0 = Math.max(0, Math.floor(f.cx - rx));
      const y0 = Math.max(0, Math.floor(f.cy - ry));
      const x1 = Math.min(canvasW, Math.ceil(f.cx + rx));
      const y1 = Math.min(canvasH, Math.ceil(f.cy + ry));
      const patchW = x1 - x0;
      const patchH = y1 - y0;
      if (patchW < 4 || patchH < 4) continue;

      if (effect === 'mosaic') {
        const blocks = Math.max(4, Math.round(24 - strength));
        const mw = Math.max(2, blocks);
        const mh = Math.max(2, Math.round(blocks * (patchH / patchW)));
        const { canvas: tmpCanvas, ctx: tmpCtx } = this._ensureCanvas(
          '_tmpCanvas',
          '_tmpCtx',
          mw,
          mh
        );
        tmpCtx.imageSmoothingEnabled = true;
        tmpCtx.drawImage(ctx.canvas, x0, y0, patchW, patchH, 0, 0, mw, mh);

        ctx.save();
        ctx.beginPath();
        ctx.ellipse(f.cx, f.cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.clip();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(tmpCanvas, 0, 0, mw, mh, x0, y0, patchW, patchH);
        ctx.restore();
        continue;
      }

      // 부드러운 타원 블러 (경계 페더링으로 이질감 최소화)
      const blurPx = Math.max(4, Math.min(48, Math.round(strength * ((Math.max(rx, ry) * 2) / 140))));
      const pad = Math.min(blurPx, 36);
      const sx0 = Math.max(0, x0 - pad);
      const sy0 = Math.max(0, y0 - pad);
      const sx1 = Math.min(canvasW, x1 + pad);
      const sy1 = Math.min(canvasH, y1 + pad);
      const sw = sx1 - sx0;
      const sh = sy1 - sy0;

      const { canvas: tmpCanvas, ctx: tmpCtx } = this._ensureCanvas(
        '_tmpCanvas',
        '_tmpCtx',
        patchW + pad * 2,
        patchH + pad * 2
      );
      tmpCtx.clearRect(0, 0, tmpCanvas.width, tmpCanvas.height);
      tmpCtx.drawImage(ctx.canvas, sx0, sy0, sw, sh, 0, 0, tmpCanvas.width, tmpCanvas.height);

      const { canvas: fxCanvas, ctx: fxCtx } = this._ensureCanvas(
        '_fxCanvas',
        '_fxCtx',
        patchW,
        patchH
      );
      fxCtx.save();
      fxCtx.globalCompositeOperation = 'source-over';
      fxCtx.clearRect(0, 0, patchW, patchH);

      if ('filter' in fxCtx) {
        fxCtx.filter = `blur(${blurPx}px)`;
        fxCtx.drawImage(tmpCanvas, pad, pad, patchW, patchH, 0, 0, patchW, patchH);
        fxCtx.filter = 'none';
      } else {
        // filter 미지원 환경 폴백: 다운스케일 → 업스케일 스무딩
        const dw = Math.max(2, Math.round(patchW / Math.max(2, blurPx * 0.6)));
        const dh = Math.max(2, Math.round(patchH / Math.max(2, blurPx * 0.6)));
        tmpCtx.imageSmoothingEnabled = true;
        tmpCtx.drawImage(ctx.canvas, x0, y0, patchW, patchH, 0, 0, dw, dh);
        fxCtx.imageSmoothingEnabled = true;
        fxCtx.drawImage(tmpCanvas, 0, 0, dw, dh, 0, 0, patchW, patchH);
      }

      // 타원형 방사형 페더링 마스크
      const localCx = f.cx - x0;
      const localCy = f.cy - y0;
      fxCtx.globalCompositeOperation = 'destination-in';
      fxCtx.save();
      fxCtx.translate(localCx, localCy);
      fxCtx.scale(rx, ry);
      const grad = fxCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
      grad.addColorStop(0, 'rgba(0,0,0,1)');
      grad.addColorStop(0.62, 'rgba(0,0,0,0.95)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      fxCtx.fillStyle = grad;
      fxCtx.beginPath();
      fxCtx.arc(0, 0, 1, 0, Math.PI * 2);
      fxCtx.fill();
      fxCtx.restore();
      fxCtx.restore();

      ctx.drawImage(fxCanvas, x0, y0);
    }
  }

  /**
   * 실시간 프리뷰용: <video> 프레임을 비율 유지(레터박스)로 캔버스에 그리고 얼굴 가림 합성
   */
  renderFrame(ctx, video, options = {}) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    const vw = video.videoWidth || w;
    const vh = video.videoHeight || h;

    const rect = drawContain(ctx, video, vw, vh, w, h);

    if (!this.ready || !this.detector) return;
    if (video.readyState < 2) return;

    const tileScan = Boolean(options.tileScan);
    const minConfidence = options.minConfidence ?? 0.55;
    if (
      video.currentTime !== this.lastVideoTime ||
      this.lastTileScan !== tileScan ||
      this.lastMinConfidence !== minConfidence
    ) {
      this.lastVideoTime = video.currentTime;
      this.lastTileScan = tileScan;
      this.lastMinConfidence = minConfidence;
      const detections = this._detectOnSource(
        video,
        vw,
        vh,
        rect,
        tileScan,
        { sx: 0, sy: 0, sw: vw, sh: vh },
        false,
        minConfidence
      );
      this._updateTrackedFaces(detections, performance.now(), options.holdMs ?? 250);
    }

    const visibleFaces = video.paused
      ? this.trackedFaces
      : this.trackedFaces.filter((f) => f.confirmed);
    this._drawPrivacyEffects(ctx, visibleFaces, options);
  }

  /**
   * MP4 내보내기용: 이미 프레임이 그려진 캔버스에서 얼굴을 검출하고 블러/모자이크 합성
   * frameTimeMs: 컷 내 실제 프레임 경과 시간(ms)
   */
  applyPrivacyOnCanvas(ctx, options = {}, frameTimeMs = null, contentRect = null) {
    if (!this.ready || !this.detector) return;

    const cw = ctx.canvas.width;
    const ch = ctx.canvas.height;
    const rect = contentRect || { x: 0, y: 0, width: cw, height: ch };

    let trackNowMs;
    if (Number.isFinite(frameTimeMs)) {
      trackNowMs = frameTimeMs;
      this.lastExportFrameTimeMs = frameTimeMs;
    } else {
      trackNowMs = (this.lastExportFrameTimeMs ?? 0) + 33.33;
      this.lastExportFrameTimeMs = trackNowMs;
    }

    const detections = this._detectOnSource(
      ctx.canvas,
      cw,
      ch,
      rect,
      Boolean(options.tileScan),
      { sx: rect.x, sy: rect.y, sw: rect.width, sh: rect.height },
      true,
      options.minConfidence ?? 0.55
    );
    this._updateTrackedFaces(detections, trackNowMs, options.holdMs ?? 250);
    const confirmedFaces = this.trackedFaces.filter((f) => f.confirmed);
    this._drawPrivacyEffects(ctx, confirmedFaces, options);
  }
}
