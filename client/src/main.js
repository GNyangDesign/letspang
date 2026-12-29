import {
  loadVideoMetadata,
  generateAutoCuts,
  formatTime,
  sortVideoItemsByCreated,
  formatShortDateTime,
} from './cutEngine.js';
import { FacePrivacyEngine, drawContain } from './faceEngine.js';
import { exportCutsToMp4, computeOutputDimensions } from './exportEngine.js';

// 앱 상태
const state = {
  videos: [],
  targetMinutes: 3,
  cuts: [],
  activeCutIndex: -1,
  playAllMode: false,
  faceBlurEnabled: true,
  faceEffect: 'blur',
  faceMinConfidence: 0.4,
  faceStrength: 12,
  faceScale: 1.3,
  faceTileScan: true,
  faceHoldMs: 250,
  bgmFile: null,
  bgmUrl: null,
  originalVolume: 1,
  bgmVolume: 0.25,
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
const muteCheck = document.getElementById('muteCheck');

const exportResolutionSelect = document.getElementById('exportResolutionSelect');
const exportQualitySelect = document.getElementById('exportQualitySelect');
const exportMp4Btn = document.getElementById('exportMp4Btn');
const cancelExportBtn = document.getElementById('cancelExportBtn');
const exportProgressWrap = document.getElementById('exportProgressWrap');
const exportProgressFill = document.getElementById('exportProgressFill');
const exportProgressMsg = document.getElementById('exportProgressMsg');
const exportProgressPct = document.getElementById('exportProgressPct');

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
  };
}

const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

function isVideoFile(file) {
  if (!file) return false;
  return (file.type && file.type.startsWith('video/')) || VIDEO_EXT_RE.test(file.name || '');
}

// 파일 추가 처리
async function handleFiles(fileList) {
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
  return state.cuts.reduce((acc, c) => acc + c.duration, 0);
}

