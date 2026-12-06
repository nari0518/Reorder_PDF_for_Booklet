/**
 * ページ番号（ノンブル）の候補抽出・選定ロジック。
 *
 * ブラウザ API に依存しない純粋関数だけを置くことで、単体で検証できるようにする。
 * 実際の検出は次の2段構え:
 *   1. PDF のテキストレイヤーに埋め込まれた数字 (lib/pdf-utils.ts)
 *   2. スキャン画像に対する OCR (lib/ocr.ts)
 * どちらも、ここで定義した候補スコアリングを通して最終的な番号を選ぶ。
 */

export type PageNumberSource = 'text-layer' | 'ocr' | 'none';
export type PageNumberRegion = 'bottom' | 'top' | 'corner';

export interface PageNumberCandidate {
  /** 検出されたページ番号 */
  value: number;
  /** 0-100 の確信度 (OCR の word confidence、テキストレイヤーは固定値) */
  confidence: number;
  region: PageNumberRegion;
  /** ページ幅に対する候補の中心位置 0(左端)-1(右端)。不明なら undefined */
  centerX?: number;
  /** 元の文字列 (デバッグ・表示用) */
  raw?: string;
  source: Exclude<PageNumberSource, 'none'>;
}

/** 全角数字などを半角にそろえる */
export function normalizeDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[٠-٩]/g, (ch) => String(ch.charCodeAt(0) - 0x660));
}

const DECORATION_CHARS = /^[-–—―ー~〜・.…·:：;；()[\]{}'"'''<>«»|/\\\s]+|[-–—―ー~〜・.…·:：;；()[\]{}'"'''<>«»|/\\\s]+$/g;

/**
 * 1トークンからページ番号を取り出す。
 * "12" / "-12-" / "p.12" / "P. 12" / "第12ページ" / "12ページ" / "12 / 50" などを受理し、
 * "第3章" "2024年" "100円" のような無関係な数字は受理しない。
 */
export function parsePageNumberToken(raw: string): number | null {
  if (!raw) return null;
  let token = normalizeDigits(raw).trim().toLowerCase();
  if (!token) return null;

  // "12/50" (現在ページ/総ページ) 形式は先頭を採用
  const slashMatch = token.match(/^(\d{1,4})\s*\/\s*\d{1,4}$/);
  if (slashMatch) return toPlausibleNumber(slashMatch[1]);

  token = token
    .replace(/^(p\.?|page|第)\s*/, '')
    .replace(/\s*(ページ|頁|p\.?)$/, '')
    .replace(DECORATION_CHARS, '');

  if (!/^\d{1,4}$/.test(token)) return null;
  return toPlausibleNumber(token);
}

function toPlausibleNumber(digits: string): number | null {
  const value = parseInt(digits, 10);
  if (!Number.isFinite(value) || value < 1 || value > 9999) return null;
  return value;
}

/**
 * 候補のスコア。高いほどページ番号らしい。
 * - 確信度を土台にする
 * - ページ端 (左右コーナー寄り) にある数字を優先する
 *   (柱の章番号など、中央付近の無関係な数字との競合対策)。
 *   ただし中央揃えのノンブルも一般的なので、単独候補の場合はボーナスなしでも選ばれる。
 * - 下端を上端より少し優先する
 * - 年号らしい数字 (1900-2099) は減点する
 */
export function scorePageNumberCandidate(candidate: PageNumberCandidate): number {
  let score = Math.max(0, Math.min(100, candidate.confidence));
  if (candidate.centerX !== undefined) {
    const edgeFactor = Math.abs(candidate.centerX - 0.5) * 2; // 0=中央, 1=端
    score += edgeFactor * 18;
  }
  score += candidate.region === 'bottom' ? 8 : candidate.region === 'corner' ? 6 : 3;
  if (candidate.value >= 1900 && candidate.value <= 2099) score -= 30;
  return score;
}

/** 候補一覧から最もページ番号らしいものを1つ選ぶ */
export function pickBestPageNumberCandidate(
  candidates: PageNumberCandidate[],
): PageNumberCandidate | null {
  let best: PageNumberCandidate | null = null;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    if (toPlausibleNumber(String(candidate.value)) === null) continue;
    const score = scorePageNumberCandidate(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

export interface TextItemLike {
  text: string;
  /** ページ幅に対する中心位置 0-1 */
  centerX: number;
  /** ページ上端からの中心位置 0-1 (0=上端) */
  centerY: number;
}

/** ノンブルがあり得る帯 (上端・下端) に入っているか */
export function isInPageNumberBand(centerY: number): boolean {
  return centerY <= 0.13 || centerY >= 0.85;
}

/**
 * テキストレイヤーのアイテム群からページ番号を探す。
 * 上端・下端の帯にあるアイテムだけを対象にする。
 */
export function findPageNumberInTextItems(items: TextItemLike[]): PageNumberCandidate | null {
  const candidates: PageNumberCandidate[] = [];
  for (const item of items) {
    if (!isInPageNumberBand(item.centerY)) continue;
    for (const token of item.text.split(/\s+/)) {
      const value = parsePageNumberToken(token);
      if (value === null) continue;
      candidates.push({
        value,
        confidence: 95,
        region: item.centerY >= 0.85 ? 'bottom' : 'top',
        centerX: item.centerX,
        raw: token,
        source: 'text-layer',
      });
    }
  }
  return pickBestPageNumberCandidate(candidates);
}

export interface OcrWordLike {
  text: string;
  /** 0-100 */
  confidence: number;
  /** ページ幅に対する単語中心位置 0-1 */
  centerX: number;
}

/** OCR で得た単語群 (数字ホワイトリスト済み想定) からページ番号候補を取り出す */
export function extractCandidatesFromOcrWords(
  words: OcrWordLike[],
  region: PageNumberRegion,
): PageNumberCandidate[] {
  const candidates: PageNumberCandidate[] = [];
  for (const word of words) {
    // OCR 結果には "12" のほか "1 2" のように分割された数字が混ざることがあるため、
    // 空白を除いたうえでトークンとして解釈する
    const value = parsePageNumberToken(word.text.replace(/\s+/g, ''));
    if (value === null) continue;
    candidates.push({
      value,
      confidence: word.confidence,
      region,
      centerX: word.centerX,
      raw: word.text,
      source: 'ocr',
    });
  }
  return candidates;
}

export interface DetectedPageLike {
  detectedNumber: number;
  detectionConfidence: number | null;
  detectionSource: PageNumberSource;
}

/**
 * 同じ番号が複数ページから検出された場合の後処理。
 * より確信度の高い方を残し、他方は未検出に戻す (手動修正の対象にする)。
 */
export function resolveDuplicateDetections<T extends DetectedPageLike>(pages: T[]): T[] {
  const bestIndexByNumber = new Map<number, number>();
  pages.forEach((page, index) => {
    if (page.detectedNumber < 1) return;
    const current = bestIndexByNumber.get(page.detectedNumber);
    if (
      current === undefined ||
      (page.detectionConfidence ?? 0) > (pages[current].detectionConfidence ?? 0)
    ) {
      bestIndexByNumber.set(page.detectedNumber, index);
    }
  });

  return pages.map((page, index) => {
    if (page.detectedNumber < 1) return page;
    if (bestIndexByNumber.get(page.detectedNumber) === index) return page;
    return { ...page, detectedNumber: -1, detectionConfidence: null, detectionSource: 'none' as const };
  });
}
