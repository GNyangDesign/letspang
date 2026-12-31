import {
  loadVideoMetadata,
  generateAutoCuts,
  generateCutThumbnails,
  formatTime,
  sortVideoItemsByCreated,
  formatShortDateTime,
} from './cutEngine.js';
import { FacePrivacyEngine } from './faceEngine.js';
import {
  drawFrameForAspect,
  drawManualBlurs,
  drawTitleOverlay,
  drawLogoWatermark,
  drawVideoFade,
  createThumbnailPngBlob,
} from './postEffects.js';
import { exportCutsToMp4, computeOutputDimensions } from './exportEngine.js';

// 앱 상태
const state = {
  videos: [],
  targetMinutes: 3,
  cuts: [],
  activeCutIndex: -1,
  playAllMode: false,
  aspectMode: '16:9',
  faceBlurEnabled: true,
  faceEffect: 'blur',
  faceMinConfidence: 0.4,
  faceStrength: 12,
  faceScale: 1.3,
  faceTileScan: true,
  faceHoldMs: 750,
  bgmFile: null,
  bgmUrl: null,
  originalVolume: 1,
  bgmVolume: 0.35,
  audioNormalize: true,
  audioHighpass: true,
  videoFadeEnabled: true,
  introTitle: '',
  keepCornerTitle: true,
  logoImg: null,
  logoPosition: 'bottom-right',
  logoSizePct: 10,
  logoOpacity: 0.75,
  manualBlurMode: false,
  dragBlurRect: null,
  bestCutRankIdx: 0,
  cutsBackup: null,
};

const faceEngine = new FacePrivacyEngine();

// DOM 요소
const dropZone = document.getElementById('dropZone');
const videoInput = document.getElementById('videoInput');
const fileSummary = document.getElementById('fileSummary');
const fileCount = document.getElementById('fileCount');
const totalDurationEl = document.getElementById('totalDuration');
const fileListEl = document.getElementById('fileList');

const targetButtons = document.getElementById('targetButtons');
const rhythmPresetSelect = document.getElementById('rhythmPresetSelect');
const motionWeightCheck = document.getElementById('motionWeightCheck');
const silenceSnapCheck = document.getElementById('silenceSnapCheck');
const analyzeBtn = document.getElementById('analyzeBtn');
const cancelAnalyzeBtn = document.getElementById('cancelAnalyzeBtn');
const restoreBackupBtn = document.getElementById('restoreBackupBtn');
const analyzeStatus = document.getElementById('analyzeStatus');

const faceBlurCheck = document.getElementById('faceBlurCheck');
const faceEffectSelect = document.getElementById('faceEffectSelect');
const faceSensitivitySelect = document.getElementById('faceSensitivitySelect');
const faceStrengthRange = document.getElementById('faceStrengthRange');
const faceStrengthVal = document.getElementById('faceStrengthVal');
const faceScaleRange = document.getElementById('faceScaleRange');
const faceScaleVal = document.getElementById('faceScaleVal');
const faceTileScanCheck = document.getElementById('faceTileScanCheck');
const faceHoldSelect = document.getElementById('faceHoldSelect');
const faceEngineStatus = document.getElementById('faceEngineStatus');

const bgmInput = document.getElementById('bgmInput');
const bgmRemoveBtn = document.getElementById('bgmRemoveBtn');
const bgmStatus = document.getElementById('bgmStatus');
const originalVolRange = document.getElementById('originalVolRange');
const originalVolVal = document.getElementById('originalVolVal');
const bgmVolRange = document.getElementById('bgmVolRange');
const bgmVolVal = document.getElementById('bgmVolVal');
const audioNormalizeCheck = document.getElementById('audioNormalizeCheck');
const audioHighpassCheck = document.getElementById('audioHighpassCheck');

const introTitleInput = document.getElementById('introTitleInput');
const keepCornerTitleCheck = document.getElementById('keepCornerTitleCheck');
const logoPreview = document.getElementById('logoPreview');
const logoInput = document.getElementById('logoInput');
const logoRemoveBtn = document.getElementById('logoRemoveBtn');
const logoStatus = document.getElementById('logoStatus');
const logoPositionSelect = document.getElementById('logoPositionSelect');
const logoSizeRange = document.getElementById('logoSizeRange');
const logoSizeVal = document.getElementById('logoSizeVal');
const logoOpacityRange = document.getElementById('logoOpacityRange');
const logoOpacityVal = document.getElementById('logoOpacityVal');
const videoFadeCheck = document.getElementById('videoFadeCheck');
const saveCurrentThumbBtn = document.getElementById('saveCurrentThumbBtn');
const saveBestThumbBtn = document.getElementById('saveBestThumbBtn');

const sourceVideo = document.getElementById('sourceVideo');
const bgmAudio = document.getElementById('bgmAudio');
const previewCanvas = document.getElementById('previewCanvas');
const ctx = previewCanvas.getContext('2d');
const emptyOverlay = document.getElementById('emptyOverlay');
const currentCutLabel = document.getElementById('currentCutLabel');
const previewTime = document.getElementById('previewTime');

const playCutBtn = document.getElementById('playCutBtn');
const playAllBtn = document.getElementById('playAllBtn');
const pauseBtn = document.getElementById('pauseBtn');
const manualBlurModeBtn = document.getElementById('manualBlurModeBtn');
const clearManualBlurBtn = document.getElementById('clearManualBlurBtn');
const cutSubtitleInput = document.getElementById('cutSubtitleInput');
const clearCutSubtitleBtn = document.getElementById('clearCutSubtitleBtn');
const muteCheck = document.getElementById('muteCheck');

const exportAspectSelect = document.getElementById('exportAspectSelect');
const exportResolutionSelect = document.getElementById('exportResolutionSelect');
const exportQualitySelect = document.getElementById('exportQualitySelect');
const exportMp4Btn = document.getElementById('exportMp4Btn');
const cancelExportBtn = document.getElementById('cancelExportBtn');
const exportProgressWrap = document.getElementById('exportProgressWrap');
const exportProgressFill = document.getElementById('exportProgressFill');
const exportProgressMsg = document.getElementById('exportProgressMsg');
const exportProgressPct = document.getElementById('exportProgressPct');

let analyzeAbortController = null;
let exportAbortController = null;

const cutSummary = document.getElementById('cutSummary');
const timelineBar = document.getElementById('timelineBar');
const cutList = document.getElementById('cutList');

// 초기화
faceEngine.init((msg) => {
  faceEngineStatus.textContent = msg;
});

function getFaceOptions() {
  return {
    effect: state.faceEffect,
    minConfidence: state.faceMinConfidence,
    strength: state.faceStrength,
    scale: state.faceScale,
    tileScan: state.faceTileScan,
    holdMs: state.faceHoldMs,
    aspectMode: state.aspectMode,
  };
}

function getTitleOptions() {
  return {
    introTitle: state.introTitle,
    introDurationSec: 3.0,
    keepCornerTitle: state.keepCornerTitle,
    aspectMode: state.aspectMode,
  };
}

function getLogoOptions() {
  return {
    position: state.logoPosition,
    sizePct: state.logoSizePct,
    opacity: state.logoOpacity,
    aspectMode: state.aspectMode,
  };
}

const LOGO_STORAGE_KEY = 'ultra_rough_cut_logo_v1';

function applyLogoDataUrl(dataUrl, statusText) {
  const img = new Image();
  img.onload = () => {
    state.logoImg = img;
    logoPreview.src = dataUrl;
    logoPreview.classList.remove('hidden');
    logoRemoveBtn.classList.remove('hidden');
    logoStatus.textContent = statusText;
  };
  img.onerror = () => {
    state.logoImg = null;
    logoPreview.classList.add('hidden');
    logoRemoveBtn.classList.add('hidden');
  };
  img.src = dataUrl;
}

