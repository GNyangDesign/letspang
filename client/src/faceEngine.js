/**
 * 울트라 러프 컷 - 2단 하이브리드 얼굴 가림 엔진
 * 1차: FaceDetector (full_range) + 분할 타일로 후보 넓게 탐색
 * 2차: 애매한 구간 후보만 확대 크롭 후 FaceLandmarker(IMAGE)로 정밀 검증
 * + 부드러운 타원 블러 / 모자이크 자동 가림
 */
import { FaceDetector, FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

const WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm';
const FULL_RANGE_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite';
const SHORT_RANGE_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const LANDMARKER_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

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
    this.verifier = null;
    this.ready = false;
    this.loading = false;
    this.lastVideoTime = -1;
    this.lastTileScan = null;
    this.lastMinConfidence = null;
    this.lastAspectMode = null;
    this.lastExportFrameTimeMs = null;
    this.trackedFaces = [];

    this._tileCanvas = null;
    this._tileCtx = null;
    this._cropCanvas = null;
    this._cropCtx = null;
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
      let detLabel = null;
      for (const c of candidates) {
        try {
          this.detector = await FaceDetector.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: c.model,
              delegate: c.delegate,
            },
            runningMode: 'IMAGE',
            minDetectionConfidence: 0.3,
            minSuppressionThreshold: 0.3,
          });
          detLabel = c.label;
          break;
        } catch (err) {
          lastErr = err;
          console.warn(`FaceDetector 초기화 실패(${c.label}):`, err);
        }
      }

      if (!this.detector) {
        throw lastErr || new Error('사용 가능한 얼굴 검출 모델을 찾지 못했습니다.');
      }

      // 2차 정밀 검증기 (FaceLandmarker, IMAGE 모드) — 실패 시에도 1차 검출기 단독 동작 유지
      onStatus?.('2차 정밀 검증 모델 로드 중 (CDN)...');
      for (const delegate of ['GPU', 'CPU']) {
        try {
          this.verifier = await FaceLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: LANDMARKER_MODEL_CDN,
              delegate,
            },
            runningMode: 'IMAGE',
            numFaces: 1,
            minFaceDetectionConfidence: 0.25,
            minFacePresenceConfidence: 0.25,
            outputFacialTransformationMatrixes: false,
            outputFaceBlendshapes: false,
          });
          break;
        } catch (err) {
          console.warn(`2차 검증 FaceLandmarker 초기화 실패(${delegate}):`, err);
          this.verifier = null;
        }
      }

      this.ready = true;
      onStatus?.(
        `얼굴 검출 모델 준비 완료 (${detLabel}${this.verifier ? ' + 2차 정밀검증' : ''})`
      );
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
    this.lastAspectMode = null;
  }

  /**
   * 일시정지 상태에서 검출 옵션 변경 시 현재 프레임 재검출 유도
   */
  invalidateCache() {
    this.lastVideoTime = -1;
  }

  /**
   * 1차 후보 기하 검증: 극단적 왜곡·상하 반전만 걸러 측면/원거리 얼굴 탈락 방지
   */
  _isValidFaceGeometry(bb, keypoints, _inputW, inputH) {
    const ratio = bb.width / Math.max(1, bb.height);
    if (ratio < 0.5 || ratio > 1.9) return false;

    if (!keypoints || keypoints.length < 4) return true;
    const re = keypoints[0];
    const le = keypoints[1];
    const mouth = keypoints[3];
    if (!re || !le || !mouth) return true;

    const bh = Math.max(1, bb.height);
    const eyeMidY = ((re.y + le.y) / 2) * inputH;
    const mouthY = mouth.y * inputH;
    if (mouthY < eyeMidY - bh * 0.05) return false;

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

    const { minScore = 0.4, minFacePx = 14, maxFacePx = Infinity } = filterOpts;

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
    minConfidence = 0.4
  ) {
    const rawBoxes = [];
    const shortSide = Math.min(dstRect.width, dstRect.height);
    const minFacePx = Math.max(14, shortSide * 0.016);
    // 추적 유지용 이중 임계값: 기존 트랙이 있으면 낮은 신뢰도(0.30)까지 후보 수집 후 기존 트랙 이어붙이기에만 사용
    const collectMinScore =
      this.trackedFaces.length > 0 ? Math.min(minConfidence, 0.3) : minConfidence;

    // 1) 전체 프레임 검출
    try {
      const fullResult = this.detector.detect(source);
      const fullFilter = { minScore: collectMinScore, minFacePx };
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
        minScore: collectMinScore,
        minFacePx,
        maxFacePx: shortSide * 0.42,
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
        x1: b.x1,
        y1: b.y1,
        x2: b.x2,
        y2: b.y2,
        score: b.score,
      };
    });
  }

  /**
   * 2차 확대 크롭 검증: 후보 주변(1.9배)을 256x256으로 확대해 FaceLandmarker로 실제 얼굴 확인
   * 인접 얼굴의 오인 통과를 막기 위해 검출 랜드마크 중심이 크롭 중앙 영역 내에 있어야 통과
   */
  _verifyCandidateCrop(source, srcW, srcH, dstRect, isFullCanvasCoord, cand) {
    if (!this.verifier) return false;

    let srcX1;
    let srcY1;
    let srcBW;
    let srcBH;
    if (isFullCanvasCoord) {
      srcX1 = cand.x1;
      srcY1 = cand.y1;
      srcBW = cand.x2 - cand.x1;
      srcBH = cand.y2 - cand.y1;
    } else {
      const toSrcX = srcW / Math.max(1, dstRect.width);
      const toSrcY = srcH / Math.max(1, dstRect.height);
      srcX1 = (cand.x1 - dstRect.x) * toSrcX;
      srcY1 = (cand.y1 - dstRect.y) * toSrcY;
      srcBW = (cand.x2 - cand.x1) * toSrcX;
      srcBH = (cand.y2 - cand.y1) * toSrcY;
    }

    const srcCx = srcX1 + srcBW / 2;
    const srcCy = srcY1 + srcBH / 2;
    const side = Math.max(srcBW, srcBH) * 1.9;

    const cx0 = Math.max(0, Math.floor(srcCx - side / 2));
    const cy0 = Math.max(0, Math.floor(srcCy - side / 2));
    const cx1 = Math.min(srcW, Math.ceil(srcCx + side / 2));
    const cy1 = Math.min(srcH, Math.ceil(srcCy + side / 2));
    const cropW = cx1 - cx0;
    const cropH = cy1 - cy0;
    if (cropW < 8 || cropH < 8) return false;

    const CROP_SIZE = 256;
    const { canvas: cropCanvas, ctx: cropCtx } = this._ensureCanvas(
      '_cropCanvas',
      '_cropCtx',
      CROP_SIZE,
      CROP_SIZE
    );
    cropCtx.fillStyle = '#000000';
    cropCtx.fillRect(0, 0, CROP_SIZE, CROP_SIZE);

    const scale = Math.min(CROP_SIZE / cropW, CROP_SIZE / cropH);
    const dw = Math.round(cropW * scale);
    const dh = Math.round(cropH * scale);
    const dx = Math.round((CROP_SIZE - dw) / 2);
    const dy = Math.round((CROP_SIZE - dh) / 2);
    cropCtx.drawImage(source, cx0, cy0, cropW, cropH, dx, dy, dw, dh);

    try {
      const res = this.verifier.detect(cropCanvas);
      const landmarksList = res?.faceLandmarks;
      if (!landmarksList || landmarksList.length === 0) return false;

      const centerX = dx + dw / 2;
      const centerY = dy + dh / 2;
      for (const landmarks of landmarksList) {
        let minX = 1;
        let maxX = 0;
        let minY = 1;
        let maxY = 0;
        for (const pt of landmarks) {
          if (pt.x < minX) minX = pt.x;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.y > maxY) maxY = pt.y;
        }
        const lmCxPx = ((minX + maxX) / 2) * CROP_SIZE;
        const lmCyPx = ((minY + maxY) / 2) * CROP_SIZE;
        if (Math.abs(lmCxPx - centerX) <= dw * 0.34 && Math.abs(lmCyPx - centerY) <= dh * 0.34) {
          return true;
        }
      }
      return false;
    } catch (err) {
      console.warn('2차 확대 크롭 검증 오류:', err);
      return false;
    }
  }

  /**
   * 속도 예측 기반 기존 트랙 매칭 (빠른 이동·패닝 시 추적 끊김 방지)
   */
  _findMatchingTrack(target, nowMs, excludedTracks) {
    let bestIdx = -1;
    let bestDist = Infinity;

    for (let t = 0; t < this.trackedFaces.length; t++) {
      if (excludedTracks.has(t)) continue;
      const tr = this.trackedFaces[t];
      const dt = Math.min(120, Math.max(0, nowMs - tr.lastUpdateMs));
      const predCx = tr.cx + tr.vx * dt * 0.5;
      const predCy = tr.cy + tr.vy * dt * 0.5;
      const dist = Math.hypot(predCx - target.cx, predCy - target.cy);
      const maxGate = Math.max(tr.baseW, target.baseW, 75) * 1.8;
      if (dist < maxGate && dist < bestDist) {
        bestDist = dist;
        bestIdx = t;
      }
    }

    return bestIdx;
  }

  /**
   * 1차 후보 필터링 및 2차 정밀 검증
   * - 기존 추적 트랙 매칭: 강제 재검증 제거 + 낮은 신뢰도(0.30)까지 계속 유지(컷 내 깜빡임 원천 차단)
   * - 신규 후보: 민감도 임계값(minConfidence) 이상만 허용, 고신뢰(>= 0.72) 즉시 통과, 애매한 구간은 2차 확대 크롭 검증
   */
  _filterAndVerifyCandidates(
    candidates,
    source,
    srcW,
    srcH,
    dstRect,
    isFullCanvasCoord,
    minConfidence,
    nowMs
  ) {
    const HIGH_CONF_IMMEDIATE = 0.72;
    const MAX_VERIFIES_PER_FRAME = 6;

    const sorted = [...candidates].sort((a, b) => b.score - a.score);
    const accepted = [];
    const usedTracks = new Set();
    let verifyCount = 0;

    for (const cand of sorted) {
      const matchedTrackIdx = this._findMatchingTrack(cand, nowMs, usedTracks);

      // 이미 확정된 기존 트랙과 이어지면 강제 재검증 없이 즉시 신뢰·유지
      if (matchedTrackIdx >= 0) {
        usedTracks.add(matchedTrackIdx);
        accepted.push(cand);
        continue;
      }

      // 신규 얼굴 진입은 기존 민감도 기준(minConfidence) 이상만 허용
      if (cand.score < minConfidence) continue;

      if (cand.score >= HIGH_CONF_IMMEDIATE) {
        accepted.push(cand);
        continue;
      }

      if (this.verifier) {
        if (verifyCount < MAX_VERIFIES_PER_FRAME) {
          verifyCount++;
          if (this._verifyCandidateCrop(source, srcW, srcH, dstRect, isFullCanvasCoord, cand)) {
            accepted.push(cand);
          }
        }
      } else if (cand.score >= Math.max(0.55, minConfidence + 0.1)) {
        accepted.push(cand);
      }
    }

    return accepted;
  }

  /**
   * 시간축 스무딩(EMA) + 속도 예측 매칭 + 감속 유지(Hold-over) + 페이드아웃
   * holdMs < 0 이면 같은 컷 끝까지 유지(화면 밖 이탈 시 종료)
   */
  _updateTrackedFaces(detections, nowMs, holdMs, boundsRect = null) {
    const matchedTracks = new Set();
    const alpha = 0.65;

    for (const det of detections) {
      const bestIdx = this._findMatchingTrack(det, nowMs, matchedTracks);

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
        tr.opacity = 1;
        tr.lastSeenMs = nowMs;
        tr.lastUpdateMs = nowMs;
      } else {
        this.trackedFaces.push({
          ...det,
          vx: 0,
          vy: 0,
          opacity: 1,
          lastSeenMs: nowMs,
          lastUpdateMs: nowMs,
        });
        matchedTracks.add(this.trackedFaces.length - 1);
      }
    }

    const holdForever = holdMs < 0;
    const nextTracks = [];
    for (let t = 0; t < this.trackedFaces.length; t++) {
      const tr = this.trackedFaces[t];
      if (matchedTracks.has(t)) {
        nextTracks.push(tr);
        continue;
      }
      const elapsed = nowMs - tr.lastSeenMs;
      if (holdForever || (holdMs > 0 && elapsed <= holdMs)) {
        const dt = Math.min(40, Math.max(0, nowMs - tr.lastUpdateMs));
        tr.cx += tr.vx * dt * 0.45;
        tr.cy += tr.vy * dt * 0.45;
        // 감속 처리해 미검출 동안 블러가 엉뚱한 위치로 흘러가지 않도록 억제
        tr.vx *= 0.85;
        tr.vy *= 0.85;
        tr.lastUpdateMs = nowMs;

        // 화면 밖으로 완전히 빠져나간 트랙만 종료
        if (
          boundsRect &&
          (tr.cx < boundsRect.x - tr.baseW * 0.4 ||
            tr.cx > boundsRect.x + boundsRect.width + tr.baseW * 0.4 ||
            tr.cy < boundsRect.y - tr.baseH * 0.4 ||
            tr.cy > boundsRect.y + boundsRect.height + tr.baseH * 0.4)
        ) {
          continue;
        }

        if (holdForever) {
          tr.opacity = 1;
        } else {
          const fadeWindow = Math.min(200, holdMs * 0.35);
          const remaining = holdMs - elapsed;
          tr.opacity =
            fadeWindow > 0 && remaining < fadeWindow
              ? Math.max(0.05, remaining / fadeWindow)
              : 1;
        }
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
        ctx.globalAlpha = Number.isFinite(f.opacity) ? f.opacity : 1;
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

      ctx.save();
      ctx.globalAlpha = Number.isFinite(f.opacity) ? f.opacity : 1;
      ctx.drawImage(fxCanvas, x0, y0);
      ctx.restore();
    }
  }

  /**
   * 실시간 프리뷰용: <video> 프레임을 비율(16:9 contain / 9:16 cover)에 맞춰 캔버스에 그리고 얼굴 가림 합성
   */
  renderFrame(ctx, video, options = {}) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    const vw = video.videoWidth || w;
    const vh = video.videoHeight || h;
    const aspectMode = options.aspectMode || '16:9';

    let rect;
    if (aspectMode === '9:16') {
      const scale = Math.max(w / Math.max(1, vw), h / Math.max(1, vh));
      const cropW = w / scale;
      const cropH = h / scale;
      const sx = Math.max(0, (vw - cropW) / 2);
      const sy = Math.max(0, (vh - cropH) / 2);
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, w, h);
      rect = { x: 0, y: 0, width: w, height: h };
    } else {
      rect = drawContain(ctx, video, vw, vh, w, h);
    }

    if (!this.ready || !this.detector) return;
    if (video.readyState < 2) return;

    const tileScan = Boolean(options.tileScan);
    const minConfidence = options.minConfidence ?? 0.4;
    if (
      video.currentTime !== this.lastVideoTime ||
      this.lastTileScan !== tileScan ||
      this.lastMinConfidence !== minConfidence ||
      this.lastAspectMode !== aspectMode
    ) {
      this.lastVideoTime = video.currentTime;
      this.lastTileScan = tileScan;
      this.lastMinConfidence = minConfidence;
      this.lastAspectMode = aspectMode;
      const nowMs = performance.now();
      const isCanvasSource = aspectMode === '9:16';
      const detSource = isCanvasSource ? ctx.canvas : video;
      const detW = isCanvasSource ? w : vw;
      const detH = isCanvasSource ? h : vh;
      const detRegion = isCanvasSource
        ? { sx: 0, sy: 0, sw: w, sh: h }
        : { sx: 0, sy: 0, sw: vw, sh: vh };

      const candidates = this._detectOnSource(
        detSource,
        detW,
        detH,
        rect,
        tileScan,
        detRegion,
        isCanvasSource,
        minConfidence
      );
      const verified = this._filterAndVerifyCandidates(
        candidates,
        detSource,
        detW,
        detH,
        rect,
        isCanvasSource,
        minConfidence,
        nowMs
      );
      this._updateTrackedFaces(verified, nowMs, options.holdMs ?? 750, rect);
    }

    this._drawPrivacyEffects(ctx, this.trackedFaces, options);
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
    const minConfidence = options.minConfidence ?? 0.4;

    let trackNowMs;
    if (Number.isFinite(frameTimeMs)) {
      trackNowMs = frameTimeMs;
      this.lastExportFrameTimeMs = frameTimeMs;
    } else {
      trackNowMs = (this.lastExportFrameTimeMs ?? 0) + 33.33;
      this.lastExportFrameTimeMs = trackNowMs;
    }

    const candidates = this._detectOnSource(
      ctx.canvas,
      cw,
      ch,
      rect,
      Boolean(options.tileScan),
      { sx: rect.x, sy: rect.y, sw: rect.width, sh: rect.height },
      true,
      minConfidence
    );
    const verified = this._filterAndVerifyCandidates(
      candidates,
      ctx.canvas,
      cw,
      ch,
      rect,
      true,
      minConfidence,
      trackNowMs
    );
    this._updateTrackedFaces(verified, trackNowMs, options.holdMs ?? 750, rect);
    this._drawPrivacyEffects(ctx, this.trackedFaces, options);
  }
}