function getCutTimelineOffset(index) {
  let offset = 0;
  for (let i = 0; i < index && i < state.cuts.length; i++) {
    offset += state.cuts[i].duration;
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
  if (state.videos.length === 0) {
    previewCanvas.width = 1280;
    previewCanvas.height = 720;
    return;
  }
  const out = computeOutputDimensions(state.videos, state.cuts, exportResolutionSelect.value);
  const maxDim = 1280;
  const scale = Math.min(1, maxDim / Math.max(out.width, out.height));
  let pw = Math.round(out.width * scale);
  let ph = Math.round(out.height * scale);
  pw = Math.max(2, pw % 2 === 0 ? pw : pw + 1);
  ph = Math.max(2, ph % 2 === 0 ? ph : ph + 1);
  if (previewCanvas.width !== pw || previewCanvas.height !== ph) {
    previewCanvas.width = pw;
    previewCanvas.height = ph;
  }
}

function clearCutsState(statusMsg) {
  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();
  bgmAudio.volume = state.bgmVolume;
  sourceVideo.removeAttribute('src');
  sourceVideo.load();
  faceEngine.resetTracking();

  state.cuts = [];
  state.activeCutIndex = -1;
  ctx.fillStyle = '#07080b';
  ctx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);

  playCutBtn.disabled = true;
  playAllBtn.disabled = true;
  pauseBtn.disabled = true;
  exportMp4Btn.disabled = true;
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
  analyzeBtn.disabled = false;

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
  if (exportAbortController) return;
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
  bgmAudio.volume = state.bgmVolume;
  bgmAudio.muted = muteCheck.checked;
  bgmRemoveBtn.classList.remove('hidden');
  bgmStatus.textContent = `로드 중: ${file.name}`;
  bgmAudio.onloadedmetadata = () => {
    bgmStatus.textContent = `${file.name} (${formatTime(bgmAudio.duration)}) · 자동 반복`;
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

exportResolutionSelect.addEventListener('change', () => {
  syncPreviewCanvasSize();
});

// 자동 컷 계산 실행
analyzeBtn.addEventListener('click', async () => {
  if (state.videos.length === 0) return;
  analyzeBtn.disabled = true;

  try {
    state.cuts = await generateAutoCuts(state.videos, {
      targetMinutes: state.targetMinutes,
      rhythmPreset: rhythmPresetSelect.value,
      enableMotionWeight: motionWeightCheck.checked,
      enableSilenceSnap: silenceSnapCheck.checked,
      onProgress: (msg) => {
        analyzeStatus.textContent = msg;
      },
    });

    syncPreviewCanvasSize();
    renderCuts();
    if (state.cuts.length > 0) {
      selectCut(0, false);
      playCutBtn.disabled = false;
      playAllBtn.disabled = false;
      pauseBtn.disabled = false;
      exportMp4Btn.disabled = false;
      emptyOverlay.classList.add('hidden');
    } else {
      clearCutsState('생성된 컷이 없습니다.');
      return;
    }
    analyzeStatus.textContent = `완료: ${state.cuts.length}개 컷 생성됨`;
  } catch (err) {
    console.error(err);
    analyzeStatus.textContent = `오류: ${err.message}`;
  } finally {
    analyzeBtn.disabled = false;
  }
});

function renumberCuts() {
  state.cuts.forEach((c, i) => {
    c.id = i + 1;
  });
}

function trimCut(idx, edge, deltaSec) {
  if (exportAbortController) return;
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
  if (exportAbortController) return;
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
  renderCuts();
  const activeCut = state.cuts[state.activeCutIndex];
  if (activeCut) {
    currentCutLabel.textContent = `컷 #${activeCut.id} / ${state.cuts.length} · ${activeCut.fileName}`;
  }
}

function deleteCut(idx) {
  if (exportAbortController) return;
  if (idx < 0 || idx >= state.cuts.length) return;

  state.cuts.splice(idx, 1);
  if (state.cuts.length === 0) {
    clearCutsState('모든 컷이 삭제되었습니다.');
    return;
  }
  renumberCuts();
  const nextActive = Math.max(0, Math.min(state.activeCutIndex, state.cuts.length - 1));
  syncPreviewCanvasSize();
  renderCuts();
  selectCut(nextActive, false);
}

function renderCuts() {
  timelineBar.innerHTML = '';
  cutList.innerHTML = '';

  const totalCutDur = getTotalCutsDuration();
  cutSummary.textContent = `${state.cuts.length}개 컷 · 예상 길이 ${formatTime(totalCutDur)}`;

  state.cuts.forEach((cut, idx) => {
    const seg = document.createElement('div');
    seg.className = 'timeline-seg';
    if (idx === state.activeCutIndex) seg.classList.add('active');
    seg.style.flex = String(Math.max(0.5, cut.duration));
    seg.title = `컷 #${cut.id} (${formatTime(cut.start)} ~ ${formatTime(cut.end)})`;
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
    titleSpan.textContent = `컷 #${cut.id} (${cut.duration.toFixed(1)}s)`;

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

    const timeDiv = document.createElement('div');
    timeDiv.textContent = `${formatTime(cut.start)} ~ ${formatTime(cut.end)}`;

    const fileDiv = document.createElement('div');
    fileDiv.className = 'cut-item-file';
    fileDiv.title = cut.fileName;
    fileDiv.textContent = cut.fileName;

    const editBar = document.createElement('div');
    editBar.className = 'cut-edit-bar';

    const makeMiniBtn = (label, title, onClick, { disabled = false, danger = false } = {}) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = danger ? 'cut-mini-btn danger' : 'cut-mini-btn';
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
      makeMiniBtn('←', '앞으로 이동', () => moveCut(idx, -1), { disabled: idx === 0 }),
      makeMiniBtn('→', '뒤로 이동', () => moveCut(idx, 1), {
        disabled: idx === state.cuts.length - 1,
      }),
      makeMiniBtn('✕', '컷 삭제', () => deleteCut(idx), { danger: true })
    );

    editBar.append(trimGroup, orderGroup);

    card.append(topRow, timeDiv, fileDiv, editBar);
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
  if (state.cuts.length === 0 || exportAbortController) return;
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
  updateActiveCutUI();
  scrollActiveCutIntoView();
  currentCutLabel.textContent = `컷 #${cut.id} / ${state.cuts.length} · ${cut.fileName}`;
  syncPreviewCanvasSize();

  const needsSrcChange = sourceVideo.src !== cut.url;
  const seekAndMaybePlay = () => {
    sourceVideo.currentTime = cut.start;
    sourceVideo.volume = state.originalVolume;
    sourceVideo.muted = muteCheck.checked;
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

previewCanvas.addEventListener('click', togglePlayPauseCurrentCut);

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
  if (state.cuts.length === 0 || exportAbortController) return;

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
      qualityPreset: exportQualitySelect.value,
      fileHandle,
      faceEngine,
      faceBlurEnabled: state.faceBlurEnabled,
      faceOptions: getFaceOptions(),
      bgmFile: state.bgmFile,
      originalVolume: state.originalVolume,
      bgmVolume: state.bgmVolume,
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
  }
});

cancelExportBtn.addEventListener('click', () => {
  if (exportAbortController) {
    exportAbortController.abort();
  }
});

// 실시간 렌더링 루프 (얼굴 자동 가림 + 컷 종료 지점 자동 정지/다음 컷 이동 + BGM 엔딩 2초 페이드)
function renderLoop() {
  const cut = state.cuts[state.activeCutIndex];
  if (cut && sourceVideo.readyState >= 2) {
    if (state.faceBlurEnabled) {
      faceEngine.renderFrame(ctx, sourceVideo, getFaceOptions());
    } else {
      drawContain(
        ctx,
        sourceVideo,
        sourceVideo.videoWidth || previewCanvas.width,
        sourceVideo.videoHeight || previewCanvas.height,
        previewCanvas.width,
        previewCanvas.height
      );
    }

    const relCur = Math.max(0, sourceVideo.currentTime - cut.start);
    previewTime.textContent = `${relCur.toFixed(1)}s / ${cut.duration.toFixed(1)}s`;

    if (!sourceVideo.paused && state.bgmUrl) {
      const totalDur = getTotalCutsDuration();
      const curTimelineSec = getCutTimelineOffset(state.activeCutIndex) + relCur;
      let fadeFactor = 1.0;
      if (totalDur > 2.0 && curTimelineSec >= totalDur - 2.0) {
        fadeFactor = Math.max(0, Math.min(1, (totalDur - curTimelineSec) / 2.0));
      }
      bgmAudio.volume = Math.max(0, Math.min(1, state.bgmVolume * fadeFactor));
    }

    if (!sourceVideo.paused && sourceVideo.currentTime >= cut.end) {
      if (state.playAllMode && state.activeCutIndex + 1 < state.cuts.length) {
        selectCut(state.activeCutIndex + 1, true, { forceBgmSync: false });
      } else {
        sourceVideo.pause();
        bgmAudio.pause();
        bgmAudio.volume = state.bgmVolume;
        state.playAllMode = false;
      }
    }
  }

  requestAnimationFrame(renderLoop);
}

requestAnimationFrame(renderLoop);
