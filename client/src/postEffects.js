/**
 * 울트라 러프 컷 - 공용 후처리 모듈
 * - 9:16 쇼츠 센터 크롭(drawCover) / 화면 비율 분기(drawFrameForAspect)
 * - 컷별 수동 블러/모자이크 영역 합성(drawManualBlurs)
 * - 인트로 타이틀 / 하단 한 줄 자막 오버레이(drawTitleOverlay)
 * - 영상 페이드인 / 페이드 투 블랙(drawVideoFade)
 * - 오디오 바람소리 고역통과(110Hz) + 자동 음량 정규화(-14 LUFS 근사)(applyCutAudioDsp)
 * - 유튜브 썸네일 PNG 생성(createThumbnailPngBlob)
 */
import { drawContain } from './faceEngine.js';

let _mbTmpCanvas = null;
let _mbTmpCtx = null;
let _mbFxCanvas = null;
let _mbFxCtx = null;

function ensureCanvas(kind, width, height) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (kind === 'tmp') {
    if (!_mbTmpCanvas) {
      _mbTmpCanvas = document.createElement('canvas');
      _mbTmpCtx = _mbTmpCanvas.getContext('2d');
    }
    if (_mbTmpCanvas.width !== w || _mbTmpCanvas.height !== h) {
      _mbTmpCanvas.width = w;
      _mbTmpCanvas.height = h;
    }
    return { canvas: _mbTmpCanvas, ctx: _mbTmpCtx };
  }
  if (!_mbFxCanvas) {
    _mbFxCanvas = document.createElement('canvas');
    _mbFxCtx = _mbFxCanvas.getContext('2d');
  }
  if (_mbFxCanvas.width !== w || _mbFxCanvas.height !== h) {
    _mbFxCanvas.width = w;
    _mbFxCanvas.height = h;
  }
  return { canvas: _mbFxCanvas, ctx: _mbFxCtx };
}

/**
 * 캔버스를 꽉 채우도록(cover/center-crop) 소스 프레임 그리기 (9:16 쇼츠용)
 */
export function drawCover(ctx, source, srcW, srcH, dstW, dstH) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, dstW, dstH);
  const safeSrcW = Math.max(1, srcW || dstW);
  const safeSrcH = Math.max(1, srcH || dstH);
  const scale = Math.max(dstW / safeSrcW, dstH / safeSrcH);
  const cropW = dstW / scale;
  const cropH = dstH / scale;
  const sx = Math.max(0, (safeSrcW - cropW) / 2);
  const sy = Math.max(0, (safeSrcH - cropH) / 2);
  ctx.drawImage(source, sx, sy, cropW, cropH, 0, 0, dstW, dstH);
  return { x: 0, y: 0, width: dstW, height: dstH };
}

/**
 * 출력 비율 모드(16:9 / 9:16)에 맞춰 프레임 렌더링
 */