function loadSavedLogo() {
  try {
    const saved = localStorage.getItem(LOGO_STORAGE_KEY);
    if (saved) {
      applyLogoDataUrl(saved, '저장된 채널 로고 자동 로드됨');
    }
  } catch {
    // ignore storage errors
  }
}

loadSavedLogo();

function getEffectiveCutDuration(cut) {
  return cut.duration / Math.max(1, Number(cut.speed) || 1);
}

const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

function isVideoFile(file) {
  if (!file) return false;
  return (file.type && file.type.startsWith('video/')) || VIDEO_EXT_RE.test(file.name || '');
}

// 파일 추가 처리
async function handleFiles(fileList) {
  if (analyzeAbortController || exportAbortController) return;
  if (!fileList || fileList.length === 0) return;
  const files = Array.from(fileList).filter(isVideoFile);
  if (files.length === 0) {
    analyzeStatus.textContent = '지원되는 영상 파일(MP4, MOV, WebM 등)만 불러올 수 있습니다.';
    return;
  }

  analyzeStatus.textContent = '영상 메타데이터 및 생성 시각 분석 중...';
  const prevVideos = [...state.videos];
  let loadedCount = 0;
  for (const file of files) {
    try {
      const meta = await loadVideoMetadata(file);
      state.videos.push(meta);
      loadedCount++;
    } catch (err) {
      console.error(err);
    }
  }
  if (loadedCount > 0) {
    state.videos = sortVideoItemsByCreated(state.videos);
    if (state.cuts.length > 0) {
      for (const cut of state.cuts) {
        const oldItem = prevVideos[cut.fileIndex];
        const nextIdx = oldItem ? state.videos.indexOf(oldItem) : -1;
        if (nextIdx >= 0) cut.fileIndex = nextIdx;
      }
      renderCuts();
    }
  }
  renderFileList();
  analyzeStatus.textContent =
    loadedCount > 0
      ? `자동 컷 계산 준비 완료 (생성 시각 순 정렬 · 총 ${state.videos.length}개)`
      : '영상 메타데이터를 읽지 못했습니다. 코덱(H.264/MP4)을 확인해 주세요.';
}

function getTotalCutsDuration() {
  return state.cuts.reduce((acc, c) => acc + getEffectiveCutDuration(c), 0);
}

function getCutTimelineOffset(index) {
  let offset = 0;
  for (let i = 0; i < index && i < state.cuts.length; i++) {
    offset += getEffectiveCutDuration(state.cuts[i]);
  }
  return offset;
}

function syncBgmPosition(index, force = false) {
  if (!state.bgmUrl || !bgmAudio.duration || !Number.isFinite(bgmAudio.duration)) return;
  const expected = getCutTimelineOffset(index) % bgmAudio.duration;
  if (force || Math.abs(bgmAudio.currentTime - expected) > 0.35) {
    bgmAudio.currentTime = expected;
  }
}

function syncPreviewCanvasSize() {
  const out = computeOutputDimensions(
    state.videos,
    state.cuts,
    exportResolutionSelect.value,
    state.aspectMode
  );
  const maxDim = 1280;
  const scale = Math.min(1, maxDim / Math.max(out.width, out.height));
  let pw = Math.round(out.width * scale);
  let ph = Math.round(out.height * scale);
  pw = Math.max(2, pw % 2 === 0 ? pw : pw + 1);
  ph = Math.max(2, ph % 2 === 0 ? ph : ph + 1);
  if (previewCanvas.width !== pw || previewCanvas.height !== ph) {
    previewCanvas.width = pw;
    previewCanvas.height = ph;
    faceEngine.invalidateCache();
  }
}

function updateManualBlurButtons() {
  const activeCut = state.cuts[state.activeCutIndex];
  const hasBlurs = Boolean(activeCut?.manualBlurs?.length);
  clearManualBlurBtn.classList.toggle('hidden', !hasBlurs);
  manualBlurModeBtn.classList.toggle('active', state.manualBlurMode);
  previewCanvas.classList.toggle('drawing-blur', state.manualBlurMode);
}

function syncCutSubtitleInput() {
  const activeCut = state.cuts[state.activeCutIndex];
  if (!activeCut) {
    cutSubtitleInput.value = '';
    cutSubtitleInput.disabled = true;
    clearCutSubtitleBtn.classList.add('hidden');
    return;
  }
  cutSubtitleInput.disabled = false;
  cutSubtitleInput.value = activeCut.subtitle || '';
  clearCutSubtitleBtn.classList.toggle('hidden', !(activeCut.subtitle || '').trim());
}

function clearCutsState(statusMsg) {
  state.playAllMode = false;
  state.manualBlurMode = false;
  state.dragBlurRect = null;
  sourceVideo.pause();
  bgmAudio.pause();
  bgmAudio.volume = state.bgmVolume;
  sourceVideo.removeAttribute('src');
  sourceVideo.load();
  faceEngine.resetTracking();

  state.cuts = [];
  state.activeCutIndex = -1;
  state.bestCutRankIdx = 0;
  ctx.fillStyle = '#07080b';
  ctx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);

  playCutBtn.disabled = true;
  playAllBtn.disabled = true;
  pauseBtn.disabled = true;
  manualBlurModeBtn.disabled = true;
  saveCurrentThumbBtn.disabled = true;
  saveBestThumbBtn.disabled = true;
  exportMp4Btn.disabled = true;
  updateManualBlurButtons();
  syncCutSubtitleInput();
  emptyOverlay.classList.remove('hidden');
  currentCutLabel.textContent = '프리뷰 대기 중';
  previewTime.textContent = '00:00.0 / 00:00.0';
  if (statusMsg) analyzeStatus.textContent = statusMsg;
  renderCuts();
}

function renderFileList() {
  fileListEl.innerHTML = '';
  const totalSec = state.videos.reduce((acc, v) => acc + v.duration, 0);

  if (state.videos.length === 0) {
    fileSummary.classList.add('hidden');
    analyzeBtn.disabled = true;
    return;
  }

  fileSummary.classList.remove('hidden');
  fileCount.textContent = String(state.videos.length);
  totalDurationEl.textContent = formatTime(totalSec);
  analyzeBtn.disabled =
    state.videos.length === 0 || Boolean(analyzeAbortController) || Boolean(exportAbortController);

  state.videos.forEach((v, idx) => {
    const li = document.createElement('li');
    li.className = 'file-item';

    const metaDiv = document.createElement('div');
    metaDiv.className = 'file-meta';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.title = v.file.name;
    nameSpan.textContent = `${idx + 1}. ${v.file.name}`;

    const durSpan = document.createElement('span');
    durSpan.className = 'file-dur';
    const dateStr = formatShortDateTime(v.createdAtMs);
    durSpan.textContent = dateStr
      ? `${dateStr} · ${formatTime(v.duration)} · ${v.width}x${v.height}`
      : `${formatTime(v.duration)} · ${v.width}x${v.height}`;

    metaDiv.append(nameSpan, durSpan);

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'file-actions';

    const buttons = [
      { act: 'up', label: '↑', disabled: idx === 0 },
      { act: 'down', label: '↓', disabled: idx === state.videos.length - 1 },
      { act: 'del', label: '✕', disabled: false },
    ];
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-btn';
      btn.dataset.act = b.act;
      btn.dataset.idx = String(idx);
      btn.disabled = b.disabled;
      btn.textContent = b.label;
      actionsDiv.appendChild(btn);
    }

    li.append(metaDiv, actionsDiv);
    fileListEl.appendChild(li);
  });
}

