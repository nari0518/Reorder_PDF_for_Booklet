/**
 * PDF 軽量化 (画質を保つ方式)。
 *
 * 旧方式はページ全体をラスタライズして JPEG 化していたため、テキストまで画像に
 * なって劣化していた。現在は「埋め込み画像だけを再圧縮する」方式:
 *
 *   - テキスト・ベクター・ページ構造は一切触らない (劣化ゼロ)
 *   - 大きすぎる埋め込み画像 (スキャン等) だけを、上限 dpi 相当に縮小して
 *     高品質 JPEG で再圧縮し、ストリームを差し替える
 *   - 既に適正サイズの JPEG は再エンコードしない (二重圧縮の劣化を避ける)
 *   - 透明マスク (SMask) や特殊な色空間の画像は壊さないよう対象外にする
 *   - 非圧縮 (FlateDecode) の写真系画像は JPEG 化する。線画系は Flate のまま保持
 *
 * 圧縮で逆に大きくなる/変わらない場合は通常版をそのまま採用する (fellBack=true)。
 */

import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';

export type CompressionLevel = 'light' | 'standard' | 'strong';

export interface CompressionPreset {
  /** 埋め込み画像の実効解像度の上限 (ページいっぱいに表示された場合の dpi 換算) */
  maxDpi: number;
  jpegQuality: number;
  label: string;
  description: string;
}

export const COMPRESSION_PRESETS: Record<CompressionLevel, CompressionPreset> = {
  light: {
    maxDpi: 300,
    jpegQuality: 0.92,
    label: '画質優先 (最大300dpi相当・高品質JPEG)',
    description: '劣化を最小限に抑えます。テキストはそのまま、大きすぎる画像だけを再圧縮します。',
  },
  standard: {
    maxDpi: 220,
    jpegQuality: 0.85,
    label: '標準 (最大220dpi相当)',
    description: '画質とサイズのバランス。テキストはそのまま保持されます。',
  },
  strong: {
    maxDpi: 150,
    jpegQuality: 0.72,
    label: '高圧縮 (最大150dpi相当)',
    description: 'サイズ優先。画像は粗くなりますが、テキストや線画は劣化しません。',
  },
};

/** これより小さい画像は再圧縮しても誤差レベルなので触らない */
export const MIN_IMAGE_BYTES = 16 * 1024;

/** ページサイズ群から、画像の長辺ピクセル数の上限を計算する (dpi換算) */
export function computeMaxPixelDimension(
  pageSizes: { width: number; height: number }[],
  maxDpi: number,
): number {
  const longestPt = pageSizes.reduce((max, s) => Math.max(max, s.width, s.height), 0);
  if (longestPt <= 0) return 0;
  return Math.round((longestPt / 72) * maxDpi);
}

export interface EmbeddedImageInfo {
  width: number;
  height: number;
  /** 1=グレースケール, 3=RGB。それ以外/不明は null (対象外) */
  components: number | null;
  bitsPerComponent: number;
  /** 'DCTDecode' | 'FlateDecode' | '' (無圧縮) | その他 */
  filter: string;
  /** 透明マスクを持つ画像は対象外 */
  hasSMask: boolean;
  /** 透明マスクとして使われている画像は対象外 (マスクは劣化させない) */
  isSMaskTarget: boolean;
  isImageMask: boolean;
  /** Decode 配列で色が反転等されている画像は対象外 */
  hasDecode: boolean;
  /** 現在のエンコード済みバイト数 */
  encodedBytes: number;
}

/** 画像を再圧縮すべきか判定し、目標サイズを返す。対象外なら null */
export function planImageCompression(
  info: EmbeddedImageInfo,
  maxPixelDimension: number,
): { targetWidth: number; targetHeight: number } | null {
  if (info.width < 8 || info.height < 8) return null;
  if (info.bitsPerComponent !== 8) return null;
  if (info.components !== 1 && info.components !== 3) return null;
  if (info.hasSMask || info.isSMaskTarget || info.isImageMask || info.hasDecode) return null;
  if (info.filter !== 'DCTDecode' && info.filter !== 'FlateDecode' && info.filter !== '') return null;
  if (info.encodedBytes < MIN_IMAGE_BYTES) return null;
  if (maxPixelDimension <= 0) return null;

  const scale = Math.min(1, maxPixelDimension / Math.max(info.width, info.height));
  const targetWidth = Math.max(1, Math.round(info.width * scale));
  const targetHeight = Math.max(1, Math.round(info.height * scale));

  if (info.filter === 'DCTDecode') {
    // 既に適正サイズの JPEG を再エンコードすると劣化するだけなので触らない
    if (scale > 0.98) return null;
  } else {
    // 非圧縮系: 写真のように Flate で圧縮しきれていない画像だけ JPEG 化する。
    // 線画など Flate で十分小さくなっている画像は無劣化のまま保持する。
    const rawBytes = info.width * info.height * info.components;
    const photoLike = info.encodedBytes > rawBytes * 0.25;
    if (!photoLike && scale > 0.98) return null;
  }

  return { targetWidth, targetHeight };
}

