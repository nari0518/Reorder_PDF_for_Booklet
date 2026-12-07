import { PDFDocument, degrees } from 'pdf-lib';
import { findPageNumberInTextItems, type PageNumberSource, type TextItemLike } from './page-number';

export type PageData = {
  id: string;
  originalPageIndex: number;
  part: 'full' | 'left' | 'right';
  thumbnailUrl: string;
  detectedNumber: number;
  /** 検出方法: テキストレイヤー / OCR / 未検出 */
  detectionSource: PageNumberSource;
  /** 検出の確信度 0-100 (未検出は null) */
  detectionConfidence: number | null;
  confirmedNumber: number;
};

export function loadPdfJS(): Promise<any> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined') {
      reject(new Error('Browser environment only'));
      return;
    }
    const win = window as any;
    if (win.pdfjsLib) {
      resolve(win.pdfjsLib);
      return;
    }

    // Check if script element is already added
    const existing = document.getElementById('pdfjs-cdn-script');
    if (existing) {
      const handleLoad = () => resolve(win.pdfjsLib);
      const handleError = (e: any) => reject(e);
      existing.addEventListener('load', handleLoad);
      existing.addEventListener('error', handleError);
      return;
    }

    const script = document.createElement('script');
    script.id = 'pdfjs-cdn-script';
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    script.async = true;
    script.onload = () => {
      const pdfjsLib = win.pdfjsLib;
      if (pdfjsLib) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(pdfjsLib);
      } else {
        reject(new Error('pdfjsLib not found on window object after load'));
      }
    };
    script.onerror = (err) => reject(err);
    document.head.appendChild(script);
  });
}

/**
 * PDF のテキストレイヤーからページ番号候補を探す。
 * デジタル PDF なら OCR より高速・正確なので最初に試す。
 * 返り値はページ全体 (分割前) の座標系でのアイテム列。
 */
async function extractTextItems(page: any, viewport: any): Promise<TextItemLike[]> {
  try {
    const textContent = await page.getTextContent();
    const items: TextItemLike[] = [];
    for (const item of textContent.items ?? []) {
      if (!item || typeof item.str !== 'string' || !item.str.trim()) continue;
      if (!Array.isArray(item.transform)) continue;
      const [vx, vy] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
      items.push({
        text: item.str,
        centerX: vx / viewport.width,
        centerY: vy / viewport.height,
      });
    }
    return items;
  } catch {
    return [];
  }
}

/** テキストアイテム列から、対象範囲 (全体/左半分/右半分) のページ番号を検出する */
function detectFromTextItems(
  items: TextItemLike[],
  part: 'full' | 'left' | 'right',
): { detectedNumber: number; detectionSource: PageNumberSource; detectionConfidence: number | null } {
  const scoped = items
    .filter((item) => part === 'full' || (part === 'left' ? item.centerX < 0.5 : item.centerX >= 0.5))
    .map((item) => ({
      ...item,
      centerX: part === 'full' ? item.centerX : part === 'left' ? item.centerX * 2 : (item.centerX - 0.5) * 2,
    }));
  const candidate = findPageNumberInTextItems(scoped);
  if (!candidate) return { detectedNumber: -1, detectionSource: 'none', detectionConfidence: null };
  return {
    detectedNumber: candidate.value,
    detectionSource: 'text-layer',
    detectionConfidence: Math.round(candidate.confidence),
  };
}

export async function extractPages(
  file: File,
  splitBooklet: boolean,
  onProgress: (current: number, total: number) => void
): Promise<PageData[]> {
  const pdfjsLib = await loadPdfJS();

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const numPages = pdf.numPages;
  const pagesData: PageData[] = [];

  let totalOperations = splitBooklet ? numPages * 2 : numPages;
  let currentOperation = 0;

  for (let i = 1; i <= numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    canvas.width = viewport.width;
    canvas.height = viewport.height;

    await page.render({ canvasContext: context, viewport }).promise;

    // テキストレイヤーがあれば OCR より先にページ番号を拾う
    const textItems = await extractTextItems(page, viewport);

    if (splitBooklet) {
      // Left half
      const leftCanvas = document.createElement('canvas');
      leftCanvas.width = canvas.width / 2;
      leftCanvas.height = canvas.height;
      const leftCtx = leftCanvas.getContext('2d')!;
      leftCtx.fillStyle = '#ffffff';
      leftCtx.fillRect(0, 0, leftCanvas.width, leftCanvas.height);
      leftCtx.drawImage(canvas, 0, 0, canvas.width / 2, canvas.height, 0, 0, canvas.width / 2, canvas.height);
      const leftDataUrl = leftCanvas.toDataURL('image/jpeg', 0.8);
      
      currentOperation++;
      onProgress(currentOperation, totalOperations);
      
      pagesData.push({
        id: `page-${i}-left`,
        originalPageIndex: i - 1,
        part: 'left',
        thumbnailUrl: leftDataUrl,
        ...detectFromTextItems(textItems, 'left'),
        confirmedNumber: -1,
      });

      // Right half
      const rightCanvas = document.createElement('canvas');
      rightCanvas.width = canvas.width / 2;
      rightCanvas.height = canvas.height;
      const rightCtx = rightCanvas.getContext('2d')!;
      rightCtx.fillStyle = '#ffffff';
      rightCtx.fillRect(0, 0, rightCanvas.width, rightCanvas.height);
      rightCtx.drawImage(canvas, canvas.width / 2, 0, canvas.width / 2, canvas.height, 0, 0, canvas.width / 2, canvas.height);
      const rightDataUrl = rightCanvas.toDataURL('image/jpeg', 0.8);
      
      currentOperation++;
      onProgress(currentOperation, totalOperations);
      
      pagesData.push({
        id: `page-${i}-right`,
        originalPageIndex: i - 1,
        part: 'right',
        thumbnailUrl: rightDataUrl,
        ...detectFromTextItems(textItems, 'right'),
        confirmedNumber: -1,
      });
    } else {
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      currentOperation++;
      onProgress(currentOperation, totalOperations);
      
      pagesData.push({
        id: `page-${i}-full`,
        originalPageIndex: i - 1,
        part: 'full',
        thumbnailUrl: dataUrl,
        ...detectFromTextItems(textItems, 'full'),
        confirmedNumber: -1,
      });
    }
  }

  return pagesData;
}