fileListEl.addEventListener('click', (e) => {
  if (analyzeAbortController || exportAbortController) return;
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const idx = Number(btn.dataset.idx);
  const act = btn.dataset.act;

  if (act === 'up' && idx > 0) {
    [state.videos[idx - 1], state.videos[idx]] = [state.videos[idx], state.videos[idx - 1]];
    for (const cut of state.cuts) {
      if (cut.fileIndex === idx) cut.fileIndex = idx - 1;
      else if (cut.fileIndex === idx - 1) cut.fileIndex = idx;
    }
    if (state.cuts.length > 0) {
      syncPreviewCanvasSize();
      renderCuts();
    }
  } else if (act === 'down' && idx < state.videos.length - 1) {
    [state.videos[idx + 1], state.videos[idx]] = [state.videos[idx], state.videos[idx + 1]];
    for (const cut of state.cuts) {
      if (cut.fileIndex === idx) cut.fileIndex = idx + 1;
      else if (cut.fileIndex === idx + 1) cut.fileIndex = idx;
    }
    if (state.cuts.length > 0) {
      syncPreviewCanvasSize();
      renderCuts();
    }
  } else if (act === 'del') {
    const removedUrl = state.videos[idx]?.url;
    state.videos.splice(idx, 1);

    if (state.cuts.length > 0) {
      const remainingCuts = state.cuts
        .filter((c) => c.fileIndex !== idx)
        .map((c, newIdx) => ({
          ...c,
          id: newIdx + 1,
          fileIndex: c.fileIndex > idx ? c.fileIndex - 1 : c.fileIndex,
        }));

      if (remainingCuts.length === 0) {
        clearCutsState('영상이 삭제되어 컷 목록이 초기화되었습니다.');
      } else {
        state.cuts = remainingCuts;
        state.activeCutIndex = Math.max(0, Math.min(state.activeCutIndex, state.cuts.length - 1));
        syncPreviewCanvasSize();
        renderCuts();
        selectCut(state.activeCutIndex, false);
        analyzeStatus.textContent = `영상 삭제됨 · ${state.cuts.length}개 컷 유지`;
      }
    } else if (removedUrl && sourceVideo.src === removedUrl) {
      sourceVideo.pause();
      sourceVideo.removeAttribute('src');
      sourceVideo.load();
    }

    if (removedUrl) {
      URL.revokeObjectURL(removedUrl);
    }
    if (state.videos.length === 0) {
      state.cutsBackup = null;
      updateRestoreBackupBtn();
    }
  }
  renderFileList();
});

dropZone.addEventListener('click', () => videoInput.click());
videoInput.addEventListener('change', (e) => {
  handleFiles(e.target.files);
  videoInput.value = '';
});

// 브라우저 기본 드롭(새 탭 열기) 전역 차단
window.addEventListener('dragover', (e) => {
  e.preventDefault();
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
});

dropZone.addEventListener('dragenter', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', (e) => {
  e.preventDefault();
  e.stopPropagation();
  dropZone.classList.remove('dragover');
});
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  dropZone.classList.remove('dragover');
  const files = e.dataTransfer?.files;
  if (files && files.length > 0) {
    handleFiles(files);
  }
});

// 목표 길이 버튼
targetButtons.addEventListener('click', (e) => {
  const btn = e.target.closest('.target-btn');
  if (!btn) return;
  targetButtons.querySelectorAll('.target-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  state.targetMinutes = Number(btn.dataset.minutes);
});

// 얼굴 자동 가림(블러/모자이크) 옵션
faceBlurCheck.addEventListener('change', (e) => {
  state.faceBlurEnabled = e.target.checked;
});

faceEffectSelect.addEventListener('change', (e) => {
  state.faceEffect = e.target.value;
});

faceSensitivitySelect.addEventListener('change', (e) => {
  state.faceMinConfidence = Number(e.target.value);
  faceEngine.invalidateCache();
});

faceStrengthRange.addEventListener('input', (e) => {
  state.faceStrength = Number(e.target.value);
  faceStrengthVal.textContent = String(state.faceStrength);
});

faceScaleRange.addEventListener('input', (e) => {
  state.faceScale = Number(e.target.value);
  faceScaleVal.textContent = state.faceScale.toFixed(2);
});

faceTileScanCheck.addEventListener('change', (e) => {
  state.faceTileScan = e.target.checked;
  faceEngine.invalidateCache();
});

faceHoldSelect.addEventListener('change', (e) => {
  state.faceHoldMs = Number(e.target.value);
});

muteCheck.addEventListener('change', (e) => {
  sourceVideo.muted = e.target.checked;
  bgmAudio.muted = e.target.checked;
});

// BGM 선택 / 제거 / 볼륨 조절
bgmInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (state.bgmUrl) URL.revokeObjectURL(state.bgmUrl);
  state.bgmFile = file;
  state.bgmUrl = URL.createObjectURL(file);
  bgmAudio.src = state.bgmUrl;
  bgmAudio.load();
  bgmAudio.volume = state.bgmVolume;
  bgmAudio.muted = muteCheck.checked;
  bgmRemoveBtn.classList.remove('hidden');
  bgmStatus.textContent = `로드 중: ${file.name}`;
  bgmAudio.onloadedmetadata = () => {
    bgmStatus.textContent = `${file.name} (${formatTime(bgmAudio.duration)}) · 자동 반복`;
    if (!sourceVideo.paused && state.activeCutIndex >= 0 && state.cuts[state.activeCutIndex]) {
      const cut = state.cuts[state.activeCutIndex];
      const speed = Math.max(1, Number(cut.speed) || 1);
      const relCur = Math.max(0, (sourceVideo.currentTime - cut.start) / speed);
      const timelineSec = getCutTimelineOffset(state.activeCutIndex) + relCur;
      if (bgmAudio.duration && Number.isFinite(bgmAudio.duration)) {
        bgmAudio.currentTime = timelineSec % bgmAudio.duration;
      }
      bgmAudio.play().catch(() => {});
    }
  };
  bgmAudio.onerror = () => {
    if (state.bgmUrl) URL.revokeObjectURL(state.bgmUrl);
    state.bgmFile = null;
    state.bgmUrl = null;
    bgmAudio.removeAttribute('src');
    bgmAudio.load();
    bgmRemoveBtn.classList.add('hidden');
    bgmStatus.textContent = `BGM 로드 실패: ${file.name} (브라우저에서 지원하지 않는 오디오 형식)`;
  };
  bgmInput.value = '';
});

bgmRemoveBtn.addEventListener('click', () => {
  bgmAudio.pause();
  bgmAudio.removeAttribute('src');
  bgmAudio.load();
  if (state.bgmUrl) URL.revokeObjectURL(state.bgmUrl);
  state.bgmFile = null;
  state.bgmUrl = null;
  bgmRemoveBtn.classList.add('hidden');
  bgmStatus.textContent = 'BGM 미선택 (원본 소리만 출력 · 자동 반복 및 엔딩 2초 페이드 지원)';
});

originalVolRange.addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  state.originalVolume = pct / 100;
  originalVolVal.textContent = String(pct);
  sourceVideo.volume = state.originalVolume;
});

bgmVolRange.addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  state.bgmVolume = pct / 100;
  bgmVolVal.textContent = String(pct);
  bgmAudio.volume = state.bgmVolume;
});

audioNormalizeCheck.addEventListener('change', (e) => {
  state.audioNormalize = e.target.checked;
});

audioHighpassCheck.addEventListener('change', (e) => {
  state.audioHighpass = e.target.checked;
});

introTitleInput.addEventListener('input', (e) => {
  state.introTitle = e.target.value;
});

