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
        numFaces: 5,
        outputFacialTransformationMatrixes: true,
        outputFaceBlendshapes: false,
      });
      this.ready = true;
      onStatus?.('얼굴 추적 모델 준비 완료 (GPU 가속)');
    } catch (err) {
      console.error(err);
      onStatus?.(`얼굴 모델 로드 실패: ${err.message}`);
    } finally {
      this.loading = false;
    }
  }

  /**
   * 현재 비디오 프레임에서 얼굴을 검출하고 캐릭터 PNG를 원근감(크기 + 3D 회전)에 맞춰 합성
   * @param {CanvasRenderingContext2D} ctx
   * @param {HTMLVideoElement} video
   * @param {HTMLImageElement | HTMLCanvasElement} characterImg
   * @param {number} scaleMultiplier
   */
  renderFrame(ctx, video, characterImg, scaleMultiplier = 1.35) {
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;

    ctx.drawImage(video, 0, 0, w, h);

    if (!this.ready || !this.landmarker || !characterImg) return;
    if (video.readyState < 2) return;

    const nowMs = performance.now();
    if (video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = video.currentTime;
      this.lastResult = this.landmarker.detectForVideo(video, nowMs);
    }

    const result = this.lastResult;
    if (!result || !result.faceLandmarks || result.faceLandmarks.length === 0) return;

    for (let i = 0; i < result.faceLandmarks.length; i++) {
      const landmarks = result.faceLandmarks[i];
      const matrix = result.facialTransformationMatrixes?.[i]?.data;

      // 얼굴 바운딩 박스 계산 (정규화 좌표 -> 캔버스 픽셀)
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

      // 3D 회전각(Roll, Yaw, Pitch) 추출
      let roll = 0;
      let yaw = 0;
      let pitch = 0;

      if (matrix && matrix.length === 16) {
        // 4x4 column-major rotation matrix에서 오일러 각 근사 추출
        const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
        const m10 = matrix[4], m11 = matrix[5], m12 = matrix[6];
        const m22 = matrix[10];
        roll = Math.atan2(m01, m00);
        yaw = Math.asin(Math.max(-1, Math.min(1, -m02)));
        pitch = Math.atan2(m12, m22);
      } else {
        // 행렬 미지원 시 양쪽 눈(33, 263) 기울기로 Roll 계산
        const leftEye = landmarks[33];
        const rightEye = landmarks[263];
        if (leftEye && rightEye) {
          roll = Math.atan2((rightEye.y - leftEye.y) * h, (rightEye.x - leftEye.x) * w);
        }
      }

      // 원근감 반영: 고개를 옆(Yaw)이나 위아래(Pitch)로 돌릴 때 투영 폭/높이 압축
      const yawScale = Math.max(0.55, Math.cos(yaw * 0.85));
      const pitchScale = Math.max(0.65, Math.cos(pitch * 0.75));
      const drawW = faceW * scaleMultiplier * yawScale;
      const drawH = faceH * scaleMultiplier * pitchScale;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(roll);
      // 미세한 원근 기울기(skew) 적용
      ctx.transform(1, pitch * 0.12, -yaw * 0.15, 1, 0, 0);
      ctx.drawImage(characterImg, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
    }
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

  // 노란 헬멧/캐릭터 원형 얼굴
  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.arc(128, 132, 108, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#1f2937';
  ctx.stroke();

  // 선글라스
  ctx.fillStyle = '#111827';
  ctx.beginPath();
  ctx.roundRect(52, 92, 68, 42, 12);
  ctx.roundRect(136, 92, 68, 42, 12);
  ctx.fill();
  ctx.fillRect(116, 104, 24, 10);

  // 웃는 입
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