export async function generatePdf(
  originalFile: File,
  pagesData: PageData[],
  outputFormat: 'single' | 'spread' | 'booklet',
  binding: 'left' | 'right'
): Promise<Uint8Array> {
  const originalBytes = await originalFile.arrayBuffer();
  const pdfDoc = await PDFDocument.load(originalBytes);
  const newPdf = await PDFDocument.create();

  // Extract all needed parts into a flat list of single pages
  const singlePages = [];
  
  for (const pd of pagesData) {
    const origPage = pdfDoc.getPages()[pd.originalPageIndex];
    const { width, height } = origPage.getSize();
    
    if (pd.part === 'full') {
      const embedded = await newPdf.embedPage(origPage);
      singlePages.push({ embedded, width, height, part: 'full' });
    } else if (pd.part === 'left') {
      const embedded = await newPdf.embedPage(origPage, { left: 0, right: width / 2, bottom: 0, top: height });
      singlePages.push({ embedded, width: width / 2, height, part: 'left' });
    } else if (pd.part === 'right') {
      const embedded = await newPdf.embedPage(origPage, { left: width / 2, right: width, bottom: 0, top: height });
      singlePages.push({ embedded, width: width / 2, height, part: 'right' });
    }
  }

  if (outputFormat === 'single') {
    for (const sp of singlePages) {
      const page = newPdf.addPage([sp.width, sp.height]);
      page.drawPage(sp.embedded, { x: 0, y: 0 });
    }
  } else if (outputFormat === 'spread') {
    // 2-up reading spreads
    const isRightBound = binding === 'right';
    const spreads = [];
    
    if (isRightBound) {
      spreads.push([singlePages[0], null]); // [Page 1, Blank]
      for (let i = 1; i < singlePages.length; i += 2) {
        spreads.push([singlePages[i+1] || null, singlePages[i]]); // [Page 3, Page 2]
      }
    } else {
      spreads.push([null, singlePages[0]]); // [Blank, Page 1]
      for (let i = 1; i < singlePages.length; i += 2) {
        spreads.push([singlePages[i], singlePages[i+1] || null]); // [Page 2, Page 3]
      }
    }

    for (const spread of spreads) {
      const leftPage = spread[0];
      const rightPage = spread[1];
      
      const singleWidth = leftPage ? leftPage.width : (rightPage ? rightPage.width : 595.28);
      const singleHeight = leftPage ? leftPage.height : (rightPage ? rightPage.height : 841.89);
      
      const spreadPage = newPdf.addPage([singleWidth * 2, singleHeight]);
      
      if (leftPage) {
        spreadPage.drawPage(leftPage.embedded, { x: 0, y: 0 });
      }
      if (rightPage) {
        spreadPage.drawPage(rightPage.embedded, { x: singleWidth, y: 0 });
      }
    }
  } else if (outputFormat === 'booklet') {
    // Booklet imposition
    let N = singlePages.length;
    // Pad to multiple of 4
    while (N % 4 !== 0) {
      singlePages.push(null as any);
      N++;
    }

    const isRightBound = binding === 'right';
    const sheets = N / 4;

    for (let i = 0; i < sheets; i++) {
      // Front side
      let frontLeft, frontRight;
      if (isRightBound) {
        frontLeft = singlePages[2 * i];
        frontRight = singlePages[N - 1 - 2 * i];
      } else {
        frontLeft = singlePages[N - 1 - 2 * i];
        frontRight = singlePages[2 * i];
      }

      // Back side
      let backLeft, backRight;
      if (isRightBound) {
        backLeft = singlePages[N - 2 - 2 * i];
        backRight = singlePages[2 * i + 1];
      } else {
        backLeft = singlePages[2 * i + 1];
        backRight = singlePages[N - 2 - 2 * i];
      }

      // Draw Front
      const singleWidth = (frontLeft || frontRight || backLeft || backRight || {width: 595.28}).width;
      const singleHeight = (frontLeft || frontRight || backLeft || backRight || {height: 841.89}).height;

      const frontPage = newPdf.addPage([singleWidth * 2, singleHeight]);
      if (frontLeft) frontPage.drawPage(frontLeft.embedded, { x: 0, y: 0 });
      if (frontRight) frontPage.drawPage(frontRight.embedded, { x: singleWidth, y: 0 });

      // Draw Back
      const backPage = newPdf.addPage([singleWidth * 2, singleHeight]);
      if (backLeft) backPage.drawPage(backLeft.embedded, { x: 0, y: 0 });
      if (backRight) backPage.drawPage(backRight.embedded, { x: singleWidth, y: 0 });
    }
  }

  return await newPdf.save({ useObjectStreams: true });
}
