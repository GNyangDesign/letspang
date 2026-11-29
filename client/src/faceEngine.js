/**
 * 울트라 러프 컷 - MediaPipe Face Landmarker + 원거리/측면 보조 FaceDetector 합성 엔진
 * 25MB 정적 호스팅 제한 우회를 위해 WASM 및 AI 모델을 외부 CDN에서 로드
 */
import { FaceLandmarker, FaceDetector, FilesetResolver } from '@mediapipe/tasks-vision';

const WASM_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm';
const LANDMARKER_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const DETECTOR_MODEL_CDN =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

export class FaceReplaceEngine {
  constructor() {
    this.landmarker = null;
    this.detector = null;
    this.ready = false;
    this.loading = false;
    this.lastVideoTime = -1;
    this.lastLandmarkerTsMs = 0;
    this.lastDetectorTsMs = 0;
    this.lastLandmarkerResult = null;
    this.lastDetectorResult = null;
  }

  async init(onStatus) {
    if (this.ready || this.loading) return;
    this.loading = true;
    try {
      onStatus?.('얼굴 추적 WASM/AI 모델 로드 중 (CDN)...');
      const vision = await FilesetResolver.forVisionTasks(WASM_CDN);

      const [landmarker, detector] = await Promise.all([
        FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: LANDMARKER_MODEL_CDN,
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numFaces: 10,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
          outputFacialTransformationMatrixes: true,
          outputFaceBlendshapes: false,
        }),
        FaceDetector.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: DETECTOR_MODEL_CDN,
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          minDetectionConfidence: 0.5,
        }).catch((err) => {
          console.warn('보조 FaceDetector 로드 실패 (기본 모델만 사용):', err);
          return null;
        }),
      ]);

      this.landmarker = landmarker;
      this.detector = detector;
      this.ready = true;
      onStatus?.(
        detector
          ? '얼굴 추적 모델 준비 완료 (최대 10명 + 보조 검출)'
          : '얼굴 추적 모델 준비 완료 (최대 10명)'
      );
    } catch (err) {
      console.error(err);
      onStatus?.(`얼굴 모델 로드 실패: ${err.message}`);
    } finally {
      this.loading = false;
    }
  }

  _nextLandmarkerTs(hintMs) {
    const candidate = Number.isFinite(hintMs) ? Math.round(hintMs) : Math.round(performance.now());
    const ts = Math.max(this.lastLandmarkerTsMs + 1, candidate);
    this.lastLandmarkerTsMs = ts;
    return ts;
  }

  _nextDetectorTs(hintMs) {
    const candidate = Number.isFinite(hintMs) ? Math.round(hintMs) : Math.round(performance.now());
    const ts = Math.max(this.lastDetectorTsMs + 1, candidate);
    this.lastDetectorTsMs = ts;
    return ts;
  }

  /**
   * FaceLandmarker(3D 원근) + 보조 FaceDetector(2D/측면) 결과를 중복 없이 캔버스에 합성
   */
  _drawOverlays(
    ctx,
    landmarkerResult,
    detectorResult,
    srcWidth,
    srcHeight,
    characterImg,
    scaleMultiplier
  ) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    const drawnBoxes = [];

    // 1) 주 검출기: FaceLandmarker (최대 10명, 3D 회전/원근 반영)
    if (landmarkerResult?.faceLandmarks?.length) {
      for (let i = 0; i < landmarkerResult.faceLandmarks.length; i++) {
        const landmarks = landmarkerResult.faceLandmarks[i];
        const matrix = landmarkerResult.facialTransformationMatrixes?.[i]?.data;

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

        drawnBoxes.push({ cx, cy, size: Math.max(faceW, faceH) });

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

    // 2) 보조 검출기: FaceDetector (원거리·측면 보완, 이미 랜드마크로 그린 얼굴은 제외)
    if (detectorResult?.detections?.length && srcWidth > 0 && srcHeight > 0) {
      const scaleX = w / srcWidth;
      const scaleY = h / srcHeight;

      for (const det of detectorResult.detections) {
        const bb = det.boundingBox;
        if (!bb) continue;

        const faceW = bb.width * scaleX;
        const faceH = bb.height * scaleY;
        const cx = (bb.originX + bb.width / 2) * scaleX;
        const cy = (bb.originY + bb.height / 2) * scaleY;
        const size = Math.max(faceW, faceH);

        // 중복 체크: 주 검출기 박스와 중심 거리가 가까우면 건너뜀
        const isDuplicate = drawnBoxes.some((b) => {
          const dist = Math.hypot(b.cx - cx, b.cy - cy);
          return dist < Math.max(b.size, size) * 0.55;
        });
        if (isDuplicate) continue;

        // 2D 기울기(눈 키포인트)가 있으면 반영
        let roll = 0;
        const kps = det.keypoints;
        if (kps && kps.length >= 2) {
          roll = Math.atan2((kps[1].y - kps[0].y) * h, (kps[1].x - kps[0].x) * w);
        }

        const drawW = faceW * scaleMultiplier;
        const drawH = faceH * scaleMultiplier;

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(roll);
        ctx.drawImage(characterImg, -drawW / 2, -drawH / 2, drawW, drawH);
        ctx.restore();
      }
    }
  }

  /**
   * 실시간 프리뷰용: <video> 프레임을 캔버스에 그리고 캐릭터 얼굴 합성
   */
  renderFrame(ctx, video, characterImg, scaleMultiplier = 1.35, useAuxDetector = true) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;

    ctx.drawImage(video, 0, 0, w, h);

    if (!this.ready || !this.landmarker || !characterImg) return;
    if (video.readyState < 2) return;

    if (video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      const nowMs = performance.now();
      this.lastLandmarkerResult = this.landmarker.detectForVideo(
        video,
        this._nextLandmarkerTs(nowMs)
      );
      this.lastDetectorResult =
        useAuxDetector && this.detector
          ? this.detector.detectForVideo(video, this._nextDetectorTs(nowMs))
          : null;
    }

    this._drawOverlays(
      ctx,
      this.lastLandmarkerResult,
      useAuxDetector ? this.lastDetectorResult : null,
      video.videoWidth || w,
      video.videoHeight || h,
      characterImg,
      scaleMultiplier
    );
  }

  /**
   * MP4 내보내기용: 이미 프레임이 그려진 캔버스에서 얼굴을 검출하고 캐릭터 PNG를 합성
   */
  overlayFacesOnCanvas(ctx, characterImg, scaleMultiplier = 1.35, useAuxDetector = true) {
    if (!this.ready || !this.landmarker || !characterImg) return;
    const landmarkerResult = this.landmarker.detectForVideo(
      ctx.canvas,
      this._nextLandmarkerTs(this.lastLandmarkerTsMs + 33)
    );
    const detectorResult =
      useAuxDetector && this.detector
        ? this.detector.detectForVideo(
            ctx.canvas,
            this._nextDetectorTs(this.lastDetectorTsMs + 33)
          )
        : null;

    this._drawOverlays(
      ctx,
      landmarkerResult,
      detectorResult,
      ctx.canvas.width,
      ctx.canvas.height,
      characterImg,
      scaleMultiplier
    );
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