export function drawFrameForAspect(ctx, source, srcW, srcH, dstW, dstH, aspectMode = '16:9') {
  if (aspectMode === '9:16') {
    return drawCover(ctx, source, srcW, srcH, dstW, dstH);
  }
  return drawContain(ctx, source, srcW, srcH, dstW, dstH);
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * 정규화 좌표(0~1) 기반 수동 블러/모자이크 박스 합성
 */
export function drawManualBlurs(ctx, manualBlurs, options = {}) {
  if (!manualBlurs || manualBlurs.length === 0) return;
  const { effect = 'blur', strength = 12 } = options;
  const canvasW = ctx.canvas.width;
  const canvasH = ctx.canvas.height;

  for (const box of manualBlurs) {
    if (!box) continue;
    const x0 = Math.max(0, Math.floor(box.x * canvasW));
    const y0 = Math.max(0, Math.floor(box.y * canvasH));
    const x1 = Math.min(canvasW, Math.ceil((box.x + box.w) * canvasW));
    const y1 = Math.min(canvasH, Math.ceil((box.y + box.h) * canvasH));
    const patchW = x1 - x0;
    const patchH = y1 - y0;
    if (patchW < 4 || patchH < 4) continue;

    const radius = Math.min(18, Math.min(patchW, patchH) * 0.14);

    if (effect === 'mosaic') {
      const blocks = Math.max(4, Math.round(24 - strength));
      const mw = Math.max(2, blocks);
      const mh = Math.max(2, Math.round(blocks * (patchH / patchW)));
      const { canvas: tmpCanvas, ctx: tmpCtx } = ensureCanvas('tmp', mw, mh);
      tmpCtx.imageSmoothingEnabled = true;
      tmpCtx.drawImage(ctx.canvas, x0, y0, patchW, patchH, 0, 0, mw, mh);

      ctx.save();
      drawRoundedRectPath(ctx, x0, y0, patchW, patchH, radius);
      ctx.clip();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmpCanvas, 0, 0, mw, mh, x0, y0, patchW, patchH);
      ctx.restore();
      continue;
    }

    const blurPx = Math.max(
      6,
      Math.min(48, Math.round(strength * (Math.max(patchW, patchH) / 140)))
    );
    const pad = Math.min(blurPx, 32);
    const sx0 = Math.max(0, x0 - pad);
    const sy0 = Math.max(0, y0 - pad);
    const sx1 = Math.min(canvasW, x1 + pad);
    const sy1 = Math.min(canvasH, y1 + pad);
    const sw = sx1 - sx0;
    const sh = sy1 - sy0;

    const { canvas: tmpCanvas, ctx: tmpCtx } = ensureCanvas(
      'tmp',
      patchW + pad * 2,
      patchH + pad * 2
    );
    tmpCtx.clearRect(0, 0, tmpCanvas.width, tmpCanvas.height);
    tmpCtx.drawImage(ctx.canvas, sx0, sy0, sw, sh, 0, 0, tmpCanvas.width, tmpCanvas.height);

    const { canvas: fxCanvas, ctx: fxCtx } = ensureCanvas('fx', patchW, patchH);
    fxCtx.save();
    fxCtx.globalCompositeOperation = 'source-over';
    fxCtx.clearRect(0, 0, patchW, patchH);
    if ('filter' in fxCtx) {
      fxCtx.filter = `blur(${blurPx}px)`;
      fxCtx.drawImage(tmpCanvas, pad, pad, patchW, patchH, 0, 0, patchW, patchH);
      fxCtx.filter = 'none';
    } else {
      const dw = Math.max(2, Math.round(patchW / Math.max(2, blurPx * 0.55)));
      const dh = Math.max(2, Math.round(patchH / Math.max(2, blurPx * 0.55)));
      tmpCtx.imageSmoothingEnabled = true;
      tmpCtx.drawImage(ctx.canvas, x0, y0, patchW, patchH, 0, 0, dw, dh);
      fxCtx.imageSmoothingEnabled = true;
      fxCtx.drawImage(tmpCanvas, 0, 0, dw, dh, 0, 0, patchW, patchH);
    }
    fxCtx.restore();

    ctx.save();
    drawRoundedRectPath(ctx, x0, y0, patchW, patchH, radius);
    ctx.clip();
    ctx.drawImage(fxCanvas, x0, y0);
    ctx.restore();
  }
}

function wrapTextLines(ctx, text, maxWidth, maxLines = 2) {
  const words = text.trim().split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        if (lines.length >= maxLines) break;
      }
      current = word;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.slice(0, maxLines);
}

/**
 * 시작 3초 인트로 타이틀 카드 + 인트로 종료 후 좌측 상단 타이틀 고정 + 컷별 하단 자막 오버레이
 */