keepCornerTitleCheck.addEventListener('change', (e) => {
  state.keepCornerTitle = e.target.checked;
});

cutSubtitleInput.addEventListener('input', (e) => {
  const cut = state.cuts[state.activeCutIndex];
  if (!cut) return;
  cut.subtitle = e.target.value;
  clearCutSubtitleBtn.classList.toggle('hidden', !cut.subtitle.trim());
  renderCuts();
});

clearCutSubtitleBtn.addEventListener('click', () => {
  const cut = state.cuts[state.activeCutIndex];
  if (!cut) return;
  cut.subtitle = '';
  syncCutSubtitleInput();
  renderCuts();
  cutSubtitleInput.focus();
});

logoInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const objUrl = URL.createObjectURL(file);
  const rawImg = new Image();
  rawImg.onload = () => {
    try {
      const MAX_SIDE = 512;
      const scale = Math.min(1, MAX_SIDE / Math.max(rawImg.naturalWidth || 1, rawImg.naturalHeight || 1));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round((rawImg.naturalWidth || 256) * scale));
      c.height = Math.max(1, Math.round((rawImg.naturalHeight || 256) * scale));
      c.getContext('2d').drawImage(rawImg, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/png');
      let persisted = true;
      try {
        localStorage.setItem(LOGO_STORAGE_KEY, dataUrl);
      } catch {
        persisted = false;
      }
      applyLogoDataUrl(
        dataUrl,
        persisted ? `${file.name} (브라우저 자동 저장됨)` : `${file.name} (이번 세션 적용)`
      );
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  };
  rawImg.onerror = () => {
    URL.revokeObjectURL(objUrl);
    logoStatus.textContent = '로고 이미지를 읽지 못했습니다.';
  };
  rawImg.src = objUrl;
  logoInput.value = '';
});

logoRemoveBtn.addEventListener('click', () => {
  state.logoImg = null;
  logoPreview.removeAttribute('src');
  logoPreview.classList.add('hidden');
  logoRemoveBtn.classList.add('hidden');
  logoStatus.textContent = '로고 미선택 (선택 시 브라우저에 자동 저장)';
  try {
    localStorage.removeItem(LOGO_STORAGE_KEY);
  } catch {
    // ignore
  }
});

logoPositionSelect.addEventListener('change', (e) => {
  state.logoPosition = e.target.value;
});

logoSizeRange.addEventListener('input', (e) => {
  state.logoSizePct = Number(e.target.value);
  logoSizeVal.textContent = String(state.logoSizePct);
});

logoOpacityRange.addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  state.logoOpacity = pct / 100;
  logoOpacityVal.textContent = String(pct);
});

videoFadeCheck.addEventListener('change', (e) => {
  state.videoFadeEnabled = e.target.checked;
});

exportAspectSelect.addEventListener('change', (e) => {
  state.aspectMode = e.target.value;
  syncPreviewCanvasSize();
  faceEngine.invalidateCache();
});

exportResolutionSelect.addEventListener('change', () => {
  syncPreviewCanvasSize();
});

function createCutsSnapshot() {
  return {
    cuts: state.cuts.map((c) => ({
      ...c,
      manualBlurs: Array.isArray(c.manualBlurs) ? c.manualBlurs.map((b) => ({ ...b })) : [],
      videoRef: state.videos[c.fileIndex] || null,
    })),
    activeCutIndex: state.activeCutIndex,
    totalDuration: getTotalCutsDuration(),
    savedAt: new Date(),
  };
}

function updateRestoreBackupBtn() {
  const backup = state.cutsBackup;
  if (!backup || !Array.isArray(backup.cuts) || backup.cuts.length === 0) {
    restoreBackupBtn.classList.add('hidden');
    return;
  }
  const hh = String(backup.savedAt.getHours()).padStart(2, '0');
  const mm = String(backup.savedAt.getMinutes()).padStart(2, '0');
  restoreBackupBtn.textContent = `↩ 이전 컷 복원 (${backup.cuts.length}개 · ${formatTime(backup.totalDuration)} · ${hh}:${mm})`;
  restoreBackupBtn.disabled = Boolean(analyzeAbortController || exportAbortController);
  restoreBackupBtn.classList.remove('hidden');
}

function restoreCutsBackup() {
  if (analyzeAbortController || exportAbortController) return;
  const backup = state.cutsBackup;
  if (!backup || !Array.isArray(backup.cuts) || backup.cuts.length === 0) return;

  const restored = [];
  for (const item of backup.cuts) {
    let nextFileIdx = item.videoRef ? state.videos.indexOf(item.videoRef) : -1;
    if (nextFileIdx < 0 && item.url) {
      nextFileIdx = state.videos.findIndex((v) => v.url === item.url);
    }
    if (nextFileIdx < 0) continue;
    const { videoRef, ...cutData } = item;
    restored.push({
      ...cutData,
      fileIndex: nextFileIdx,
      manualBlurs: Array.isArray(cutData.manualBlurs)
        ? cutData.manualBlurs.map((b) => ({ ...b }))
        : [],
    });
  }

  if (restored.length === 0) {
    state.cutsBackup = null;
    updateRestoreBackupBtn();
    analyzeStatus.textContent = '백업된 컷의 원본 영상이 모두 삭제되어 복원할 수 없습니다.';
    return;
  }

  restored.forEach((c, i) => {
    c.id = i + 1;
  });

  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();
  bgmAudio.volume = state.bgmVolume;

  const currentSnapshot = state.cuts.length > 0 ? createCutsSnapshot() : null;
  state.cuts = restored;
  state.cutsBackup = currentSnapshot;
  state.bestCutRankIdx = 0;

  syncPreviewCanvasSize();
  renderCuts();
  const targetActive = Math.max(0, Math.min(backup.activeCutIndex ?? 0, state.cuts.length - 1));
  selectCut(targetActive, false);

  playCutBtn.disabled = false;
  playAllBtn.disabled = false;
  pauseBtn.disabled = false;
  manualBlurModeBtn.disabled = false;
  saveCurrentThumbBtn.disabled = false;
  saveBestThumbBtn.disabled = false;
  exportMp4Btn.disabled = false;
  emptyOverlay.classList.add('hidden');
  updateRestoreBackupBtn();
  analyzeStatus.textContent = `이전 컷 복원 완료 (${state.cuts.length}개 컷 · 다시 누르면 방금 컷으로 전환)`;
}

restoreBackupBtn.addEventListener('click', restoreCutsBackup);

cancelAnalyzeBtn.addEventListener('click', () => {
  if (!analyzeAbortController) return;
  analyzeAbortController.abort();
  cancelAnalyzeBtn.disabled = true;
  analyzeStatus.textContent = '자동 컷 계산 중단 중...';
});

