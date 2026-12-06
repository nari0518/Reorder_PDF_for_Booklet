/**
 * スキャン画像に対する OCR ページ番号検出。
 *
 * Gemini 等の外部 AI API は使わず、ブラウザ内で Tesseract OCR (tesseract.js) を
 * 実行する。ページ画像が外部サーバーへ送信されることはない
 * (OCR エンジン本体と英語学習データは初回のみ CDN からダウンロードされ、
 *  ブラウザにキャッシュされる)。
 *
 * 検出方針:
 *   ページ番号 (ノンブル) はほぼ必ずページの上端か下端に印字されるため、
 *   全文 OCR はせず「下端の帯」「上端の帯」だけを切り出して拡大・
 *   グレースケール化し、数字ホワイトリストで OCR する。
 *   帯で拾えなかった場合のみ、四隅のコーナーを個別に OCR する。
 */

import type { PageData } from './pdf-utils';
import {
  extractCandidatesFromOcrWords,
  pickBestPageNumberCandidate,
  resolveDuplicateDetections,
  type OcrWordLike,
  type PageNumberCandidate,
} from './page-number';

/** 帯の OCR 結果をそのまま採用できる確信度の下限。これ未満ならコーナー OCR も試す */
const CONFIDENT_THRESHOLD = 55;

/** OCR 対象の矩形 (ページに対する割合 0-1) */
interface CropSpec {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ProcessedCrop {
  canvas: HTMLCanvasElement;
  /** 元画像 px → 切り出し canvas px への倍率 (パディング除く) */
  scale: number;
  /** canvas 左上の余白 px */
  padding: number;
  spec: CropSpec;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('ページ画像の読み込みに失敗しました'));
    img.src = src;
  });
}

/**
 * ページ画像から矩形を切り出し、OCR しやすいよう拡大+グレースケール+コントラスト強調する。
 * mode='binary' では二値化した画像を返す (薄い印字向けのフォールバック)。
 */
function createProcessedCrop(
  img: HTMLImageElement,
  spec: CropSpec,
  targetHeight: number,
  mode: 'gray' | 'binary',
): ProcessedCrop {
  const srcX = spec.x * img.naturalWidth;
  const srcY = spec.y * img.naturalHeight;
  const srcW = spec.width * img.naturalWidth;
  const srcH = spec.height * img.naturalHeight;

  const scale = Math.max(1, targetHeight / srcH);
  const padding = Math.max(10, Math.round(16 * scale));

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(srcW * scale) + padding * 2;
  canvas.height = Math.round(srcH * scale) + padding * 2;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, srcX, srcY, srcW, srcH, padding, padding, srcW * scale, srcH * scale);

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  if (mode === 'binary') {
    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const v = gray > 170 ? 255 : 0;
      data[i] = data[i + 1] = data[i + 2] = v;
    }
  } else {
    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const v = Math.max(0, Math.min(255, (gray - 128) * 1.35 + 128));
      data[i] = data[i + 1] = data[i + 2] = v;
    }
  }
  ctx.putImageData(imageData, 0, 0);

  return { canvas, scale, padding, spec };
}

/** Tesseract の blocks 出力から単語を平坦化する */
function flattenWords(result: any): { text: string; confidence: number; bbox: any }[] {
  const words: { text: string; confidence: number; bbox: any }[] = [];
  for (const block of result?.data?.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          words.push(word);
        }
      }
    }
  }
  return words;
}

async function recognizeWords(
  worker: any,
  crop: ProcessedCrop,
  img: HTMLImageElement,
  psm: string,
): Promise<OcrWordLike[]> {
  await worker.setParameters({
    tessedit_char_whitelist: '0123456789',
    tessedit_pageseg_mode: psm,
  });
  const result = await worker.recognize(crop.canvas, {}, { text: true, blocks: true });
  return flattenWords(result).map((word) => {
    // 単語の bbox (crop canvas 座標) をページ全体に対する割合に変換する
    const cropCenterPx = (word.bbox.x0 + word.bbox.x1) / 2;
    const pagePx = crop.spec.x * img.naturalWidth + (cropCenterPx - crop.padding) / crop.scale;
    return {
      text: word.text,
      confidence: word.confidence,
      centerX: pagePx / img.naturalWidth,
    };
  });
}