export function drawTitleOverlay(ctx, timelineSec, _totalSec, options = {}) {
  const {
    introTitle = '',
    cutSubtitle = '',
    cutElapsedSec = null,
    cutDurationSec = null,
    subtitleFade = true,
    introDurationSec = 3.0,
    keepCornerTitle = true,
    aspectMode = '16:9',
  } = options;

  const trimmedTitle = (introTitle || '').trim();
  const trimmedSubtitle = (cutSubtitle || '').trim();
  if (!trimmedTitle && !trimmedSubtitle) return;

  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const base = Math.min(w, h);
  const fontFamily = "'Noto Sans KR', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif";

  // 1) 인트로 타이틀 (0 ~ introDurationSec)
  if (trimmedTitle && timelineSec >= 0 && timelineSec < introDurationSec) {
    let alpha = 1;
    if (timelineSec < 0.4) {
      alpha = Math.max(0, timelineSec / 0.4);
    } else if (timelineSec > introDurationSec - 0.5) {
      alpha = Math.max(0, (introDurationSec - timelineSec) / 0.5);
    }

    ctx.save();
    ctx.globalAlpha = alpha;
    const fontSize = Math.max(20, Math.round(base * 0.068));
    ctx.font = `800 ${fontSize}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const maxTextW = w * 0.8;
    const lines = wrapTextLines(ctx, trimmedTitle, maxTextW, 2);
    const lineH = fontSize * 1.25;
    const textW = Math.max(...lines.map((l) => ctx.measureText(l).width), fontSize * 2);
    const padX = Math.round(fontSize * 0.85);
    const padY = Math.round(fontSize * 0.5);
    const boxW = Math.min(w * 0.9, textW + padX * 2);
    const boxH = lines.length * lineH + padY * 2;
    const boxX = (w - boxW) / 2;
    const boxY = (h - boxH) / 2 - h * 0.06;

    ctx.fillStyle = 'rgba(10, 12, 18, 0.72)';
    drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, Math.round(fontSize * 0.35));
    ctx.fill();

    // 상단 포인트 바
    const barW = Math.min(boxW * 0.35, 110);
    ctx.fillStyle = '#3b82f6';
    drawRoundedRectPath(ctx, (w - barW) / 2, boxY + 8, barW, 4, 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 8;
    const startY = boxY + padY + lineH / 2 + 2;
    lines.forEach((line, i) => {
      ctx.fillText(line, w / 2, startY + i * lineH, boxW - padX * 1.2);
    });
    ctx.restore();
  } else if (trimmedTitle && keepCornerTitle && timelineSec >= introDurationSec) {
    // 1-b) 인트로 종료 후 좌측 상단 작은 코너 타이틀 고정
    const fadeIn = Math.min(1, (timelineSec - introDurationSec) / 0.4);
    ctx.save();
    ctx.globalAlpha = fadeIn * 0.88;

    const fontSize = Math.max(13, Math.round(base * 0.025));
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    const maxTextW = Math.round(w * 0.52);
    let label = trimmedTitle;
    if (ctx.measureText(label).width > maxTextW) {
      while (label.length > 1 && ctx.measureText(`${label}…`).width > maxTextW) {
        label = label.slice(0, -1);
      }
      label = `${label}…`;
    }

    const marginX = Math.round(w * 0.032);
    const marginY = Math.round(h * (aspectMode === '9:16' ? 0.06 : 0.035));
    const barW = 3;
    const padLeft = Math.round(fontSize * 0.55);
    const padRight = Math.round(fontSize * 0.65);
    const padY = Math.round(fontSize * 0.34);
    const textW = ctx.measureText(label).width;
    const boxW = barW + padLeft + textW + padRight;
    const boxH = fontSize + padY * 2;

    ctx.fillStyle = 'rgba(10, 12, 18, 0.54)';
    drawRoundedRectPath(ctx, marginX, marginY, boxW, boxH, Math.round(fontSize * 0.32));
    ctx.fill();

    ctx.fillStyle = '#3b82f6';
    drawRoundedRectPath(ctx, marginX, marginY, barW, boxH, 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
    ctx.shadowBlur = 4;
    ctx.fillText(label, marginX + barW + padLeft, marginY + boxH / 2 + 0.5);
    ctx.restore();
  }

  // 2) 컷별 하단 자막 (선택된 컷에만 표시, 시작/끝 0.15초 페이드)
  if (trimmedSubtitle) {
    let subAlpha = 1;
    if (
      subtitleFade &&
      Number.isFinite(cutElapsedSec) &&
      Number.isFinite(cutDurationSec) &&
      cutDurationSec > 0.4
    ) {
      const fadeSec = 0.15;
      if (cutElapsedSec < fadeSec) {
        subAlpha = Math.max(0, cutElapsedSec / fadeSec);
      } else if (cutElapsedSec > cutDurationSec - fadeSec) {
        subAlpha = Math.max(0, (cutDurationSec - cutElapsedSec) / fadeSec);
      }
    }

    ctx.save();
    ctx.globalAlpha = subAlpha;
    const fontSize = Math.max(15, Math.round(base * 0.036));
    ctx.font = `600 ${fontSize}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const maxTextW = w * 0.82;
    const lines = wrapTextLines(ctx, trimmedSubtitle, maxTextW, 2);
    const lineH = fontSize * 1.32;
    const textW = Math.max(...lines.map((l) => ctx.measureText(l).width), fontSize * 2);
    const padX = Math.round(fontSize * 0.75);
    const padY = Math.round(fontSize * 0.36);
    const boxW = Math.min(w * 0.92, textW + padX * 2);
    const boxH = lines.length * lineH + padY * 2;
    const boxX = (w - boxW) / 2;
    const boxY = h - boxH - Math.round(h * 0.065);

    ctx.fillStyle = 'rgba(10, 12, 18, 0.72)';
    drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, Math.round(fontSize * 0.45));
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    const startY = boxY + padY + lineH / 2;
    lines.forEach((line, i) => {
      ctx.fillText(line, w / 2, startY + i * lineH, boxW - padX);
    });
    ctx.restore();
  }
}