// 자동 컷 계산 실행 (방식 A: 확인 팝업 없이 즉시 실행 · 중단 및 자동 백업 지원)
analyzeBtn.addEventListener('click', async () => {
  if (state.videos.length === 0 || analyzeAbortController || exportAbortController) return;

  const controller = new AbortController();
  const { signal } = controller;
  analyzeAbortController = controller;

  analyzeBtn.disabled = true;
  exportMp4Btn.disabled = true;
  restoreBackupBtn.disabled = true;
  cancelAnalyzeBtn.disabled = false;
  cancelAnalyzeBtn.classList.remove('hidden');

  const onProgress = (msg) => {
    if (!signal.aborted) {
      analyzeStatus.textContent = msg;
    }
  };

  try {
    const nextCuts = await generateAutoCuts(state.videos, {
      targetMinutes: state.targetMinutes,
      rhythmPreset: rhythmPresetSelect.value,
      enableMotionWeight: motionWeightCheck.checked,
      enableSilenceSnap: silenceSnapCheck.checked,
      signal,
      onProgress,
    });

    if (signal.aborted) {
      const abortErr = new Error('자동 컷 계산이 중단되었습니다.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (nextCuts.length > 0) {
      await generateCutThumbnails(nextCuts, onProgress, signal);
    }

    if (signal.aborted) {
      const abortErr = new Error('자동 컷 계산이 중단되었습니다.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (nextCuts.length === 0) {
      if (state.cuts.length > 0) {
        state.cutsBackup = createCutsSnapshot();
      }
      clearCutsState('생성된 컷이 없습니다.');
      return;
    }

    state.playAllMode = false;
    sourceVideo.pause();
    bgmAudio.pause();
    bgmAudio.volume = state.bgmVolume;

    const hadExisting = state.cuts.length > 0;
    if (hadExisting) {
      state.cutsBackup = createCutsSnapshot();
    }

    state.cuts = nextCuts;
    syncPreviewCanvasSize();
    state.bestCutRankIdx = 0;
    renderCuts();
    selectCut(0, false);
    playCutBtn.disabled = false;
    playAllBtn.disabled = false;
    pauseBtn.disabled = false;
    manualBlurModeBtn.disabled = false;
    saveCurrentThumbBtn.disabled = false;
    saveBestThumbBtn.disabled = false;
    exportMp4Btn.disabled = false;
    emptyOverlay.classList.add('hidden');

    analyzeStatus.textContent = hadExisting
      ? `완료: ${state.cuts.length}개 컷 생성됨 (이전 컷 자동 백업됨)`
      : `완료: ${state.cuts.length}개 컷 생성됨`;
  } catch (err) {
    if (err?.name === 'AbortError') {
      analyzeStatus.textContent =
        state.cuts.length > 0
          ? `자동 컷 계산 중단됨 (기존 ${state.cuts.length}개 컷 유지)`
          : '자동 컷 계산이 중단되었습니다.';
    } else {
      console.error(err);
      analyzeStatus.textContent = `오류: ${err.message}`;
    }
  } finally {
    analyzeAbortController = null;
    analyzeBtn.disabled = state.videos.length === 0 || Boolean(exportAbortController);
    exportMp4Btn.disabled = state.cuts.length === 0 || Boolean(exportAbortController);
    cancelAnalyzeBtn.disabled = false;
    cancelAnalyzeBtn.classList.add('hidden');
    updateRestoreBackupBtn();
  }
});

function renumberCuts() {
  state.cuts.forEach((c, i) => {
    c.id = i + 1;
  });
}

function trimCut(idx, edge, deltaSec) {
  if (analyzeAbortController || exportAbortController) return;
  const cut = state.cuts[idx];
  if (!cut) return;
  const videoMeta = state.videos[cut.fileIndex];
  const maxDur = videoMeta?.duration || cut.end;
  const MIN_CUT_LEN = 0.5;

  if (edge === 'start') {
    const nextStart = Math.max(0, Math.min(cut.end - MIN_CUT_LEN, cut.start + deltaSec));
    cut.start = Number(nextStart.toFixed(2));
  } else {
    const nextEnd = Math.min(maxDur, Math.max(cut.start + MIN_CUT_LEN, cut.end + deltaSec));
    cut.end = Number(nextEnd.toFixed(2));
  }
  cut.duration = Number((cut.end - cut.start).toFixed(2));
  cut.snapped = false;

  renderCuts();
  if (state.activeCutIndex === idx) {
    currentCutLabel.textContent = `컷 #${cut.id} / ${state.cuts.length} · ${cut.fileName}`;
    if (sourceVideo.currentTime < cut.start || sourceVideo.currentTime > cut.end) {
      sourceVideo.currentTime = edge === 'start' ? cut.start : Math.max(cut.start, cut.end - 0.1);
    }
  }
}

function moveCut(idx, dir) {
  if (analyzeAbortController || exportAbortController) return;
  const targetIdx = idx + dir;
  if (targetIdx < 0 || targetIdx >= state.cuts.length) return;

  [state.cuts[idx], state.cuts[targetIdx]] = [state.cuts[targetIdx], state.cuts[idx]];
  renumberCuts();

  if (state.activeCutIndex === idx) {
    state.activeCutIndex = targetIdx;
  } else if (state.activeCutIndex === targetIdx) {
    state.activeCutIndex = idx;
  }

  if (idx === 0 || targetIdx === 0) {
    syncPreviewCanvasSize();
  }
  state.bestCutRankIdx = 0;
  renderCuts();
  const activeCut = state.cuts[state.activeCutIndex];
  if (activeCut) {
    currentCutLabel.textContent = `컷 #${activeCut.id} / ${state.cuts.length} · ${activeCut.fileName}`;
  }
}

function deleteCut(idx) {
  if (analyzeAbortController || exportAbortController) return;
  if (idx < 0 || idx >= state.cuts.length) return;

  state.cuts.splice(idx, 1);
  if (state.cuts.length === 0) {
    clearCutsState('모든 컷이 삭제되었습니다.');
    return;
  }
  renumberCuts();
  state.bestCutRankIdx = 0;
  const nextActive = Math.max(0, Math.min(state.activeCutIndex, state.cuts.length - 1));
  syncPreviewCanvasSize();
  renderCuts();
  selectCut(nextActive, false);
}

function cycleCutSpeed(idx) {
  if (analyzeAbortController || exportAbortController) return;
  const cut = state.cuts[idx];
  if (!cut) return;
  const speeds = [1, 2, 4];
  const curIdx = speeds.indexOf(Number(cut.speed) || 1);
  cut.speed = speeds[(curIdx + 1) % speeds.length];
  if (state.activeCutIndex === idx) {
    sourceVideo.playbackRate = cut.speed;
    sourceVideo.muted = muteCheck.checked || cut.speed > 1;
  }
  renderCuts();
}

function renderCuts() {
  timelineBar.innerHTML = '';
  cutList.innerHTML = '';

  const totalCutDur = getTotalCutsDuration();
  cutSummary.textContent = `${state.cuts.length}개 컷 · 예상 길이 ${formatTime(totalCutDur)}`;

  state.cuts.forEach((cut, idx) => {
    const speed = Math.max(1, Number(cut.speed) || 1);
    const effDur = getEffectiveCutDuration(cut);

    const seg = document.createElement('div');
    seg.className = 'timeline-seg';
    if (idx === state.activeCutIndex) seg.classList.add('active');
    seg.style.flex = String(Math.max(0.5, effDur));
    seg.title = `컷 #${cut.id} (${formatTime(cut.start)} ~ ${formatTime(cut.end)}${speed > 1 ? ` · ${speed}x` : ''})`;
    seg.dataset.idx = String(idx);
    seg.addEventListener('click', () => selectCut(idx, true));
    timelineBar.appendChild(seg);

    const card = document.createElement('div');
    card.className = 'cut-item';
    if (idx === state.activeCutIndex) card.classList.add('active');
    card.dataset.idx = String(idx);

    const topRow = document.createElement('div');
    topRow.className = 'cut-item-top';

    const titleSpan = document.createElement('span');
    titleSpan.textContent =
      speed > 1
        ? `컷 #${cut.id} (${effDur.toFixed(1)}s · ${speed}x)`
        : `컷 #${cut.id} (${cut.duration.toFixed(1)}s)`;

    const badgesDiv = document.createElement('div');
    badgesDiv.className = 'cut-badges';

    const motionBadge = document.createElement('span');
    motionBadge.className = `motion-badge motion-${cut.motionCode}`;
    motionBadge.textContent = cut.motionLabel;
    badgesDiv.appendChild(motionBadge);

    if (cut.snapped) {
      const snapBadge = document.createElement('span');
      snapBadge.className = 'cut-snap-badge';
      snapBadge.textContent = '무음 스냅';
      badgesDiv.appendChild(snapBadge);
    }

    topRow.append(titleSpan, badgesDiv);

    const hasSubtitle = Boolean((cut.subtitle || '').trim());
    let thumbWrap = null;
    if (cut.thumbnail || speed > 1 || cut.manualBlurs?.length || hasSubtitle) {
      thumbWrap = document.createElement('div');
      thumbWrap.className = 'cut-thumb-wrap';
      if (cut.thumbnail) {
        const img = document.createElement('img');
        img.className = 'cut-thumb';
        img.src = cut.thumbnail;
        img.alt = `컷 #${cut.id}`;
        img.loading = 'lazy';
        thumbWrap.appendChild(img);
      }
      if (speed > 1 || cut.manualBlurs?.length || hasSubtitle) {
        const tagsDiv = document.createElement('div');
        tagsDiv.className = 'cut-thumb-tags';
        if (speed > 1) {
          const spTag = document.createElement('span');
          spTag.className = 'cut-mini-tag';
          spTag.textContent = `${speed}x`;
          tagsDiv.appendChild(spTag);
        }
        if (cut.manualBlurs?.length) {
          const mbTag = document.createElement('span');
          mbTag.className = 'cut-mini-tag';
          mbTag.textContent = `블러 ${cut.manualBlurs.length}`;
          tagsDiv.appendChild(mbTag);
        }
        if (hasSubtitle) {
          const subTag = document.createElement('span');
          subTag.className = 'cut-mini-tag';
          subTag.textContent = '자막';
          tagsDiv.appendChild(subTag);
        }
        thumbWrap.appendChild(tagsDiv);
      }
    }

    const timeDiv = document.createElement('div');
    timeDiv.textContent = `${formatTime(cut.start)} ~ ${formatTime(cut.end)}`;

    let subPreviewDiv = null;
    if (hasSubtitle) {
      subPreviewDiv = document.createElement('div');
      subPreviewDiv.className = 'cut-item-sub';
      subPreviewDiv.title = cut.subtitle.trim();
      subPreviewDiv.textContent = `💬 ${cut.subtitle.trim()}`;
    }

    const fileDiv = document.createElement('div');
    fileDiv.className = 'cut-item-file';
    fileDiv.title = cut.fileName;
    fileDiv.textContent = cut.fileName;

    const editBar = document.createElement('div');
    editBar.className = 'cut-edit-bar';

    const makeMiniBtn = (
      label,
      title,
      onClick,
      { disabled = false, danger = false, active = false } = {}
    ) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cut-mini-btn';
      if (danger) b.classList.add('danger');
      if (active) b.classList.add('active');
      b.textContent = label;
      b.title = title;
      b.disabled = disabled;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        onClick();
      });
      return b;
    };

    const trimGroup = document.createElement('div');
    trimGroup.className = 'cut-edit-group';

    const startLabel = document.createElement('span');
    startLabel.className = 'cut-edit-label';
    startLabel.textContent = '시작';
    trimGroup.append(
      startLabel,
      makeMiniBtn('-', '시작 -0.5초', () => trimCut(idx, 'start', -0.5)),
      makeMiniBtn('+', '시작 +0.5초', () => trimCut(idx, 'start', 0.5))
    );

    const endLabel = document.createElement('span');
    endLabel.className = 'cut-edit-label';
    endLabel.textContent = '끝';
    trimGroup.append(
      endLabel,
      makeMiniBtn('-', '끝 -0.5초', () => trimCut(idx, 'end', -0.5)),
      makeMiniBtn('+', '끝 +0.5초', () => trimCut(idx, 'end', 0.5))
    );

    const orderGroup = document.createElement('div');
    orderGroup.className = 'cut-edit-group';
    orderGroup.append(
      makeMiniBtn(`${speed}x`, '배속 전환 (1x → 2x → 4x)', () => cycleCutSpeed(idx), {
        active: speed > 1,
      }),
      makeMiniBtn('←', '앞으로 이동', () => moveCut(idx, -1), { disabled: idx === 0 }),
      makeMiniBtn('→', '뒤로 이동', () => moveCut(idx, 1), {
        disabled: idx === state.cuts.length - 1,
      }),
      makeMiniBtn('✕', '컷 삭제', () => deleteCut(idx), { danger: true })
    );

    editBar.append(trimGroup, orderGroup);

    card.append(topRow);
    if (thumbWrap) card.append(thumbWrap);
    if (subPreviewDiv) card.append(subPreviewDiv);
    card.append(timeDiv, fileDiv, editBar);
    card.addEventListener('click', () => {
      if (idx === state.activeCutIndex) {
        togglePlayPauseCurrentCut();
      } else {
        selectCut(idx, true);
      }
    });
    cutList.appendChild(card);
  });
}