export interface PredictorOptions {
  predictor: number;
  /** 1行あたりのサンプル列数 (= 画像の幅のはず) */
  columns: number;
  colors: number;
  bitsPerComponent: number;
}

/**
 * FlateDecode の DecodeParms プリディクタ (PNG/TIFF) を除去して生ピクセルに戻す。
 * pdf-lib の FlateStream はプリディクタを処理しないため自前で対応する。
 */
export function removePdfPredictor(data: Uint8Array, opts: PredictorOptions): Uint8Array {
  const { predictor, columns, colors, bitsPerComponent } = opts;
  if (bitsPerComponent !== 8) return data;
  const rowBytes = columns * colors;
  if (rowBytes <= 0) return data;
  if (predictor <= 1) return data;

  if (predictor === 2) {
    // TIFF: 左隣との差分を取る
    const out = new Uint8Array(data);
    for (let rowStart = 0; rowStart + rowBytes <= out.length; rowStart += rowBytes) {
      for (let i = rowStart + colors; i < rowStart + rowBytes; i++) {
        out[i] = (out[i] + out[i - colors]) & 0xff;
      }
    }
    return out;
  }

  // PNG プリディクタ (10-15): 各行の先頭にフィルタ種別 1バイト
  const stride = rowBytes + 1;
  const rows = Math.floor(data.length / stride);
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * stride];
    const src = r * stride + 1;
    const dst = r * rowBytes;
    const prev = dst - rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const raw = data[src + i];
      const left = i >= colors ? out[dst + i - colors] : 0;
      const up = r > 0 ? out[prev + i] : 0;
      const upLeft = r > 0 && i >= colors ? out[prev + i - colors] : 0;
      switch (filter) {
        case 0:
          out[dst + i] = raw;
          break;
        case 1:
          out[dst + i] = (raw + left) & 0xff;
          break;
        case 2:
          out[dst + i] = (raw + up) & 0xff;
          break;
        case 3:
          out[dst + i] = (raw + Math.floor((left + up) / 2)) & 0xff;
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictorValue = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          out[dst + i] = (raw + predictorValue) & 0xff;
          break;
        }
        default:
          out[dst + i] = raw;
      }
    }
  }
  return out;
}

export interface ReencodeRequest {
  /** 'jpeg' は JPEG バイト列そのまま、'pixels' は生ピクセル (グレースケール/RGB) */
  format: 'jpeg' | 'pixels';
  data: Uint8Array;
  width: number;
  height: number;
  components: 1 | 3;
  targetWidth: number;
  targetHeight: number;
  quality: number;
}

/** 画像のデコード+縮小+JPEG再エンコードを行う関数 (ブラウザ実装を差し替え可能にする) */
export type ImageReencoder = (request: ReencodeRequest) => Promise<Uint8Array | null>;

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1] ?? '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function loadJpegImage(jpegBytes: Uint8Array): Promise<HTMLImageElement> {
  const blob = new Blob([new Uint8Array(jpegBytes)], { type: 'image/jpeg' });
  const url = URL.createObjectURL(blob);
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('JPEG画像の読み込みに失敗しました'));
    };
    img.src = url;
  });
}

/** ブラウザ (Canvas) による再エンコード実装 */
const browserReencodeImage: ImageReencoder = async (request) => {
  let source: HTMLCanvasElement;

  if (request.format === 'jpeg') {
    const img = await loadJpegImage(request.data);
    source = document.createElement('canvas');
    source.width = request.width;
    source.height = request.height;
    const ctx = source.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, source.width, source.height);
    ctx.drawImage(img, 0, 0, request.width, request.height);
    URL.revokeObjectURL(img.src);
  } else {
    const rgba = new Uint8ClampedArray(request.width * request.height * 4);
    if (request.components === 3) {
      for (let src = 0, dst = 0; src < request.data.length; src += 3, dst += 4) {
        rgba[dst] = request.data[src];
        rgba[dst + 1] = request.data[src + 1];
        rgba[dst + 2] = request.data[src + 2];
        rgba[dst + 3] = 255;
      }
    } else {
      for (let src = 0, dst = 0; src < request.data.length; src++, dst += 4) {
        rgba[dst] = rgba[dst + 1] = rgba[dst + 2] = request.data[src];
        rgba[dst + 3] = 255;
      }
    }
    source = document.createElement('canvas');
    source.width = request.width;
    source.height = request.height;
    source.getContext('2d')!.putImageData(new ImageData(rgba, request.width, request.height), 0, 0);
  }

  let output = source;
  if (request.targetWidth !== request.width || request.targetHeight !== request.height) {
    output = document.createElement('canvas');
    output.width = request.targetWidth;
    output.height = request.targetHeight;
    const ctx = output.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, output.width, output.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, output.width, output.height);
  }

  return dataUrlToBytes(output.toDataURL('image/jpeg', request.quality));
};