/**
 * 전체 타임라인 시작 페이드인 + 엔딩 페이드 투 블랙
 */
export function drawVideoFade(ctx, timelineSec, totalSec, options = {}) {
  const { enabled = true, fadeInSec = 0.5, fadeOutSec = 1.5 } = options;
  if (!enabled || !Number.isFinite(totalSec) || totalSec <= 0) return;

  let blackAlpha = 0;
  if (fadeInSec > 0 && timelineSec >= 0 && timelineSec < fadeInSec) {
    blackAlpha = Math.max(blackAlpha, 1 - timelineSec / fadeInSec);
  }
  if (fadeOutSec > 0 && totalSec > fadeOutSec && timelineSec > totalSec - fadeOutSec) {
    const rem = Math.max(0, totalSec - timelineSec);
    blackAlpha = Math.max(blackAlpha, 1 - rem / fadeOutSec);
  }

  if (blackAlpha > 0.004) {
    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${Math.min(1, blackAlpha).toFixed(3)})`;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
  }
}

/**
 * 2차 버터워스 고역통과 필터(110Hz)로 바람/모터/핸들 웅웅거림 제거 + 자동 음량 정규화(-14 LUFS 근사)
 * channels: Float32Array[] (in-place 수정)
 */
export function applyCutAudioDsp(channels, sampleRate, options = {}) {
  const { enableHighpass = true, enableNormalize = true, hasBgm = false } = options;
  if (!channels || channels.length === 0 || !sampleRate) return;

  // 1) 110Hz 2차 버터워스 고역통과 필터
  if (enableHighpass) {
    const fc = 110;
    const Q = Math.SQRT1_2;
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * Q);
    const a0 = 1 + alpha;
    const b0 = ((1 + cosW0) / 2) / a0;
    const b1 = (-(1 + cosW0)) / a0;
    const b2 = ((1 + cosW0) / 2) / a0;
    const a1 = (-2 * cosW0) / a0;
    const a2 = (1 - alpha) / a0;

    for (const chData of channels) {
      let x1 = 0;
      let x2 = 0;
      let y1 = 0;
      let y2 = 0;
      for (let i = 0; i < chData.length; i++) {
        const x0 = chData[i];
        const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1;
        x1 = x0;
        y2 = y1;
        y1 = y0;
        chData[i] = y0;
      }
    }
  }

  // 2) 활성 RMS 측정 후 유튜브 기준(-14 LUFS 근사) 정규화 + 소프트 리미터
  //    BGM이 함께 있을 때는 원본 과증폭을 억제해 BGM이 묻히지 않도록 밸런스 조정
  if (enableNormalize) {
    let sumSq = 0;
    let activeCount = 0;
    for (const chData of channels) {
      for (let i = 0; i < chData.length; i++) {
        const v = chData[i];
        if (Math.abs(v) > 0.012) {
          sumSq += v * v;
          activeCount++;
        }
      }
    }
    if (activeCount < 64) return;

    const rms = Math.sqrt(sumSq / activeCount);
    if (rms < 0.002) return;

    const targetRms = hasBgm ? 0.12 : 0.17;
    const maxGain = hasBgm ? 3.0 : 3.5;
    const gain = Math.max(0.35, Math.min(maxGain, targetRms / rms));
    const knee = 0.85;
    const headroom = 1 - knee;

    for (const chData of channels) {
      for (let i = 0; i < chData.length; i++) {
        let v = chData[i] * gain;
        const abs = Math.abs(v);
        if (abs > knee) {
          v = Math.sign(v) * (knee + headroom * Math.tanh((abs - knee) / headroom));
        }
        chData[i] = v;
      }
    }
  }
}

/**
 * BGM 채널 RMS 자동 정규화 (곡별 음량 편차 보정 + 소프트 리미터)
 */
export function normalizeBgmChannels(channels, targetRms = 0.18) {
  if (!channels || channels.length === 0) return;

  let sumSq = 0;
  let activeCount = 0;
  for (const chData of channels) {
    for (let i = 0; i < chData.length; i++) {
      const v = chData[i];
      if (Math.abs(v) > 0.005) {
        sumSq += v * v;
        activeCount++;
      }
    }
  }
  if (activeCount < 64) return;

  const rms = Math.sqrt(sumSq / activeCount);
  if (rms < 0.002) return;

  const gain = Math.max(0.25, Math.min(3.0, targetRms / rms));
  const knee = 0.88;
  const headroom = 1 - knee;

  for (const chData of channels) {
    for (let i = 0; i < chData.length; i++) {
      let v = chData[i] * gain;
      const abs = Math.abs(v);
      if (abs > knee) {
        v = Math.sign(v) * (knee + headroom * Math.tanh((abs - knee) / headroom));
      }
      chData[i] = v;
    }
  }
}

/**
 * 채널 로고 워터마크 합성 (비율 유지, 우측 하단/상단 선택)
 */
export function drawLogoWatermark(ctx, logoImg, options = {}) {
  if (!logoImg || !logoImg.complete || !(logoImg.naturalWidth > 0)) return;
  const {
    position = 'bottom-right',
    sizePct = 10,
    opacity = 0.75,
    aspectMode = '16:9',
  } = options;

  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const base = Math.min(w, h);
  const targetPx = Math.max(24, Math.round(base * (sizePct / 100)));

  const nw = logoImg.naturalWidth;
  const nh = logoImg.naturalHeight;
  const scale = targetPx / Math.max(nw, nh);
  const logoW = Math.max(1, Math.round(nw * scale));
  const logoH = Math.max(1, Math.round(nh * scale));

  const padX = Math.round(w * 0.032);
  const padY = Math.round(h * (aspectMode === '9:16' ? 0.055 : 0.035));
  const x = w - padX - logoW;
  const y = position === 'top-right' ? padY : h - padY - logoH;

  ctx.save();
  ctx.globalAlpha = Math.max(0.05, Math.min(1, opacity));
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 6;
  ctx.drawImage(logoImg, x, y, logoW, logoH);
  ctx.restore();
}

function splitBalancedTwoLines(text) {
  const trimmed = text.trim();
  const spaces = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === ' ') spaces.push(i);
  }
  if (spaces.length === 0) {
    const mid = Math.ceil(trimmed.length / 2);
    return [trimmed.slice(0, mid), trimmed.slice(mid)];
  }
  const target = trimmed.length / 2;
  let best = spaces[0];
  let bestDist = Math.abs(best - target);
  for (const s of spaces) {
    const d = Math.abs(s - target);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return [trimmed.slice(0, best).trim(), trimmed.slice(best + 1).trim()];
}

/**
 * 유튜브용 1280x720 PNG 썸네일 생성
 * - 제목은 한 줄 자동 크기 맞춤 우선, 넘치거나 '|' 입력 시 균형 2줄 분할
 * - 로고는 하단 어두운 그라데이션 위에 그려 선명도 유지
 */
export function createThumbnailPngBlob(sourceCanvas, options = {}) {
  const {
    title = '',
    subtitle = '',
    logoImg = null,
    logoOptions = null,
    width = 1280,
    height = 720,
  } = options;

  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const ctx = out.getContext('2d');

  drawCover(ctx, sourceCanvas, sourceCanvas.width, sourceCanvas.height, width, height);

  const trimmedTitle = (title || '').trim();
  const trimmedSub = (subtitle || '').trim();

  if (trimmedTitle || trimmedSub) {
    // 텍스트 가독성을 위한 하단 어두운 그라데이션 (로고보다 아래 레이어)
    const grad = ctx.createLinearGradient(0, height * 0.42, 0, height);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.78)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, height * 0.42, width, height * 0.58);
  }

  if (logoImg) {
    drawLogoWatermark(ctx, logoImg, { ...logoOptions, aspectMode: '16:9' });
  }

  if (trimmedTitle || trimmedSub) {
    const fontFamily = "'Noto Sans KR', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif";
    const maxW = width * 0.88;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    if (trimmedSub) {
      const subSize = Math.round(height * 0.055);
      ctx.font = `700 ${subSize}px ${fontFamily}`;
      ctx.lineWidth = Math.max(5, Math.round(subSize * 0.2));
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
      ctx.fillStyle = '#fde047';
      ctx.lineJoin = 'round';
      ctx.strokeText(trimmedSub, width / 2, height - 38, maxW);
      ctx.fillText(trimmedSub, width / 2, height - 38, maxW);
    }

    if (trimmedTitle) {
      let lines;
      let titleSize;

      if (trimmedTitle.includes('|')) {
        const pipeIdx = trimmedTitle.indexOf('|');
        lines = [trimmedTitle.slice(0, pipeIdx).trim(), trimmedTitle.slice(pipeIdx + 1).trim()].filter(Boolean);
        titleSize = 74;
        while (titleSize > 40) {
          ctx.font = `900 ${titleSize}px ${fontFamily}`;
          if (lines.every((l) => ctx.measureText(l).width <= maxW)) break;
          titleSize -= 2;
        }
      } else {
        // 기본: 한 줄 자동 크기 맞춤 (79px → 46px)
        titleSize = Math.round(height * 0.11);
        let fitsOneLine = false;
        while (titleSize >= 46) {
          ctx.font = `900 ${titleSize}px ${fontFamily}`;
          if (ctx.measureText(trimmedTitle).width <= maxW) {
            fitsOneLine = true;
            break;
          }
          titleSize -= 2;
        }

        if (fitsOneLine) {
          lines = [trimmedTitle];
        } else {
          // 한 줄 최소 크기에서도 넘치면 균형 2줄 분할
          lines = splitBalancedTwoLines(trimmedTitle);
          titleSize = 64;
          while (titleSize > 38) {
            ctx.font = `900 ${titleSize}px ${fontFamily}`;
            if (lines.every((l) => ctx.measureText(l).width <= maxW)) break;
            titleSize -= 2;
          }
        }
      }

      ctx.font = `900 ${titleSize}px ${fontFamily}`;
      const lineH = titleSize * 1.18;
      const baseBottom = trimmedSub ? height - 102 : height - 56;
      ctx.lineWidth = Math.max(6, Math.round(titleSize * 0.18));
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
      ctx.fillStyle = '#ffffff';
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
      ctx.shadowBlur = 16;

      for (let i = 0; i < lines.length; i++) {
        const y = baseBottom - (lines.length - 1 - i) * lineH;
        ctx.strokeText(lines[i], width / 2, y, maxW);
        ctx.fillText(lines[i], width / 2, y, maxW);
      }
    }
  }

  return new Promise((resolve, reject) => {
    out.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('썸네일 PNG 생성에 실패했습니다.'));
    }, 'image/png');
  });
}