function updateActiveCutUI() {
  timelineBar.querySelectorAll('.timeline-seg').forEach((el, i) => {
    el.classList.toggle('active', i === state.activeCutIndex);
  });
  cutList.querySelectorAll('.cut-item').forEach((el, i) => {
    el.classList.toggle('active', i === state.activeCutIndex);
  });
}

function scrollActiveCutIntoView() {
  if (state.activeCutIndex < 0) return;

  const activeCard = cutList.querySelector(`.cut-item[data-idx="${state.activeCutIndex}"]`);
  if (activeCard) {
    const listRect = cutList.getBoundingClientRect();
    const cardRect = activeCard.getBoundingClientRect();
    if (cardRect.top < listRect.top || cardRect.bottom > listRect.bottom) {
      const targetTop =
        cutList.scrollTop +
        (cardRect.top - listRect.top) -
        (cutList.clientHeight - cardRect.height) / 2;
      cutList.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    }
  }

  const activeSeg = timelineBar.querySelector(`.timeline-seg[data-idx="${state.activeCutIndex}"]`);
  if (activeSeg) {
    const barRect = timelineBar.getBoundingClientRect();
    const segRect = activeSeg.getBoundingClientRect();
    if (segRect.left < barRect.left || segRect.right > barRect.right) {
      const targetLeft =
        timelineBar.scrollLeft +
        (segRect.left - barRect.left) -
        (timelineBar.clientWidth - segRect.width) / 2;
      timelineBar.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
    }
  }
}

function togglePlayPauseCurrentCut() {
  if (state.cuts.length === 0 || analyzeAbortController || exportAbortController) return;
  if (state.activeCutIndex < 0) {
    selectCut(0, true);
    return;
  }

  const cut = state.cuts[state.activeCutIndex];
  if (!cut) return;

  if (!sourceVideo.paused) {
    sourceVideo.pause();
    bgmAudio.pause();
    bgmAudio.volume = state.bgmVolume;
    return;
  }

  if (sourceVideo.src !== cut.url) {
    selectCut(state.activeCutIndex, true);
    return;
  }

  if (sourceVideo.currentTime < cut.start || sourceVideo.currentTime >= cut.end - 0.05) {
    sourceVideo.currentTime = cut.start;
  }

  sourceVideo.volume = state.originalVolume;
  sourceVideo.muted = muteCheck.checked;
  sourceVideo.play().catch(() => {});

  if (state.bgmUrl) {
    bgmAudio.volume = state.bgmVolume;
    bgmAudio.muted = muteCheck.checked;
    if (bgmAudio.duration && Number.isFinite(bgmAudio.duration)) {
      const relCur = Math.max(0, sourceVideo.currentTime - cut.start);
      const timelineSec = getCutTimelineOffset(state.activeCutIndex) + relCur;
      bgmAudio.currentTime = timelineSec % bgmAudio.duration;
    }
    bgmAudio.play().catch(() => {});
  }
}

