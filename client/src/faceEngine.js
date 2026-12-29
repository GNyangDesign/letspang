/**
 * 울트라 러프 컷 - MediaPipe Face Landmarker + 시간축 스무딩(깜빡임 완화) 합성 엔진
 * 25MB 정적 호스팅 제한 우회를 위해 WASM 및 AI 모델을 외부 CDN에서 로드
 */
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

const WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm';
const MODEL_CDN =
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

export class FaceReplaceEngine {
  constructor() {
    this.landmarker = null;
    this.ready = false;
    this.loading = false;
    this.lastVideoTime = -1;
    this.lastDetectTimestampMs = 0;
    this.lastExportFrameTimeMs = null;
    this.lastResult = null;
    this.trackedFaces = []; // 시간축 스무딩 + 유지(Hold-over)용 트랙 상태
  }

  async init(onStatus) {
    if (this.ready || this.loading) return;
    this.loading = true;
    try {
      onStatus?.('얼굴 추적 WASM/AI 모델 로드 중 (CDN)...');
      const vision = await FilesetResolver.forVisionTasks(WASM_CDN);
      this.landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_CDN,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numFaces: 10,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputFacialTransformationMatrixes: true,
        outputFaceBlendshapes: false,
      });
      this.ready = true;
      onStatus?.('얼굴 추적 모델 준비 완료 (GPU 가속 · 최대 10명)');
    } catch (err) {
      console.error(err);
      onStatus?.(`얼굴 모델 로드 실패: ${err.message}`);
    } finally {
      this.loading = false;
    }
  }

  /**
   * 컷 전환/시크 시 호출해 이전 컷의 얼굴 잔상이 남지 않도록 추적 상태 초기화
   */
  resetTracking() {
    this.trackedFaces = [];
    this.lastResult = null;
    this.lastVideoTime = -1;
    this.lastExportFrameTimeMs = null;
  }

  /**
   * MediaPipe VIDEO 모드는 호출마다 엄격히 증가하는 타임스탬프(ms)가 필요함
   */
  _nextMonotonicTimestamp(hintMs) {
    const candidate = Number.isFinite(hintMs) ? Math.round(hintMs) : Math.round(performance.now());
    const ts = Math.max(this.lastDetectTimestampMs + 1, candidate);
    this.lastDetectTimestampMs = ts;
    return ts;
  }

  _extractDetections(result, w, h, scaleMultiplier, offsetX = 0, offsetY = 0) {
    if (!result || !result.faceLandmarks || result.faceLandmarks.length === 0) return [];
    const list = [];

    for (let i = 0; i < result.faceLandmarks.length; i++) {
      const landmarks = result.faceLandmarks[i];
      const matrix = result.facialTransformationMatrixes?.[i]?.data;

      let minX = 1, maxX = 0, minY = 1, maxY = 0;
      for (const pt of landmarks) {
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }

      const faceW = (maxX - minX) * w;
      const faceH = (maxY - minY) * h;
      const cx = offsetX + ((minX + maxX) / 2) * w;
      const cy = offsetY + ((minY + maxY) / 2) * h;

      let roll = 0;
      let yaw = 0;
      let pitch = 0;

      if (matrix && matrix.length === 16) {
        const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
        const m12 = matrix[6], m22 = matrix[10];
        roll = Math.atan2(m01, m00);
        yaw = Math.asin(Math.max(-1, Math.min(1, -m02)));
        pitch = Math.atan2(m12, m22);
      } else {
        const leftEye = landmarks[33];
        const rightEye = landmarks[263];
        if (leftEye && rightEye) {
          roll = Math.atan2((rightEye.y - leftEye.y) * h, (rightEye.x - leftEye.x) * w);
        }
      }

      const yawScale = Math.max(0.55, Math.cos(yaw * 0.85));
      const pitchScale = Math.max(0.65, Math.cos(pitch * 0.75));
      const drawW = faceW * scaleMultiplier * yawScale;
      const drawH = faceH * scaleMultiplier * pitchScale;

      list.push({ cx, cy, drawW, drawH, roll, yaw, pitch });
    }
    return list;
  }

  /**
   * 시간축 스무딩(EMA) + 인식 끊김 시 holdMs 동안 유지(Hold-over)
   */
  _updateTrackedFaces(detections, nowMs, holdMs) {
    if (holdMs <= 0) {
      this.trackedFaces = detections.map((d) => ({
        ...d,
        vx: 0,
        vy: 0,
        lastSeenMs: nowMs,
        lastUpdateMs: nowMs,
      }));
      return this.trackedFaces;
    }

    const matchedTracks = new Set();
    const alpha = 0.65; // 1.0에 가까울수록 즉각 반응, 낮을수록 부드러움

    for (const det of detections) {
      let bestIdx = -1;
      let bestDist = Infinity;

      for (let t = 0; t < this.trackedFaces.length; t++) {
        if (matchedTracks.has(t)) continue;
        const tr = this.trackedFaces[t];
        const dist = Math.hypot(tr.cx - det.cx, tr.cy - det.cy);
        const maxGate = Math.max(tr.drawW, det.drawW, 80) * 1.1;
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
        tr.drawW = tr.drawW * (1 - alpha) + det.drawW * alpha;
        tr.drawH = tr.drawH * (1 - alpha) + det.drawH * alpha;
        tr.roll = tr.roll * (1 - alpha) + det.roll * alpha;
        tr.yaw = tr.yaw * (1 - alpha) + det.yaw * alpha;
        tr.pitch = tr.pitch * (1 - alpha) + det.pitch * alpha;
        tr.lastSeenMs = nowMs;
        tr.lastUpdateMs = nowMs;
      } else {
        // 신규 얼굴은 초상권 보호를 위해 즉시 추가
        this.trackedFaces.push({
          ...det,
          vx: 0,
          vy: 0,
          lastSeenMs: nowMs,
          lastUpdateMs: nowMs,
        });
        matchedTracks.add(this.trackedFaces.length - 1);
      }
    }

    // 놓친 트랙은 holdMs 이내면 속도 기반으로 살짝 따라가며 유지, 초과하면 제거
    const nextTracks = [];
    for (let t = 0; t < this.trackedFaces.length; t++) {
      const tr = this.trackedFaces[t];
      const elapsed = nowMs - tr.lastSeenMs;
      if (elapsed <= holdMs) {
        if (!matchedTracks.has(t)) {
          const dt = Math.min(40, nowMs - tr.lastUpdateMs);
          tr.cx += tr.vx * dt * 0.6;
          tr.cy += tr.vy * dt * 0.6;
          tr.lastUpdateMs = nowMs;
        }
        nextTracks.push(tr);
      }
    }
    this.trackedFaces = nextTracks;
    return this.trackedFaces;
  }

  _drawFaces(ctx, faces, characterImg) {
    for (const f of faces) {
      ctx.save();
      ctx.translate(f.cx, f.cy);
      ctx.rotate(f.roll);
      ctx.transform(1, f.pitch * 0.12, -f.yaw * 0.15, 1, 0, 0);
      ctx.drawImage(characterImg, -f.drawW / 2, -f.drawH / 2, f.drawW, f.drawH);
      ctx.restore();
    }
  }

  /**
   * 실시간 프리뷰용: <video> 프레임을 비율 유지(레터박스)로 캔버스에 그리고 캐릭터 얼굴 합성
   */
  renderFrame(ctx, video, characterImg, scaleMultiplier = 1.35, holdMs = 250) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;

    const rect = drawContain(
      ctx,
      video,
      video.videoWidth || w,
      video.videoHeight || h,
      w,
      h
    );

    if (!this.ready || !this.landmarker || !characterImg) return;
    if (video.readyState < 2) return;

    if (video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const ts = this._nextMonotonicTimestamp(performance.now());
      this.lastResult = this.landmarker.detectForVideo(video, ts);
      const detections = this._extractDetections(
        this.lastResult,
        rect.width,
        rect.height,
        scaleMultiplier,
        rect.x,
        rect.y
      );
      this._updateTrackedFaces(detections, ts, holdMs);
    }

    this._drawFaces(ctx, this.trackedFaces, characterImg);
  }

  /**
   * MP4 내보내기용: 이미 프레임이 그려진 캔버스에서 얼굴을 검출하고 캐릭터 PNG를 합성
   * frameTimeMs: 컷 내 실제 프레임 경과 시간(ms) — 고프레임 영상에서 holdMs 오차 방지
   */
  overlayFacesOnCanvas(ctx, characterImg, scaleMultiplier = 1.35, holdMs = 250, frameTimeMs = null) {
    if (!this.ready || !this.landmarker || !characterImg) return;
    const hasFrameTime = Number.isFinite(frameTimeMs);
    const deltaMs =
      hasFrameTime && this.lastExportFrameTimeMs !== null
        ? Math.max(1, frameTimeMs - this.lastExportFrameTimeMs)
        : 33.33;
    if (hasFrameTime) {
      this.lastExportFrameTimeMs = frameTimeMs;
    }

    const mpTs = this._nextMonotonicTimestamp(
      this.lastDetectTimestampMs + Math.max(1, Math.round(deltaMs))
    );
    const trackNowMs = hasFrameTime ? frameTimeMs : mpTs;
    const result = this.landmarker.detectForVideo(ctx.canvas, mpTs);
    const detections = this._extractDetections(
      result,
      ctx.canvas.width,
      ctx.canvas.height,
      scaleMultiplier
    );
    const faces = this._updateTrackedFaces(detections, trackNowMs, holdMs);
    this._drawFaces(ctx, faces, characterImg);
  }
}

/**
 * 캐릭터 PNG를 아직 올리지 않았을 때 바로 테스트할 수 있는 기본 캐릭터 얼굴 생성
 */
export function createDefaultCharacterImage() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.arc(128, 132, 108, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#1f2937';
  ctx.stroke();

  ctx.fillStyle = '#111827';
  ctx.beginPath();
  ctx.roundRect(52, 92, 68, 42, 12);
  ctx.roundRect(136, 92, 68, 42, 12);
  ctx.fill();
  ctx.fillRect(116, 104, 24, 10);

  ctx.strokeStyle = '#1f2937';
  ctx.lineWidth = 10;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(128, 150, 42, 0.15 * Math.PI, 0.85 * Math.PI);
  ctx.stroke();

  const img = new Image();
  img.src = c.toDataURL('image/png');
  return img;
}