function nameOf(value: unknown): string | null {
  return value instanceof PDFName ? value.asString().replace(/^\//, '') : null;
}

/** PDF ドキュメント内の埋め込み画像情報を集める */
function collectImageInfo(
  pdfDoc: PDFDocument,
): { ref: PDFRef; stream: PDFRawStream; info: EmbeddedImageInfo }[] {
  const context = pdfDoc.context;
  const indirectObjects = context.enumerateIndirectObjects();

  // 透明マスクとして参照されている画像は、劣化させないため対象から外す
  const smaskTargets = new Set<string>();
  for (const [, obj] of indirectObjects) {
    if (!(obj instanceof PDFRawStream)) continue;
    const smask = obj.dict.get(PDFName.of('SMask'));
    if (smask instanceof PDFRef) smaskTargets.add(smask.toString());
  }

  const results: { ref: PDFRef; stream: PDFRawStream; info: EmbeddedImageInfo }[] = [];

  for (const [ref, obj] of indirectObjects) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (nameOf(dict.lookupMaybe(PDFName.of('Subtype'), PDFName)) !== 'Image') continue;

    const width = dict.lookupMaybe(PDFName.of('Width'), PDFNumber)?.asNumber() ?? 0;
    const height = dict.lookupMaybe(PDFName.of('Height'), PDFNumber)?.asNumber() ?? 0;
    const bitsPerComponent = dict.lookupMaybe(PDFName.of('BitsPerComponent'), PDFNumber)?.asNumber() ?? 8;

    // フィルタ (複数フィルタは対象外)
    const filterObj = dict.lookup(PDFName.of('Filter'));
    let filter = '';
    if (filterObj instanceof PDFName) {
      filter = nameOf(filterObj) ?? '';
    } else if (filterObj instanceof PDFArray) {
      filter = 'multi';
    }

    // 色空間 → チャンネル数
    let components: number | null = null;
    const colorSpace = dict.lookup(PDFName.of('ColorSpace'));
    if (colorSpace instanceof PDFName) {
      const cs = nameOf(colorSpace);
      if (cs === 'DeviceRGB' || cs === 'CalRGB') components = 3;
      else if (cs === 'DeviceGray' || cs === 'CalGray') components = 1;
      else if (cs === 'DeviceCMYK') components = 4;
    } else if (colorSpace instanceof PDFArray && colorSpace.size() >= 2) {
      const base = nameOf(colorSpace.lookup(0));
      if (base === 'ICCBased') {
        const iccRef = colorSpace.get(1);
        const iccStream = iccRef instanceof PDFRef ? context.lookup(iccRef) : undefined;
        if (iccStream instanceof PDFStream) {
          components = iccStream.dict.lookupMaybe(PDFName.of('N'), PDFNumber)?.asNumber() ?? null;
        }
      } else if (base === 'CalRGB') {
        components = 3;
      } else if (base === 'CalGray') {
        components = 1;
      }
    }

    const imageMask = dict.lookupMaybe(PDFName.of('ImageMask'), PDFBool)?.asBoolean() ?? false;

    results.push({
      ref,
      stream: obj,
      info: {
        width,
        height,
        components,
        bitsPerComponent,
        filter,
        hasSMask: dict.get(PDFName.of('SMask')) !== undefined,
        isSMaskTarget: smaskTargets.has(ref.toString()),
        isImageMask: imageMask,
        hasDecode: dict.get(PDFName.of('Decode')) !== undefined,
        encodedBytes: obj.getContentsSize(),
      },
    });
  }

  return results;
}

