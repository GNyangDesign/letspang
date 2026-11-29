/**
 * 울트라 러프 컷 - MediaPipe Face Landmarker + 원근감 비례 캐릭터 얼굴 합성 엔진
 * 25MB 정적 호스팅 제한 우회를 위해 WASM 및 AI 모델을 외부 CDN에서 로드
 */
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

const WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm';
const MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

export class FaceReplaceEngine {
  constructor() {
    this.landmarker = null;
    this.ready = false;
    this.loading = false;
    this.lastVideoTime = -1;
    this.lastDetectTimestampMs = 0;
    this.lastResult = null;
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
   * MediaPipe VIDEO 모드는 호출마다 엄격히 증가하는 타임스탬프(ms)가 필요함
   */
  _nextMonotonicTimestamp(hintMs) {
    const candidate = Number.isFinite(hintMs) ? Math.round(hintMs) : Math.round(performance.now());
    const ts = Math.max(this.lastDetectTimestampMs + 1, candidate);
    this.lastDetectTimestampMs = ts;
    return ts;
  }

  /**
   * 검출 결과(result)를 현재 캔버스 위에 원근감(크기 + 3D 회전)에 맞춰 합성
   */
  _drawOverlays(ctx, result, characterImg, scaleMultiplier) {
    if (!result || !result.faceLandmarks || result.faceLandmarks.length === 0) return;
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;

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
      const cx = ((minX + maxX) / 2) * w;
      const cy = ((minY + maxY) / 2) * h;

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

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(roll);
      ctx.transform(1, pitch * 0.12, -yaw * 0.15, 1, 0, 0);
      ctx.drawImage(characterImg, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
    }
  }

  /**
   * 실시간 프리뷰용: <video> 프레임을 캔버스에 그리고 캐릭터 얼굴 합성
   */
  renderFrame(ctx, video, characterImg, scaleMultiplier = 1.35) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;

    ctx.drawImage(video, 0, 0, w, h);

    if (!this.ready || !this.landmarker || !characterImg) return;
    if (video.readyState < 2) return;

    if (video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const ts = this._nextMonotonicTimestamp(performance.now());
      this.lastResult = this.landmarker.detectForVideo(video, ts);
    }

    this._drawOverlays(ctx, this.lastResult, characterImg, scaleMultiplier);
  }

  /**
   * MP4 내보내기용: 이미 프레임이 그려진 캔버스에서 얼굴을 검출하고 캐릭터 PNG를 합성
   */
  overlayFacesOnCanvas(ctx, characterImg, scaleMultiplier = 1.35) {
    if (!this.ready || !this.landmarker || !characterImg) return;
    const ts = this._nextMonotonicTimestamp(this.lastDetectTimestampMs + 33);
    const result = this.landmarker.detectForVideo(ctx.canvas, ts);
    this._drawOverlays(ctx, result, characterImg, scaleMultiplier);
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