function selectCut(index, autoPlay = false, { forceBgmSync = true } = {}) {
  const cut = state.cuts[index];
  if (!cut) return;

  faceEngine.resetTracking();
  state.activeCutIndex = index;
  state.dragBlurRect = null;
  updateActiveCutUI();
  updateManualBlurButtons();
  syncCutSubtitleInput();
  scrollActiveCutIntoView();
  currentCutLabel.textContent = `컷 #${cut.id} / ${state.cuts.length} · ${cut.fileName}`;
  syncPreviewCanvasSize();

  const speed = Math.max(1, Number(cut.speed) || 1);
  const needsSrcChange = sourceVideo.src !== cut.url;
  const seekAndMaybePlay = () => {
    sourceVideo.currentTime = cut.start;
    sourceVideo.playbackRate = speed;
    sourceVideo.volume = state.originalVolume;
    sourceVideo.muted = muteCheck.checked || speed > 1;
    if (autoPlay) {
      sourceVideo.play().catch(() => {});
      if (state.bgmUrl) {
        bgmAudio.volume = state.bgmVolume;
        bgmAudio.muted = muteCheck.checked;
        syncBgmPosition(index, forceBgmSync);
        bgmAudio.play().catch(() => {});
      }
    } else {
      bgmAudio.pause();
      bgmAudio.volume = state.bgmVolume;
    }
  };

  if (needsSrcChange) {
    sourceVideo.src = cut.url;
    sourceVideo.onloadeddata = () => {
      sourceVideo.onloadeddata = null;
      seekAndMaybePlay();
    };
  } else {
    seekAndMaybePlay();
  }
}

// 프리뷰 화면 내 실제 캔버스 영역(object-fit: contain 보정) 기준 정규화 좌표(0~1) 변환
function getCanvasNormPoint(e) {
  const rect = previewCanvas.getBoundingClientRect();
  const scale = Math.min(rect.width / previewCanvas.width, rect.height / previewCanvas.height);
  const dispW = previewCanvas.width * scale;
  const dispH = previewCanvas.height * scale;
  const offX = rect.left + (rect.width - dispW) / 2;
  const offY = rect.top + (rect.height - dispH) / 2;
  return {
    x: Math.max(0, Math.min(1, (e.clientX - offX) / Math.max(1, dispW))),
    y: Math.max(0, Math.min(1, (e.clientY - offY) / Math.max(1, dispH))),
  };
}

let dragStartPt = null;
previewCanvas.addEventListener('pointerdown', (e) => {
  if (!state.manualBlurMode || state.activeCutIndex < 0) return;
  e.preventDefault();
  sourceVideo.pause();
  bgmAudio.pause();
  dragStartPt = getCanvasNormPoint(e);
  state.dragBlurRect = { x: dragStartPt.x, y: dragStartPt.y, w: 0, h: 0 };
  previewCanvas.setPointerCapture?.(e.pointerId);
});

previewCanvas.addEventListener('pointermove', (e) => {
  if (!dragStartPt) return;
  const pt = getCanvasNormPoint(e);
  state.dragBlurRect = {
    x: Math.min(dragStartPt.x, pt.x),
    y: Math.min(dragStartPt.y, pt.y),
    w: Math.abs(pt.x - dragStartPt.x),
    h: Math.abs(pt.y - dragStartPt.y),
  };
});

previewCanvas.addEventListener('pointerup', (e) => {
  if (!dragStartPt) return;
  previewCanvas.releasePointerCapture?.(e.pointerId);
  const r = state.dragBlurRect;
  dragStartPt = null;
  state.dragBlurRect = null;
  const cut = state.cuts[state.activeCutIndex];
  if (cut && r && r.w >= 0.02 && r.h >= 0.02) {
    if (!Array.isArray(cut.manualBlurs)) cut.manualBlurs = [];
    cut.manualBlurs.push({
      x: Number(r.x.toFixed(4)),
      y: Number(r.y.toFixed(4)),
      w: Number(r.w.toFixed(4)),
      h: Number(r.h.toFixed(4)),
    });
    updateManualBlurButtons();
    renderCuts();
  }
});

manualBlurModeBtn.addEventListener('click', () => {
  if (state.cuts.length === 0) return;
  state.manualBlurMode = !state.manualBlurMode;
  if (state.manualBlurMode) {
    sourceVideo.pause();
    bgmAudio.pause();
  }
  updateManualBlurButtons();
});

clearManualBlurBtn.addEventListener('click', () => {
  const cut = state.cuts[state.activeCutIndex];
  if (!cut) return;
  cut.manualBlurs = [];
  updateManualBlurButtons();
  renderCuts();
});

previewCanvas.addEventListener('click', () => {
  if (state.manualBlurMode) return;
  togglePlayPauseCurrentCut();
});

// 유튜브 1280x720 썸네일 PNG 다운로드 헬퍼
async function downloadThumbnailBlob(blob, suffix) {
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(
    now.getMinutes()
  ).padStart(2, '0')}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ultra-rough-cut_thumb_${suffix}_${stamp}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

saveCurrentThumbBtn.addEventListener('click', async () => {
  const cut = state.cuts[state.activeCutIndex];
  if (!cut || sourceVideo.readyState < 2) return;
  try {
    const tmp = document.createElement('canvas');
    tmp.width = 1280;
    tmp.height = 720;
    const tCtx = tmp.getContext('2d');
    const vw = sourceVideo.videoWidth || 1280;
    const vh = sourceVideo.videoHeight || 720;
    const rect = drawFrameForAspect(tCtx, sourceVideo, vw, vh, tmp.width, tmp.height, '16:9');
    if (state.faceBlurEnabled && faceEngine.ready) {
      faceEngine.resetTracking();
      faceEngine.applyPrivacyOnCanvas(tCtx, getFaceOptions(), 0, rect);
      faceEngine.invalidateCache();
    }
    if (cut.manualBlurs?.length) {
      drawManualBlurs(tCtx, cut.manualBlurs, getFaceOptions());
    }
    const blob = await createThumbnailPngBlob(tmp, {
      title: state.introTitle,
      subtitle: (cut.subtitle || '').trim(),
      logoImg: state.logoImg,
      logoOptions: getLogoOptions(),
    });
    await downloadThumbnailBlob(blob, `cut${cut.id}`);
    analyzeStatus.textContent = `썸네일 저장 완료 (컷 #${cut.id})`;
  } catch (err) {
    console.error(err);
    analyzeStatus.textContent = `썸네일 저장 실패: ${err.message}`;
  }
});

saveBestThumbBtn.addEventListener('click', () => {
  if (state.cuts.length === 0) return;
  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();

  const ranked = state.cuts
    .map((c, idx) => ({ idx, score: c.motionScore || 0 }))
    .sort((a, b) => b.score - a.score);

  const rank = state.bestCutRankIdx % ranked.length;
  const targetIdx = ranked[rank].idx;
  state.bestCutRankIdx = (rank + 1) % ranked.length;

  const cut = state.cuts[targetIdx];
  const mid = Number(((cut.start + cut.end) / 2).toFixed(2));
  const needsSrcChange = sourceVideo.src !== cut.url;

  selectCut(targetIdx, false);
  if (needsSrcChange) {
    sourceVideo.onloadeddata = () => {
      sourceVideo.onloadeddata = null;
      sourceVideo.currentTime = mid;
      faceEngine.invalidateCache();
    };
  } else {
    sourceVideo.currentTime = mid;
    faceEngine.invalidateCache();
  }

  analyzeStatus.textContent = `추천 썸네일 컷 ${rank + 1}/${ranked.length} (컷 #${cut.id}) — 마음에 들면 '현재 화면 썸네일'로 저장하세요.`;
});

