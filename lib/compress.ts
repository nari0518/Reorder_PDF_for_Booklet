/**
 * PDF 軽量化 (再圧縮)。
 *
 * pdf-lib のページ複写は画像ストリームをそのままコピーするため、スキャンPDFは
 * ほとんど小さくならない。そこで軽量化時は、生成済みPDFの各ページを pdf.js で
 * ラスタライズし、JPEG として再圧縮した画像PDFに作り替える。
 *
 * 注意: テキスト・ベクターは画像化される (テキストレイヤーは失われる)。
 * テキスト中心のPDFでは逆に大きくなることがあるため、圧縮結果が元の生成結果より
 * 大きい場合は通常版をそのまま採用する (fellBack=true)。
 */

import { PDFDocument } from 'pdf-lib';
import { loadPdfJS } from './pdf-utils';

export type CompressionLevel = 'light' | 'standard' | 'strong';

export interface CompressionPreset {
  dpi: number;
  jpegQuality: number;
  label: string;
  description: string;
}

export const COMPRESSION_PRESETS: Record<CompressionLevel, CompressionPreset> = {
  light: {
    dpi: 200,
    jpegQuality: 0.85,
    label: '高画質 (200dpi)',
    description: '文字の読みやすさ優先。スキャン画像が大きい場合に効きます。',
  },
  standard: {
    dpi: 150,
    jpegQuality: 0.7,
    label: '標準 (150dpi)',
    description: '画質とサイズのバランス。迷ったらこれ。',
  },
  strong: {
    dpi: 100,
    jpegQuality: 0.5,
    label: '高圧縮 (100dpi)',
    description: 'サイズ最優先。細かい文字は読みにくくなります。',
  },
};

/** ラスタライズ時のキャンバス最大辺 (px)。メモリ暴走防止 */
export const MAX_RASTER_DIMENSION = 4200;

/**
 * ページサイズ (pt) と目標 dpi から描画スケールを計算する。
 * 大きなページ (A3見開き等) ではキャンバス上限に合わせて下げる。
 */
export function computeRasterScale(
  widthPt: number,
  heightPt: number,
  dpi: number,
  maxDimension: number = MAX_RASTER_DIMENSION,
): number {
  const base = dpi / 72;
  const longestPt = Math.max(widthPt, heightPt);
  if (!Number.isFinite(base) || base <= 0 || longestPt <= 0) return 1;
  return Math.min(base, maxDimension / longestPt);
}

export interface JpegPage {
  jpegBytes: Uint8Array;
  /** ページサイズ (pt)。出力PDFでもこの物理サイズを維持する */
  widthPt: number;
  heightPt: number;
}

/** JPEG 化されたページ群から画像PDFを組み立てる (ブラウザ/Node 両対応) */
export async function buildPdfFromJpegs(pages: JpegPage[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const p of pages) {
    const image = await doc.embedJpg(p.jpegBytes);
    const page = doc.addPage([p.widthPt, p.heightPt]);
    page.drawImage(image, { x: 0, y: 0, width: p.widthPt, height: p.heightPt });
  }
  return doc.save({ useObjectStreams: true });
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1] ?? '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface CompressPdfResult {
  bytes: Uint8Array;
  pageCount: number;
  /** 圧縮で逆に大きくなったため、通常版を採用した場合 true */
  fellBack: boolean;
}

/**
 * 生成済みPDFをラスタライズ再圧縮する。
 * スキャンPDF向け。ブラウザ環境でのみ動作する (pdf.js + Canvas を使用)。
 */
export async function compressPdfBytes(
  pdfBytes: Uint8Array,
  level: CompressionLevel,
  onProgress?: (current: number, total: number) => void,
): Promise<CompressPdfResult> {
  const preset = COMPRESSION_PRESETS[level];
  const pdfjsLib = await loadPdfJS();

  // pdf.js は渡したバッファを detach することがあるためコピーを渡す
  const pdf = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
  const total: number = pdf.numPages;
  const pages: JpegPage[] = [];

  for (let i = 1; i <= total; i++) {
    const page = await pdf.getPage(i);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = computeRasterScale(baseViewport.width, baseViewport.height, preset.dpi);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const context = canvas.getContext('2d')!;
    // 透過ページで JPEG が黒くなるのを防ぐため白で塗る
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: context, viewport }).promise;

    const dataUrl = canvas.toDataURL('image/jpeg', preset.jpegQuality);
    pages.push({
      jpegBytes: dataUrlToBytes(dataUrl),
      widthPt: baseViewport.width,
      heightPt: baseViewport.height,
    });
    onProgress?.(i, total);
  }

  const compressed = await buildPdfFromJpegs(pages);

  // テキストPDFなどでは画像化で逆に大きくなる。その場合は通常版を採用する
  if (compressed.length >= pdfBytes.length) {
    return { bytes: pdfBytes, pageCount: total, fellBack: true };
  }
  return { bytes: compressed, pageCount: total, fellBack: false };
}

/** バイト数を MB 表記にする */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
