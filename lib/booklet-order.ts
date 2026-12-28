import type { PageData } from './pdf-utils';

export type ScanOrderPreset = 'outer-first' | 'inner-first';

export const SCAN_ORDER_PRESETS: Record<
  ScanOrderPreset,
  { label: string; shortLabel: string; description: string }
> = {
  'outer-first': {
    label: '表（外側）を先に全部スキャン → 次に裏',
    shortLabel: '表先スキャン',
    description: '前半に全用紙の表側（N/1, N-2/3…）、後半に全用紙の裏側（2/N-1, 4/N-3…）をスキャンしたPDF',
  },
  'inner-first': {
    label: '裏（内側）を先に全部スキャン → 次に表',
    shortLabel: '裏先スキャン',
    description: '前半に全用紙の裏側（2/N-1, 4/N-3…）、後半に全用紙の表側（N/1, N-2/3…）をスキャンしたPDF',
  },
};

/**
 * 小冊子（中綴じ）の見開きスキャン構造から、PDFのページ番号と left/right だけで
 * 本来のページ番号（1〜N）を割り当てて並び替える。
 *
 * 例: 8ページ・左綴じの場合
 *   - 1枚目の用紙 表(outer): left=8, right=1
 *   - 1枚目の用紙 裏(inner): left=2, right=7
 *   - 2枚目の用紙 表(outer): left=6, right=3
 *   - 2枚目の用紙 裏(inner): left=4, right=5
 */
export function assignBookletOrder(
  pages: PageData[],
  preset: ScanOrderPreset,
  binding: 'left' | 'right',
): PageData[] {
  if (pages.length === 0) return [];

  const hasSplit = pages.some((p) => p.part === 'left' || p.part === 'right');

  if (!hasSplit) {
    // 分割していない単一ページPDFの場合は、元のPDFページ順をそのまま割り当てる
    return [...pages]
      .sort((a, b) => a.originalPageIndex - b.originalPageIndex)
      .map((page, index) => ({
        ...page,
        confirmedNumber: index + 1,
      }));
  }

  // 見開きPDFページ番号 (originalPageIndex) の総数から単一ページ総数 N を算出
  const maxSpreadIndex = Math.max(...pages.map((p) => p.originalPageIndex));
  const totalSpreads = maxSpreadIndex + 1;
  const N = totalSpreads * 2;
  const isRightBound = binding === 'right';

  const halfSpreads = Math.ceil(totalSpreads / 2); // 用紙枚数 S

  const numbered = pages.map((page) => {
    const k = page.originalPageIndex; // 0-based PDF page index
    const isFirstHalf = k < halfSpreads;
    // 用紙の束を裏返して後半をスキャンするため、後半の用紙順は逆順になる (S-1 → 0)
    const sheetIndex = isFirstHalf ? k : halfSpreads - 1 - (k - halfSpreads);
    const isOuter = preset === 'outer-first' ? isFirstHalf : !isFirstHalf;

    let pageNum: number;
    if (isOuter) {
      if (isRightBound) {
        pageNum = page.part === 'left' ? 2 * sheetIndex + 1 : N - 2 * sheetIndex;
      } else {
        pageNum = page.part === 'left' ? N - 2 * sheetIndex : 2 * sheetIndex + 1;
      }
    } else {
      if (isRightBound) {
        pageNum = page.part === 'left' ? N - 1 - 2 * sheetIndex : 2 * sheetIndex + 2;
      } else {
        pageNum = page.part === 'left' ? 2 * sheetIndex + 2 : N - 1 - 2 * sheetIndex;
      }
    }

    return {
      ...page,
      confirmedNumber: pageNum,
    };
  });

  numbered.sort((a, b) => a.confirmedNumber - b.confirmedNumber);
  return numbered;
}