playCutBtn.addEventListener('click', () => {
  state.playAllMode = false;
  if (state.activeCutIndex < 0 && state.cuts.length > 0) {
    selectCut(0, true);
  } else {
    selectCut(state.activeCutIndex, true);
  }
});

playAllBtn.addEventListener('click', () => {
  if (state.cuts.length === 0) return;
  state.playAllMode = true;
  selectCut(state.activeCutIndex >= 0 ? state.activeCutIndex : 0, true);
});

pauseBtn.addEventListener('click', () => {
  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();
  bgmAudio.volume = state.bgmVolume;
});

// MP4 내보내기
exportMp4Btn.addEventListener('click', async () => {
  if (state.cuts.length === 0 || analyzeAbortController || exportAbortController) return;

  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(
    now.getMinutes()
  ).padStart(2, '0')}`;
  const suggestedName = `ultra-rough-cut_${stamp}.mp4`;

  // 대용량 파일 메모리 적재 방지를 위해 디스크 직접 스트리밍 저장 위치 선택 (Chrome/Edge)
  let fileHandle = null;
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: 'MP4 Video',
            accept: { 'video/mp4': ['.mp4'] },
          },
        ],
      });
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.warn('저장 위치 선택기 오류, 메모리 다운로드로 폴백:', err);
      fileHandle = null;
    }
  }

  // 프리뷰 재생 중지
  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();
  bgmAudio.volume = state.bgmVolume;

  exportAbortController = new AbortController();
  exportMp4Btn.disabled = true;
  analyzeBtn.disabled = true;
  restoreBackupBtn.disabled = true;
  cancelExportBtn.classList.remove('hidden');
  exportProgressWrap.classList.remove('hidden');
  exportProgressFill.style.width = '0%';
  exportProgressPct.textContent = '0%';
  exportProgressMsg.textContent = '내보내기 준비 중...';

  try {
    const result = await exportCutsToMp4({
      videos: state.videos,
      cuts: state.cuts,
      resolution: exportResolutionSelect.value,
      aspectMode: state.aspectMode,
      qualityPreset: exportQualitySelect.value,
      fileHandle,
      faceEngine,
      faceBlurEnabled: state.faceBlurEnabled,
      faceOptions: getFaceOptions(),
      bgmFile: state.bgmFile,
      originalVolume: state.originalVolume,
      bgmVolume: state.bgmVolume,
      audioDspOptions: {
        enableHighpass: state.audioHighpass,
        enableNormalize: state.audioNormalize,
      },
      titleOptions: getTitleOptions(),
      logoImg: state.logoImg,
      logoOptions: getLogoOptions(),
      fadeEnabled: state.videoFadeEnabled,
      signal: exportAbortController.signal,
      onProgress: ({ percent, message }) => {
        exportProgressFill.style.width = `${percent}%`;
        exportProgressPct.textContent = `${percent}%`;
        exportProgressMsg.textContent = message;
      },
    });

    if (!result.savedToDisk && result.blob) {
      // 스트리밍 미지원 환경: 자동 다운로드 트리거
      const downloadUrl = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = suggestedName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 60_000);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      exportProgressMsg.textContent = '내보내기가 취소되었습니다.';
    } else {
      console.error(err);
      exportProgressMsg.textContent = `내보내기 오류: ${err.message}`;
    }
  } finally {
    exportAbortController = null;
    exportMp4Btn.disabled = state.cuts.length === 0;
    analyzeBtn.disabled = state.videos.length === 0;
    cancelExportBtn.classList.add('hidden');
    updateRestoreBackupBtn();
  }
});

cancelExportBtn.addEventListener('click', () => {
  if (exportAbortController) {
    exportAbortController.abort();
  }
});

// 실시간 렌더링 루프 (얼굴 자동 가림 + 수동 블러 + 타이틀/자막 + 페이드 + 컷 전환)
function renderLoop() {
  const cut = state.cuts[state.activeCutIndex];
  if (cut && sourceVideo.readyState >= 2) {
    const faceOpts = getFaceOptions();
    if (state.faceBlurEnabled) {
      faceEngine.renderFrame(ctx, sourceVideo, faceOpts);
    } else {
      drawFrameForAspect(
        ctx,
        sourceVideo,
        sourceVideo.videoWidth || previewCanvas.width,
        sourceVideo.videoHeight || previewCanvas.height,
        previewCanvas.width,
        previewCanvas.height,
        state.aspectMode
      );
    }

    if (cut.manualBlurs?.length) {
      drawManualBlurs(ctx, cut.manualBlurs, faceOpts);
    }

    const speed = Math.max(1, Number(cut.speed) || 1);
    const effDur = getEffectiveCutDuration(cut);
    const relCur = Math.max(0, (sourceVideo.currentTime - cut.start) / speed);
    const totalDur = getTotalCutsDuration();
    const curTimelineSec = getCutTimelineOffset(state.activeCutIndex) + relCur;

    drawTitleOverlay(ctx, curTimelineSec, totalDur, {
      ...getTitleOptions(),
      cutSubtitle: cut.subtitle || '',
      cutElapsedSec: relCur,
      cutDurationSec: effDur,
      subtitleFade: !sourceVideo.paused,
    });
    if (state.logoImg) {
      drawLogoWatermark(ctx, state.logoImg, getLogoOptions());
    }
    if (state.videoFadeEnabled && !sourceVideo.paused) {
      drawVideoFade(ctx, curTimelineSec, totalDur, { enabled: true });
    }

    // 수동 블러 드래그 미리보기 박스
    if (state.dragBlurRect) {
      const r = state.dragBlurRect;
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      ctx.setLineDash([8, 6]);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
      const bx = r.x * previewCanvas.width;
      const by = r.y * previewCanvas.height;
      const bw = r.w * previewCanvas.width;
      const bh = r.h * previewCanvas.height;
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.restore();
    }

    previewTime.textContent = `${relCur.toFixed(1)}s / ${effDur.toFixed(1)}s`;

    if (!sourceVideo.paused) {
      if (state.bgmUrl) {
        let fadeFactor = 1.0;
        if (totalDur > 2.0 && curTimelineSec >= totalDur - 2.0) {
          fadeFactor = Math.max(0, Math.min(1, (totalDur - curTimelineSec) / 2.0));
        }
        bgmAudio.volume = Math.max(0, Math.min(1, state.bgmVolume * fadeFactor));
      }
      if (state.videoFadeEnabled && speed === 1) {
        let origFade = 1.0;
        if (curTimelineSec < 0.5) {
          origFade = Math.min(origFade, Math.max(0, curTimelineSec / 0.5));
        }
        if (totalDur > 1.5 && curTimelineSec >= totalDur - 1.5) {
          origFade = Math.min(origFade, Math.max(0, (totalDur - curTimelineSec) / 1.5));
        }
        sourceVideo.volume = Math.max(0, Math.min(1, state.originalVolume * origFade));
      } else {
        sourceVideo.volume = state.originalVolume;
      }
    }

    if (!sourceVideo.paused && sourceVideo.currentTime >= cut.end) {
      if (state.playAllMode && state.activeCutIndex + 1 < state.cuts.length) {
        selectCut(state.activeCutIndex + 1, true, { forceBgmSync: false });
      } else {
        sourceVideo.pause();
        bgmAudio.pause();
        bgmAudio.volume = state.bgmVolume;
        sourceVideo.volume = state.originalVolume;
        state.playAllMode = false;
      }
    }
  }

  requestAnimationFrame(renderLoop);
}

requestAnimationFrame(renderLoop);
