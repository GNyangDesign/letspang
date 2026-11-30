import { loadVideoMetadata, generateAutoCuts, formatTime } from './cutEngine.js';
import { FaceReplaceEngine, createDefaultCharacterImage } from './faceEngine.js';
import { exportCutsToMp4 } from './exportEngine.js';

// 앱 상태
const state = {
  videos: [],
  targetMinutes: 3,
  cuts: [],
  activeCutIndex: -1,
  playAllMode: false,
  faceReplaceEnabled: true,
  faceScale: 1.35,
  faceHoldMs: 250,
  characterImg: createDefaultCharacterImage(),
  bgmFile: null,
  bgmUrl: null,
  originalVolume: 1,
  bgmVolume: 0.25,
};

const faceEngine = new FaceReplaceEngine();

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

const characterPreview = document.getElementById('characterPreview');
const characterInput = document.getElementById('characterInput');
const faceReplaceCheck = document.getElementById('faceReplaceCheck');
const faceScaleRange = document.getElementById('faceScaleRange');
const faceScaleVal = document.getElementById('faceScaleVal');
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
characterPreview.src = state.characterImg.src;
faceEngine.init((msg) => {
  faceEngineStatus.textContent = msg;
});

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

  analyzeStatus.textContent = '영상 메타데이터 읽는 중...';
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
  renderFileList();
  analyzeStatus.textContent =
    loadedCount > 0
      ? '자동 컷 계산 준비 완료'
      : '영상 메타데이터를 읽지 못했습니다. 코덱(H.264/MP4)을 확인해 주세요.';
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
    li.innerHTML = `
      <div class="file-meta">
        <span class="file-name" title="${v.file.name}">${idx + 1}. ${v.file.name}</span>
        <span class="file-dur">${formatTime(v.duration)} · ${v.width}x${v.height}</span>
      </div>
      <div class="file-actions">
        <button type="button" class="icon-btn" data-act="up" data-idx="${idx}">↑</button>
        <button type="button" class="icon-btn" data-act="down" data-idx="${idx}">↓</button>
        <button type="button" class="icon-btn" data-act="del" data-idx="${idx}">✕</button>
      </div>
    `;
    fileListEl.appendChild(li);
  });
}

fileListEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const idx = Number(btn.dataset.idx);
  const act = btn.dataset.act;

  if (act === 'up' && idx > 0) {
    [state.videos[idx - 1], state.videos[idx]] = [state.videos[idx], state.videos[idx - 1]];
  } else if (act === 'down' && idx < state.videos.length - 1) {
    [state.videos[idx + 1], state.videos[idx]] = [state.videos[idx], state.videos[idx + 1]];
  } else if (act === 'del') {
    URL.revokeObjectURL(state.videos[idx].url);
    state.videos.splice(idx, 1);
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

// 캐릭터 PNG 업로드
characterInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    state.characterImg = img;
    characterPreview.src = url;
  };
  img.src = url;
});

faceReplaceCheck.addEventListener('change', (e) => {
  state.faceReplaceEnabled = e.target.checked;
});

faceScaleRange.addEventListener('input', (e) => {
  state.faceScale = Number(e.target.value);
  faceScaleVal.textContent = state.faceScale.toFixed(2);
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

    renderCuts();
    if (state.cuts.length > 0) {
      selectCut(0, false);
      playCutBtn.disabled = false;
      playAllBtn.disabled = false;
      pauseBtn.disabled = false;
      exportMp4Btn.disabled = false;
      emptyOverlay.classList.add('hidden');
    }
    analyzeStatus.textContent = `완료: ${state.cuts.length}개 컷 생성됨`;
  } catch (err) {
    console.error(err);
    analyzeStatus.textContent = `오류: ${err.message}`;
  } finally {
    analyzeBtn.disabled = false;
  }
});