/** FlateDecode された画像の生ピクセルを取り出す。失敗したら null */
function extractPixels(stream: PDFRawStream, info: EmbeddedImageInfo): Uint8Array | null {
  try {
    const decoded = decodePDFRawStream(stream).decode();
    const expected = info.width * info.height * (info.components ?? 0);
    if (info.filter === '') {
      return decoded.length === expected ? decoded : null;
    }

    // DecodeParms は辞書、または辞書の配列 (先頭要素を使う)
    let predictor = 1;
    let columns = info.width;
    let colors = info.components ?? 1;
    const parmsObj = stream.dict.lookup(PDFName.of('DecodeParms'));
    let parmsDict: PDFDict | null = null;
    if (parmsObj instanceof PDFDict) {
      parmsDict = parmsObj;
    } else if (parmsObj instanceof PDFArray) {
      const first = parmsObj.lookup(0);
      if (first instanceof PDFDict) parmsDict = first;
    }
    if (parmsDict) {
      predictor = parmsDict.lookupMaybe(PDFName.of('Predictor'), PDFNumber)?.asNumber() ?? predictor;
      columns = parmsDict.lookupMaybe(PDFName.of('Columns'), PDFNumber)?.asNumber() ?? columns;
      colors = parmsDict.lookupMaybe(PDFName.of('Colors'), PDFNumber)?.asNumber() ?? colors;
    }
    if (columns !== info.width) return null;

    const pixels = removePdfPredictor(decoded, {
      predictor,
      columns,
      colors,
      bitsPerComponent: info.bitsPerComponent,
    });
    return pixels.length === expected ? pixels : null;
  } catch {
    return null;
  }
}

export interface CompressPdfResult {
  bytes: Uint8Array;
  /** 検出した埋め込み画像の総数 */
  imagesFound: number;
  /** 実際に再圧縮した画像の数 */
  imagesRecompressed: number;
  /** 圧縮効果がなかったため通常版を採用した場合 true */
  fellBack: boolean;
}

/**
 * 生成済みPDFの埋め込み画像だけを再圧縮して軽量化する。
 * テキスト・ベクターは保持される。ブラウザ/Node 両対応 (再エンコード差し替え時)。
 */
export async function compressPdfBytes(
  pdfBytes: Uint8Array,
  level: CompressionLevel,
  onProgress?: (current: number, total: number) => void,
  reencode: ImageReencoder = browserReencodeImage,
): Promise<CompressPdfResult> {
  const preset = COMPRESSION_PRESETS[level];
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const pageSizes = pdfDoc.getPages().map((p) => p.getSize());
  const maxPixelDimension = computeMaxPixelDimension(pageSizes, preset.maxDpi);

  const images = collectImageInfo(pdfDoc);
  const targets = images.filter((entry) => planImageCompression(entry.info, maxPixelDimension) !== null);

  let done = 0;
  let recompressed = 0;
  onProgress?.(0, targets.length);

  for (const entry of targets) {
    const plan = planImageCompression(entry.info, maxPixelDimension)!;
    try {
      let request: ReencodeRequest | null = null;
      if (entry.info.filter === 'DCTDecode') {
        request = {
          format: 'jpeg',
          data: entry.stream.getContents(),
          width: entry.info.width,
          height: entry.info.height,
          components: entry.info.components as 1 | 3,
          targetWidth: plan.targetWidth,
          targetHeight: plan.targetHeight,
          quality: preset.jpegQuality,
        };
      } else {
        const pixels = extractPixels(entry.stream, entry.info);
        if (pixels) {
          request = {
            format: 'pixels',
            data: pixels,
            width: entry.info.width,
            height: entry.info.height,
            components: entry.info.components as 1 | 3,
            targetWidth: plan.targetWidth,
            targetHeight: plan.targetHeight,
            quality: preset.jpegQuality,
          };
        }
      }

      if (request) {
        const jpegBytes = await reencode(request);
        // 小さくならない再圧縮は劣化だけが残るので採用しない
        if (jpegBytes && jpegBytes.length < entry.info.encodedBytes) {
          const interpolate = entry.stream.dict.lookupMaybe(PDFName.of('Interpolate'), PDFBool)?.asBoolean();
          const newStream = pdfDoc.context.stream(jpegBytes, {
            Type: 'XObject',
            Subtype: 'Image',
            Width: plan.targetWidth,
            Height: plan.targetHeight,
            BitsPerComponent: 8,
            ColorSpace: entry.info.components === 3 ? 'DeviceRGB' : 'DeviceGray',
            Filter: 'DCTDecode',
            ...(interpolate ? { Interpolate: true } : {}),
          });
          pdfDoc.context.assign(entry.ref, newStream);
          recompressed++;
        }
      }
    } catch (e) {
      // 1枚の失敗で全体を止めない (その画像は元のまま保持)
      console.error('Image recompression failed, keeping original:', e);
    }
    done++;
    onProgress?.(done, targets.length);
  }

  if (recompressed === 0) {
    return { bytes: pdfBytes, imagesFound: images.length, imagesRecompressed: 0, fellBack: true };
  }

  const compressed = await pdfDoc.save({ useObjectStreams: true });
  if (compressed.length >= pdfBytes.length) {
    return { bytes: pdfBytes, imagesFound: images.length, imagesRecompressed: recompressed, fellBack: true };
  }
  return { bytes: compressed, imagesFound: images.length, imagesRecompressed: recompressed, fellBack: false };
}

/** バイト数を読みやすい表記にする */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
