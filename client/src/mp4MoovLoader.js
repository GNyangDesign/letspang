/**
 * 대용량 MP4/MOV 파일에서 mdat 영상 데이터를 읽지 않고
 * 최상위 박스 헤더(8~16바이트)만 점프해 정확한 moov 박스 위치만 mp4box에 전달하는 로더
 */

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('자동 컷 계산이 중단되었습니다.');
    err.name = 'AbortError';
    throw err;
  }
}

export async function feedMp4MoovToBox(file, mp4, signal = null) {
  const boxes = [];
  let offset = 0;
  let moovBox = null;
  const MAX_TOP_BOXES = 256;

  // 1) 파일 바이트 0부터 최상위 박스 헤더만 읽으며 moov 위치 탐색 (64비트 largesize 지원)
  for (let count = 0; count < MAX_TOP_BOXES && offset + 8 <= file.size; count++) {
    throwIfAborted(signal);
    const headEnd = Math.min(file.size, offset + 16);
    const headBuf = await file.slice(offset, headEnd).arrayBuffer();
    const view = new DataView(headBuf);
    const bytes = new Uint8Array(headBuf);

    const size32 = view.getUint32(0, false);
    const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);

    let boxSize;
    if (size32 === 1) {
      if (headBuf.byteLength < 16) break;
      boxSize = Number(view.getBigUint64(8, false));
    } else if (size32 === 0) {
      boxSize = file.size - offset;
    } else {
      boxSize = size32;
    }

    if (!Number.isFinite(boxSize) || boxSize < 8 || offset + boxSize > file.size + 8) {
      break;
    }

    const box = { type, offset, size: Math.min(boxSize, file.size - offset) };
    boxes.push(box);

    if (type === 'moov') {
      moovBox = box;
      break;
    }
    offset += boxSize;
  }

  if (!moovBox) {
    throwIfAborted(signal);
    // 표준 최상위 탐색 실패 시 앞 2MB만 폴백 전달
    const fallbackBuf = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
    fallbackBuf.fileStart = 0;
    mp4.appendBuffer(fallbackBuf);
    return false;
  }

  const appendRange = async (start, end) => {
    const CHUNK = 8 * 1024 * 1024;
    let pos = start;
    while (pos < end) {
      throwIfAborted(signal);
      const next = Math.min(end, pos + CHUNK);
      const buf = await file.slice(pos, next).arrayBuffer();
      buf.fileStart = pos;
      mp4.appendBuffer(buf);
      pos = next;
    }
  };

  // 2) moov 이전의 박스들: 작은 박스(ftyp 등)는 전체 전달, 대용량 박스(mdat 등)는 16바이트 헤더만 전달해 mp4box가 mdat를 자동 건너뛰도록 유도
  for (const b of boxes) {
    throwIfAborted(signal);
    if (b.type === 'moov') {
      await appendRange(b.offset, b.offset + b.size);
    } else if (b.type === 'mdat' || b.size > 256 * 1024) {
      const hdrEnd = Math.min(b.offset + b.size, b.offset + 16);
      await appendRange(b.offset, hdrEnd);
    } else {
      await appendRange(b.offset, b.offset + b.size);
    }
  }

  return true;
}