/**
 * コーナーの OCR。
 * 注意: tesseract.js の PSM 8 (SINGLE_WORD) / 13 は小さな数字を取りこぼすことを
 * 実測で確認したため、PSM 7 (SINGLE_LINE) を使う。
 * 帯についても PSM 11 (SPARSE_TEXT) は孤立した1桁を取りこぼすため PSM 6 を使う。
 */

async function detectPageNumberForImage(worker: any, img: HTMLImageElement): Promise<PageNumberCandidate | null> {
  const candidates: PageNumberCandidate[] = [];

  // 1) 下端・上端の帯を OCR (帯は実質1行なので SINGLE_BLOCK)
  const bands: { spec: CropSpec; region: 'bottom' | 'top' }[] = [
    { spec: { x: 0, y: 0.85, width: 1, height: 0.15 }, region: 'bottom' },
    { spec: { x: 0, y: 0, width: 1, height: 0.12 }, region: 'top' },
  ];
  for (const band of bands) {
    for (const mode of ['gray', 'binary'] as const) {
      const before = candidates.length;
      const crop = createProcessedCrop(img, band.spec, 260, mode);
      const words = await recognizeWords(worker, crop, img, '6'); // SINGLE_BLOCK
      candidates.push(...extractCandidatesFromOcrWords(words, band.region));
      // グレースケールで拾えたら二値化までは試さない
      if (candidates.length > before) break;
    }
  }

  const bandBest = pickBestPageNumberCandidate(candidates);
  if (bandBest && bandBest.confidence >= CONFIDENT_THRESHOLD) return bandBest;

  // 2) 四隅を個別に OCR (単一行モード)。小さなノンブル向け
  const corners: CropSpec[] = [
    { x: 0, y: 0.86, width: 0.32, height: 0.14 },
    { x: 0.68, y: 0.86, width: 0.32, height: 0.14 },
    { x: 0, y: 0, width: 0.32, height: 0.13 },
    { x: 0.68, y: 0, width: 0.32, height: 0.13 },
  ];
  for (const spec of corners) {
    const crop = createProcessedCrop(img, spec, 220, 'gray');
    const words = await recognizeWords(worker, crop, img, '7'); // SINGLE_LINE
    candidates.push(...extractCandidatesFromOcrWords(words, 'corner'));
  }

  return pickBestPageNumberCandidate(candidates);
}

/**
 * テキストレイヤーで検出できなかったページに OCR をかけてページ番号を検出する。
 * 入力配列は変更せず、新しい配列を返す。
 */
export async function detectPageNumbersWithOcr(
  pages: PageData[],
  onProgress?: (done: number, total: number) => void,
): Promise<PageData[]> {
  const targets = pages.filter((p) => p.detectedNumber < 1);
  if (targets.length === 0) return pages;

  // ブラウザ専用ライブラリなので、必要になるまで読み込まない
  const Tesseract = (await import('tesseract.js')) as any;
  const createWorker = Tesseract.createWorker ?? Tesseract.default?.createWorker;
  if (!createWorker) throw new Error('OCR エンジンの初期化に失敗しました');

  const worker = await createWorker('eng');
  try {
    const detectedById = new Map<string, PageNumberCandidate>();
    let done = 0;
    onProgress?.(0, targets.length);
    for (const page of targets) {
      try {
        const img = await loadImage(page.thumbnailUrl);
        const candidate = await detectPageNumberForImage(worker, img);
        if (candidate) detectedById.set(page.id, candidate);
      } catch (e) {
        // 1ページの失敗で全体を止めない (未検出として手動修正に回す)
        console.error(`OCR failed for ${page.id}:`, e);
      }
      done++;
      onProgress?.(done, targets.length);
    }

    const merged = pages.map((page) => {
      const candidate = detectedById.get(page.id);
      if (!candidate) return page;
      return {
        ...page,
        detectedNumber: candidate.value,
        detectionConfidence: Math.round(candidate.confidence),
        detectionSource: 'ocr' as const,
      };
    });
    return resolveDuplicateDetections(merged);
  } finally {
    await worker.terminate();
  }
}