function renderCuts() {
  timelineBar.innerHTML = '';
  cutList.innerHTML = '';

  const totalCutDur = state.cuts.reduce((acc, c) => acc + c.duration, 0);
  cutSummary.textContent = `${state.cuts.length}개 컷 · 예상 길이 ${formatTime(totalCutDur)}`;

  state.cuts.forEach((cut, idx) => {
    const seg = document.createElement('div');
    seg.className = 'timeline-seg';
    seg.title = `컷 #${cut.id} (${formatTime(cut.start)} ~ ${formatTime(cut.end)})`;
    seg.dataset.idx = String(idx);
    seg.addEventListener('click', () => selectCut(idx, true));
    timelineBar.appendChild(seg);

    const card = document.createElement('div');
    card.className = 'cut-item';
    card.dataset.idx = String(idx);
    card.innerHTML = `
      <div class="cut-item-top">
        <span>컷 #${cut.id} (${cut.duration.toFixed(1)}s)</span>
        <div class="cut-badges">
          <span class="motion-badge motion-${cut.motionCode}">${cut.motionLabel}</span>
          ${cut.snapped ? '<span class="cut-snap-badge">무음 스냅</span>' : ''}
        </div>
      </div>
      <div>${formatTime(cut.start)} ~ ${formatTime(cut.end)}</div>
      <div class="cut-item-file" title="${cut.fileName}">${cut.fileName}</div>
    `;
    card.addEventListener('click', () => selectCut(idx, true));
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

function selectCut(index, autoPlay = false) {
  const cut = state.cuts[index];
  if (!cut) return;

  faceEngine.resetTracking();
  state.activeCutIndex = index;
  updateActiveCutUI();
  currentCutLabel.textContent = `컷 #${cut.id} / ${state.cuts.length} · ${cut.fileName}`;

  const needsSrcChange = sourceVideo.src !== cut.url;
  const seekAndMaybePlay = () => {
    previewCanvas.width = sourceVideo.videoWidth || 1280;
    previewCanvas.height = sourceVideo.videoHeight || 720;
    sourceVideo.currentTime = cut.start;
    sourceVideo.volume = state.originalVolume;
    sourceVideo.muted = muteCheck.checked;
    if (autoPlay) {
      sourceVideo.play().catch(() => {});
      if (state.bgmUrl) {
        bgmAudio.volume = state.bgmVolume;
        bgmAudio.muted = muteCheck.checked;
        if (!state.playAllMode) {
          bgmAudio.currentTime = 0;
        }
        bgmAudio.play().catch(() => {});
      }
    } else {
      bgmAudio.pause();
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
});

// MP4 내보내기
exportMp4Btn.addEventListener('click', async () => {
  if (state.cuts.length === 0 || exportAbortController) return;

  // 프리뷰 재생 중지
  state.playAllMode = false;
  sourceVideo.pause();
  bgmAudio.pause();

  exportAbortController = new AbortController();
  exportMp4Btn.disabled = true;
  analyzeBtn.disabled = true;
  cancelExportBtn.classList.remove('hidden');
  exportProgressWrap.classList.remove('hidden');
  exportProgressFill.style.width = '0%';
  exportProgressPct.textContent = '0%';
  exportProgressMsg.textContent = '내보내기 준비 중...';

  try {
    const blob = await exportCutsToMp4({
      videos: state.videos,
      cuts: state.cuts,
      resolution: exportResolutionSelect.value,
      qualityPreset: exportQualitySelect.value,
      faceEngine,
      faceReplaceEnabled: state.faceReplaceEnabled,
      characterImg: state.characterImg,
      faceScale: state.faceScale,
      faceHoldMs: state.faceHoldMs,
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

    // 자동 다운로드 트리거
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate()
    ).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(
      now.getMinutes()
    ).padStart(2, '0')}`;
    const downloadUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = `ultra-rough-cut_${stamp}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 60_000);
  } catch (err) {
    if (err.name === 'AbortError') {
      exportProgressMsg.textContent = '내보내기가 취소되었습니다.';
    } else {
      console.error(err);
      exportProgressMsg.textContent = `내보내기 오류: ${err.message}`;
    }
  } finally {
    exportAbortController = null;
    exportMp4Btn.disabled = false;
    analyzeBtn.disabled = state.videos.length === 0;
    cancelExportBtn.classList.add('hidden');
  }
});

cancelExportBtn.addEventListener('click', () => {
  if (exportAbortController) {
    exportAbortController.abort();
  }
});

// 실시간 렌더링 루프 (원근감 얼굴 합성 + 컷 종료 지점 자동 정지/다음 컷 이동)
function renderLoop() {
  const cut = state.cuts[state.activeCutIndex];
  if (cut && sourceVideo.readyState >= 2) {
    if (state.faceReplaceEnabled) {
      faceEngine.renderFrame(
        ctx,
        sourceVideo,
        state.characterImg,
        state.faceScale,
        state.faceHoldMs
      );
    } else {
      ctx.drawImage(sourceVideo, 0, 0, previewCanvas.width, previewCanvas.height);
    }

    const relCur = Math.max(0, sourceVideo.currentTime - cut.start);
    previewTime.textContent = `${relCur.toFixed(1)}s / ${cut.duration.toFixed(1)}s`;

    if (!sourceVideo.paused && sourceVideo.currentTime >= cut.end) {
      if (state.playAllMode && state.activeCutIndex + 1 < state.cuts.length) {
        selectCut(state.activeCutIndex + 1, true);
      } else {
        sourceVideo.pause();
        bgmAudio.pause();
        state.playAllMode = false;
      }
    }
  }

  requestAnimationFrame(renderLoop);
}

requestAnimationFrame(renderLoop);
