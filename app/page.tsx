'use client';

import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Upload, FileText, Loader2, CheckCircle, Download, ChevronRight, ChevronLeft, RefreshCw, Trash2, ZoomIn, X } from 'lucide-react';
import { extractPages, generatePdf, PageData } from '@/lib/pdf-utils';
import { detectPageNumbersWithOcr } from '@/lib/ocr';
import { compressPdfBytes, formatFileSize, COMPRESSION_PRESETS, CompressionLevel } from '@/lib/compress';
import { assignBookletOrder, SCAN_ORDER_PRESETS, type ScanOrderPreset } from '@/lib/booklet-order';

export default function App() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const [file, setFile] = useState<File | null>(null);
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  
  // Settings
  const [splitBooklet, setSplitBooklet] = useState(true);
  const [sortMode, setSortMode] = useState<'booklet' | 'ocr'>('booklet');
  const [scanPreset, setScanPreset] = useState<ScanOrderPreset>('outer-first');
  const [outputFormat, setOutputFormat] = useState<'single' | 'spread' | 'booklet'>('single');
  const [binding, setBinding] = useState<'left' | 'right'>('left');
  const [compressOutput, setCompressOutput] = useState(false);
  const [compressionEngine, setCompressionEngine] = useState<'ilovepdf' | 'browser'>('ilovepdf');
  const [compressionLevel, setCompressionLevel] = useState<CompressionLevel>('standard');

  // Processing State
  const [progress, setProgress] = useState({ current: 0, total: 0, message: '' });
  const [pages, setPages] = useState<PageData[]>([]);

  // Result State
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [resultInfo, setResultInfo] = useState<{
    outputBytes: number;
    sourceBytes: number;
    compressionApplied: boolean;
    compressionFellBack: boolean;
    imagesRecompressed: number;
    duplicatesRemoved: number;
  } | null>(null);

  // Drag & Drop / Preview State
  const [isDragging, setIsDragging] = useState(false);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [previewZoomed, setPreviewZoomed] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);

  // 画面外にファイルを落としたときにブラウザがPDFを開いてしまうのを防ぐ
  useEffect(() => {
    const prevent = (e: DragEvent) => e.preventDefault();
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  const acceptFile = (selected: File | null | undefined) => {
    if (!selected) return;
    const isPdf = selected.type === 'application/pdf' || selected.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      alert('PDFファイルを選択してください。');
      return;
    }
    setFile(selected);
    setStep(2);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    acceptFile(e.target.files?.[0]);
    // 同じファイルを選び直せるようにリセット
    e.target.value = '';
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current++;
    if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current--;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    acceptFile(e.dataTransfer.files?.[0]);
  };

  const startProcessing = async () => {
    if (!file) return;
    setStep(3);
    setProgress({ current: 0, total: 100, message: 'PDFからページを抽出中...' });
    
    try {
      // 1. Extract pages
      const extractedPages = await extractPages(file, splitBooklet, (current, total) => {
        setProgress({ current, total, message: `${total}ページ中${current}ページ目を抽出中...` });
      });

      // 2. Reorder pages
      let updatedPages: PageData[];
      if (sortMode === 'booklet') {
        updatedPages = assignBookletOrder(extractedPages, scanPreset, binding);
      } else {
        // テキストレイヤーから拾えたページは extractPages 内で検出済み。
        // 残り (スキャン画像など) はブラウザ内 OCR で検出する。外部 API は使わない。
        updatedPages = [...extractedPages];
        const needsOcr = updatedPages.some((p) => p.detectedNumber === -1);
        if (needsOcr) {
          setProgress({ current: 0, total: 100, message: 'OCRエンジンを読み込み中...（初回は数MBのダウンロードがあります）' });
          try {
            updatedPages = await detectPageNumbersWithOcr(updatedPages, (done, total) => {
              setProgress({ current: done, total, message: `OCRでページ番号を検出中 (${total}ページ中 ${done}ページ完了)...` });
            });
          } catch (ocrError) {
            // OCR が使えない環境でも、仮番号で確認画面に進めるようにする
            console.error(ocrError);
            alert('OCRエンジンの読み込みに失敗しました。ページ番号は仮番号が入るので、確認画面で手動で修正してください。');
          }
        }

        updatedPages = updatedPages.map((page, index) => ({
          ...page,
          confirmedNumber: page.detectedNumber !== -1 ? page.detectedNumber : index + 1,
        }));

        // Auto sort by confirmed number
        updatedPages.sort((a, b) => {
          if (a.confirmedNumber === -1 && b.confirmedNumber === -1) return a.originalPageIndex - b.originalPageIndex;
          if (a.confirmedNumber === -1) return 1;
          if (b.confirmedNumber === -1) return -1;
          return a.confirmedNumber - b.confirmedNumber;
        });
      }

      setPages(updatedPages);
      setStep(4);
    } catch (error) {
      console.error(error);
      alert('処理中にエラーが発生しました。');
      setStep(2);
    }
  };

  const applyBookletPreset = (preset: ScanOrderPreset) => {
    setScanPreset(preset);
    setSortMode('booklet');
    setPages((prev) => assignBookletOrder(prev, preset, binding));
  };

  const handleNumberChange = (id: string, value: string) => {
    const num = parseInt(value, 10);
    setPages(pages.map(p => p.id === id ? { ...p, confirmedNumber: isNaN(num) ? 0 : num } : p));
  };

  const handleDeletePage = (id: string) => {
    setPages(pages.filter(p => p.id !== id));
  };

  const sortPages = () => {
    const sorted = [...pages].sort((a, b) => a.confirmedNumber - b.confirmedNumber);
    setPages(sorted);
  };

  const handleGenerate = async () => {
    if (!file) return;
    setProgress({ current: 0, total: 100, message: '最終PDFを生成中...' });
    setStep(3);

    try {
      let pdfBytes = await generatePdf(file, pages, outputFormat, binding);
      let compressionApplied = false;
      let compressionFellBack = false;
      let imagesRecompressed = 0;
      let duplicatesRemoved = 0;

      if (compressOutput) {
        let usedIlovePdf = false;
        if (compressionEngine === 'ilovepdf') {
          setProgress({ current: 50, total: 100, message: 'iLovePDF APIでPDFを軽量化中...' });
          try {
            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), file.name || 'document.pdf');
            form.append('level', compressionLevel);
            const res = await fetch('/api/compress', { method: 'POST', body: form });
            if (res.ok) {
              const compressedBuffer = new Uint8Array(await res.arrayBuffer());
              if (compressedBuffer.length < pdfBytes.length) {
                pdfBytes = compressedBuffer;
                compressionApplied = true;
              } else {
                compressionFellBack = true;
              }
              usedIlovePdf = true;
            } else {
              console.warn('iLovePDF API failed, falling back to browser compression:', res.status);
            }
          } catch (e) {
            console.warn('iLovePDF API error, falling back to browser compression:', e);
          }
        }

        if (!usedIlovePdf) {
          setProgress({ current: 0, total: 100, message: 'PDFを軽量化中（ブラウザ内）...' });
          const compressed = await compressPdfBytes(pdfBytes, compressionLevel, (current, total) => {
            setProgress({ current, total, message: total > 0 ? `PDFを軽量化中 (画像 ${total}件中 ${current}件を再圧縮)...` : 'PDFを軽量化中...' });
          });
          pdfBytes = compressed.bytes;
          compressionApplied = !compressed.fellBack;
          compressionFellBack = compressed.fellBack;
          imagesRecompressed = compressed.imagesRecompressed;
          duplicatesRemoved = compressed.duplicatesRemoved;
        }
      }

      const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      setResultUrl(url);
      setResultInfo({
        outputBytes: pdfBytes.length,
        sourceBytes: file.size,
        compressionApplied,
        compressionFellBack,
        imagesRecompressed,
        duplicatesRemoved,
      });
      setStep(5);
    } catch (error) {
      console.error(error);
      alert('PDFの生成中にエラーが発生しました。');
      setStep(4);
    }
  };

  // 拡大プレビュー表示中のキーボード操作 (Escで閉じる / ←→で前後ページ)
  useEffect(() => {
    if (previewIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewIndex(null);
      if (e.key === 'ArrowRight') {
        setPreviewZoomed(false);
        setPreviewIndex((prev) => (prev === null ? prev : Math.min(prev + 1, pages.length - 1)));
      }
      if (e.key === 'ArrowLeft') {
        setPreviewZoomed(false);
        setPreviewIndex((prev) => (prev === null ? prev : Math.max(prev - 1, 0)));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewIndex, pages.length]);

  const previewPage = previewIndex !== null ? pages[previewIndex] : undefined;

  if (!mounted) {
    return <div className="min-h-screen bg-stone-50 text-stone-900 font-sans" />;
  }

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900 font-sans selection:bg-indigo-100 selection:text-indigo-900">
      <header className="bg-white border-b border-stone-200 px-6 py-4 sticky top-0 z-10">
        <div className="max-w-5xl mx-auto flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center text-white">
            <FileText size={18} />
          </div>
          <h1 className="text-xl font-semibold tracking-tight">PDF並び替え＆小冊子作成</h1>
        </div>
      </header>

      <main className="max-w-5xl mx-auto p-6 py-12">
        <AnimatePresence mode="wait">
          {step === 1 && (
            <motion.div
              key="step1"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="max-w-xl mx-auto"
            >
              <div className="text-center mb-8">
                <h2 className="text-3xl font-medium tracking-tight mb-3">PDFをアップロード</h2>
                <p className="text-stone-500">ページを抽出し、OCRでページ番号を検出して並び替えます。処理はブラウザ内で行われ、ページ画像が外部に送信されることはありません。</p>
              </div>
              
              <div
                role="button"
                tabIndex={0}
                aria-label="PDFファイルをアップロード"
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragEnter={handleDragEnter}
                onDragLeave={handleDragLeave}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                }}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-2xl p-12 flex flex-col items-center justify-center gap-4 transition-colors cursor-pointer group outline-none focus:ring-2 focus:ring-indigo-500 ${
                  isDragging
                    ? 'border-indigo-500 bg-indigo-50'
                    : 'border-stone-300 bg-white hover:bg-stone-50 hover:border-indigo-400'
                }`}
              >
                <div className={`w-16 h-16 rounded-full bg-indigo-50 flex items-center justify-center text-indigo-600 transition-transform ${isDragging ? 'scale-125' : 'group-hover:scale-110'}`}>
                  <Upload size={28} />
                </div>
                <div className="text-center">
                  <p className="font-medium text-stone-900">
                    {isDragging ? '離してアップロード' : 'クリックしてアップロード、またはドラッグ＆ドロップ'}
                  </p>
                  <p className="text-sm text-stone-500 mt-1">PDFファイルのみ（ドロップで読み込みます）</p>
                </div>
                <input 
                  type="file" 
                  accept="application/pdf" 
                  className="hidden" 
                  ref={fileInputRef}
                  onChange={handleFileChange}
                />
              </div>
            </motion.div>
          )}

          {step === 2 && (
            <motion.div
              key="step2"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="max-w-2xl mx-auto"
            >
              <div className="bg-white rounded-2xl shadow-sm border border-stone-200 overflow-hidden">
                <div className="p-6 border-b border-stone-100 flex items-center justify-between bg-stone-50/50">
                  <div className="flex items-center gap-3">
                    <FileText className="text-indigo-600" size={24} />
                    <div>
                      <h3 className="font-medium">{file?.name}</h3>
                      <p className="text-xs text-stone-500">{(file?.size! / 1024 / 1024).toFixed(2)} MB</p>
                    </div>
                  </div>
                  <button onClick={() => setStep(1)} className="text-sm text-stone-500 hover:text-stone-900">ファイルを変更</button>
                </div>

                <div className="p-8 space-y-8">
                  <section>
                    <h4 className="text-sm font-semibold uppercase tracking-wider text-stone-500 mb-4 flex items-center gap-2">
                       入力設定
                    </h4>
                    <div className="space-y-4">
                      <label className="flex items-start gap-3 p-4 rounded-xl border border-stone-200 hover:bg-stone-50 cursor-pointer transition-colors">
                        <input 
                          type="checkbox" 
                          checked={splitBooklet}
                          onChange={(e) => setSplitBooklet(e.target.checked)}
                          className="mt-1 w-4 h-4 text-indigo-600 rounded border-stone-300 focus:ring-indigo-600"
                        />
                        <div>
                          <p className="font-medium">見開きスキャンを分割</p>
                          <p className="text-sm text-stone-500 mt-1">A3見開きでスキャンされたPDF（1枚にA4が2ページ）を中央で left / right に分割する場合にチェックしてください。</p>
                        </div>
                      </label>

                      <div>
                        <label className="block text-sm font-medium text-stone-700 mb-2">並び替え方法</label>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <button
                            type="button"
                            onClick={() => setSortMode('booklet')}
                            className={`text-left p-3.5 rounded-xl border transition-colors ${
                              sortMode === 'booklet'
                                ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                                : 'border-stone-200 hover:bg-stone-50'
                            }`}
                          >
                            <p className="font-medium text-sm">小冊子の構造から並び替え</p>
                            <p className="text-xs text-stone-500 mt-1">PDFのページ番号と left / right から自動計算（高速・誤認識なし）</p>
                          </button>
                          <button
                            type="button"
                            onClick={() => setSortMode('ocr')}
                            className={`text-left p-3.5 rounded-xl border transition-colors ${
                              sortMode === 'ocr'
                                ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                                : 'border-stone-200 hover:bg-stone-50'
                            }`}
                          >
                            <p className="font-medium text-sm">OCR／テキストから検出</p>
                            <p className="text-xs text-stone-500 mt-1">印字されたページ番号を読み取って並び替え</p>
                          </button>
                        </div>
                      </div>

                      {sortMode === 'booklet' && (
                        <div className="space-y-2">
                          <label className="block text-sm font-medium text-stone-700">スキャン順プリセット</label>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {(Object.entries(SCAN_ORDER_PRESETS) as [ScanOrderPreset, (typeof SCAN_ORDER_PRESETS)[ScanOrderPreset]][]).map(([key, preset]) => (
                              <button
                                key={key}
                                type="button"
                                onClick={() => setScanPreset(key)}
                                className={`text-left p-3.5 rounded-xl border transition-colors ${
                                  scanPreset === key
                                    ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                                    : 'border-stone-200 hover:bg-stone-50'
                                }`}
                              >
                                <p className="font-medium text-sm">{preset.label}</p>
                                <p className="text-xs text-stone-500 mt-1">{preset.description}</p>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </section>

                  <section>
                    <h4 className="text-sm font-semibold uppercase tracking-wider text-stone-500 mb-4 flex items-center gap-2">
                       出力設定
                    </h4>
                    
                    <div className="space-y-4">
                      <div>
                        <label className="block text-sm font-medium text-stone-700 mb-1">出力フォーマット</label>
                        <select 
                          value={outputFormat}
                          onChange={(e) => setOutputFormat(e.target.value as any)}
                          className="w-full rounded-lg border-stone-300 border p-2.5 focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 outline-none"
                        >
                          <option value="single">単一ページ (A4)</option>
                          <option value="spread">見開き (A3、1枚に2ページ)</option>
                          <option value="booklet">小冊子面付け (A3、中綴じ用)</option>
                        </select>
                      </div>

                      {(outputFormat !== 'single' || sortMode === 'booklet') && (
                        <div>
                          <label className="block text-sm font-medium text-stone-700 mb-1">綴じ方向</label>
                          <select
                            value={binding}
                            onChange={(e) => setBinding(e.target.value as any)}
                            className="w-full rounded-lg border-stone-300 border p-2.5 focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 outline-none"
                          >
                            <option value="left">左綴じ (左から右へ読む)</option>
                            <option value="right">右綴じ (右から左へ読む)</option>
                          </select>
                        </div>
                      )}

                      <div className="pt-2">
                        <label className="flex items-start gap-3 p-4 rounded-xl border border-stone-200 hover:bg-stone-50 cursor-pointer transition-colors">
                          <input
                            type="checkbox"
                            checked={compressOutput}
                            onChange={(e) => setCompressOutput(e.target.checked)}
                            className="mt-1 w-4 h-4 text-indigo-600 rounded border-stone-300 focus:ring-indigo-600"
                          />
                          <div>
                            <p className="font-medium">PDFを軽量化して出力</p>
                            <p className="text-sm text-stone-500 mt-1">iLovePDFなどの圧縮ツールと同様に、画像の実効解像度を判定して大きすぎる画像だけを再圧縮します。テキストや線画は保持されるので劣化を抑えられます（処理はブラウザ内で行い、外部送信はしません）。</p>
                          </div>
                        </label>

                        {compressOutput && (
                          <div className="mt-4 space-y-3">
                            <div>
                              <label className="block text-sm font-medium text-stone-700 mb-1">圧縮エンジン</label>
                              <select
                                value={compressionEngine}
                                onChange={(e) => setCompressionEngine(e.target.value as 'ilovepdf' | 'browser')}
                                className="w-full rounded-lg border-stone-300 border p-2.5 focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 outline-none"
                              >
                                <option value="ilovepdf">iLovePDF API（高圧縮・環境変数 ILOVEPDF_PUBLIC_KEY が必要）</option>
                                <option value="browser">ブラウザ内圧縮（外部送信なし）</option>
                              </select>
                            </div>
                            <div className="space-y-2">
                              <label className="block text-sm font-medium text-stone-700 mb-1">軽量化レベル</label>
                              <select
                                value={compressionLevel}
                                onChange={(e) => setCompressionLevel(e.target.value as CompressionLevel)}
                                className="w-full rounded-lg border-stone-300 border p-2.5 focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 outline-none"
                              >
                                {(Object.entries(COMPRESSION_PRESETS) as [CompressionLevel, (typeof COMPRESSION_PRESETS)[CompressionLevel]][]).map(([key, preset]) => (
                                  <option key={key} value={key}>{preset.label}</option>
                                ))}
                              </select>
                              <p className="text-sm text-stone-500">{COMPRESSION_PRESETS[compressionLevel].description}</p>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                </div>

                <div className="p-6 bg-stone-50 border-t border-stone-200 flex justify-end">
                  <button 
                    onClick={startProcessing}
                    className="bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-2.5 rounded-lg font-medium flex items-center gap-2 transition-colors"
                  >
                    ページを解析 <ChevronRight size={18} />
                  </button>
                </div>
              </div>
            </motion.div>
          )}

          {step === 3 && (
            <motion.div
              key="step3"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="max-w-md mx-auto text-center py-20"
            >
              <Loader2 className="w-12 h-12 text-indigo-600 animate-spin mx-auto mb-6" />
              <h3 className="text-xl font-medium mb-2">PDFを処理中</h3>
              <p className="text-stone-500 mb-8">{progress.message}</p>
              
              <div className="w-full bg-stone-200 rounded-full h-2.5 overflow-hidden">
                <div 
                  className="bg-indigo-600 h-2.5 rounded-full transition-all duration-300 ease-out"
                  style={{ width: `${progress.total > 0 ? (progress.current / progress.total) * 100 : 0}%` }}
                ></div>
              </div>
            </motion.div>
          )}

          {step === 4 && (
            <motion.div
              key="step4"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              className="space-y-6"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-4 rounded-xl border border-stone-200 shadow-sm sticky top-20 z-10">
                <div>
                  <h2 className="text-lg font-semibold">ページ順序の確認</h2>
                  <p className="text-sm text-stone-500">検出されたページ番号を確認してください。サムネイルをタップすると拡大表示できます。必要に応じて編集・削除もできます。</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(Object.entries(SCAN_ORDER_PRESETS) as [ScanOrderPreset, (typeof SCAN_ORDER_PRESETS)[ScanOrderPreset]][]).map(([key, preset]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => applyBookletPreset(key)}
                      className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors border ${
                        sortMode === 'booklet' && scanPreset === key
                          ? 'bg-indigo-50 border-indigo-400 text-indigo-700'
                          : 'bg-white border-stone-200 hover:bg-stone-50 text-stone-700'
                      }`}
                    >
                      {preset.shortLabel}
                    </button>
                  ))}
                  <button 
                    onClick={sortPages}
                    className="px-4 py-2 bg-stone-100 hover:bg-stone-200 text-stone-700 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors"
                  >
                    <RefreshCw size={16} /> 番号順に並び替え
                  </button>
                  <button 
                    onClick={handleGenerate}
                    className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium flex items-center gap-2 transition-colors"
                  >
                    PDFを生成 <ChevronRight size={16} />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6">
                {pages.map((page, index) => (
                  <div key={page.id} className="bg-white p-3 rounded-xl border border-stone-200 shadow-sm flex flex-col gap-3 group">
                    <div className="relative aspect-[1/1.4] bg-stone-100 rounded-lg overflow-hidden border border-stone-100">
                      <button
                        type="button"
                        onClick={() => { setPreviewIndex(index); setPreviewZoomed(false); }}
                        className="absolute inset-0 w-full h-full cursor-zoom-in"
                        aria-label={`ページ ${page.confirmedNumber} を拡大表示`}
                        title="クリックで拡大表示"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={page.thumbnailUrl}
                          alt={`Page ${page.confirmedNumber}`}
                          className="w-full h-full object-contain"
                        />
                        <span className="group/zoom absolute inset-0 flex items-center justify-center bg-black/0 hover:bg-black/25 focus:bg-black/25 transition-colors">
                          <ZoomIn className="text-white opacity-0 group-hover/zoom:opacity-100" size={28} />
                        </span>
                      </button>
                      <div className="absolute top-2 left-2 bg-black/60 text-white text-[10px] font-mono px-1.5 py-0.5 rounded backdrop-blur-sm pointer-events-none">
                        元: {page.originalPageIndex + 1}{page.part !== 'full' ? ` (${page.part})` : ''}
                      </div>
                      <button
                        onClick={() => handleDeletePage(page.id)}
                        className="absolute top-2 right-2 z-10 bg-red-500/80 hover:bg-red-600 text-white p-1.5 rounded backdrop-blur-sm opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                        title="ページを削除"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <div>
                      <label className="text-xs font-medium text-stone-500 mb-1 block">
                        ページ番号
                        {page.detectionSource === 'ocr' && (
                          <span className="ml-2 font-normal text-indigo-600">
                            OCR検出{page.detectionConfidence !== null ? ` (確信度 ${page.detectionConfidence}%)` : ''}
                          </span>
                        )}
                        {page.detectionSource === 'text-layer' && (
                          <span className="ml-2 font-normal text-emerald-600">テキストから検出</span>
                        )}
                        {page.detectionSource === 'none' && (
                          <span className="ml-2 font-normal text-amber-600">未検出（仮番号）</span>
                        )}
                      </label>
                      <input
                        type="number" 
                        value={page.confirmedNumber}
                        onChange={(e) => handleNumberChange(page.id, e.target.value)}
                        className={`w-full text-center font-mono text-lg py-1.5 rounded border outline-none transition-colors ${
                          page.detectedNumber === -1 
                            ? 'border-amber-300 bg-amber-50 focus:border-amber-500 focus:ring-1 focus:ring-amber-500' 
                            : 'border-stone-200 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500'
                        }`}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </motion.div>
          )}

          {step === 5 && (
            <motion.div
              key="step5"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="max-w-md mx-auto text-center py-20"
            >
              <div className="w-16 h-16 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto mb-6">
                <CheckCircle size={32} />
              </div>
              <h2 className="text-2xl font-semibold mb-2">PDF生成完了！</h2>
              <p className="text-stone-500 mb-4">並び替えられたPDFのダウンロード準備ができました。</p>

              {resultInfo && (
                <div className="text-left text-sm bg-stone-50 border border-stone-200 rounded-xl p-4 mb-8 space-y-1">
                  <p className="flex justify-between"><span className="text-stone-500">出力サイズ</span><span className="font-mono font-medium">{formatFileSize(resultInfo.outputBytes)}</span></p>
                  <p className="flex justify-between"><span className="text-stone-500">元のファイル</span><span className="font-mono">{formatFileSize(resultInfo.sourceBytes)}</span></p>
                  {resultInfo.compressionApplied && resultInfo.imagesRecompressed > 0 && (
                    <p className="text-emerald-700 font-medium pt-1">
                      画像{resultInfo.imagesRecompressed}件を実効解像度に合わせて再圧縮{resultInfo.duplicatesRemoved > 0 ? `し、重複画像${resultInfo.duplicatesRemoved}件を統合` : ''}して軽量化しました（元ファイルから約{Math.max(0, Math.round((1 - resultInfo.outputBytes / resultInfo.sourceBytes) * 100))}%削減 ※面付け・並び替え後の比較）。テキストは保持されています。
                    </p>
                  )}
                  {resultInfo.compressionApplied && resultInfo.imagesRecompressed === 0 && (
                    <p className="text-emerald-700 font-medium pt-1">
                      {resultInfo.duplicatesRemoved > 0 ? `重複画像${resultInfo.duplicatesRemoved}件の統合など、` : ''}劣化なしの最適化で軽量化しました（元ファイルから約{Math.max(0, Math.round((1 - resultInfo.outputBytes / resultInfo.sourceBytes) * 100))}%削減 ※面付け・並び替え後の比較）。
                    </p>
                  )}
                  {resultInfo.compressionFellBack && (
                    <p className="text-amber-700 pt-1">軽量化できる大きな画像が見つからなかった（または効果がなかった）ため、通常の出力を採用しました。</p>
                  )}
                </div>
              )}
              
              <div className="flex flex-col gap-3">
                <a 
                  href={resultUrl!} 
                  download={`reordered_${file?.name}`}
                  className="bg-indigo-600 hover:bg-indigo-700 text-white px-6 py-3 rounded-xl font-medium flex items-center justify-center gap-2 transition-colors"
                >
                  <Download size={20} /> PDFをダウンロード
                </a>
                <button 
                  onClick={() => setStep(4)}
                  className="bg-stone-100 hover:bg-stone-200 text-stone-700 px-6 py-3 rounded-xl font-medium flex items-center justify-center gap-2 transition-colors"
                >
                  <ChevronLeft size={20} /> 編集に戻る
                </button>
                <button 
                  onClick={() => {
                    setStep(1);
                    setFile(null);
                    setPages([]);
                    setResultUrl(null);
                    setResultInfo(null);
                    setPreviewIndex(null);
                  }}
                  className="text-stone-500 hover:text-stone-900 font-medium py-2"
                >
                  最初からやり直す
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ページ拡大プレビュー */}
        <AnimatePresence>
          {previewPage && previewIndex !== null && (
            <motion.div
              key="page-preview"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
              onClick={() => setPreviewIndex(null)}
              role="dialog"
              aria-modal="true"
              aria-label="ページ拡大プレビュー"
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 12 }}
                className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-start justify-between gap-4 p-4 border-b border-stone-200">
                  <div>
                    <h3 className="font-semibold">ページ {previewPage.confirmedNumber}</h3>
                    <p className="text-sm text-stone-500">
                      元のPDF: {previewPage.originalPageIndex + 1}ページ目{previewPage.part !== 'full' ? ` (${previewPage.part === 'left' ? '左' : '右'}半分)` : ''} ／ {previewIndex + 1} / {pages.length}ページ
                      {previewPage.detectionSource === 'ocr' && (
                        <span className="text-indigo-600"> ／ OCR検出{previewPage.detectionConfidence !== null ? ` (確信度 ${previewPage.detectionConfidence}%)` : ''}</span>
                      )}
                      {previewPage.detectionSource === 'text-layer' && <span className="text-emerald-600"> ／ テキストから検出</span>}
                      {previewPage.detectionSource === 'none' && <span className="text-amber-600"> ／ 未検出（仮番号）</span>}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreviewIndex(null)}
                    className="p-2 rounded-full hover:bg-stone-100 text-stone-500 hover:text-stone-900 transition-colors"
                    aria-label="拡大表示を閉じる"
                  >
                    <X size={20} />
                  </button>
                </div>

                <div className="flex-1 min-h-0 overflow-auto bg-stone-100 flex items-start justify-center p-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={previewPage.thumbnailUrl}
                    alt={`ページ ${previewPage.confirmedNumber} の拡大画像`}
                    onClick={() => setPreviewZoomed((v) => !v)}
                    className={
                      previewZoomed
                        ? 'max-w-none w-auto h-auto cursor-zoom-out bg-white shadow'
                        : 'max-w-full max-h-[62vh] object-contain cursor-zoom-in bg-white shadow'
                    }
                    title={previewZoomed ? 'クリックで全体表示に戻す' : 'クリックで原寸大表示'}
                  />
                </div>

                <div className="p-4 border-t border-stone-200 space-y-3">
                  <p className="text-xs text-stone-500 text-center">画像をタップすると原寸大／全体表示を切り替えます。Escキーで閉じ、←→キーでページ移動できます。</p>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      disabled={previewIndex === 0}
                      onClick={() => { setPreviewIndex(previewIndex - 1); setPreviewZoomed(false); }}
                      className="px-4 py-2 bg-stone-100 hover:bg-stone-200 disabled:opacity-40 disabled:hover:bg-stone-100 text-stone-700 rounded-lg text-sm font-medium flex items-center gap-1 transition-colors"
                    >
                      <ChevronLeft size={16} /> 前へ
                    </button>
                    <div className="flex-1 flex items-center justify-center gap-2">
                      <label htmlFor="preview-page-number" className="text-sm text-stone-500 whitespace-nowrap">ページ番号</label>
                      <input
                        id="preview-page-number"
                        type="number"
                        value={previewPage.confirmedNumber}
                        onChange={(e) => handleNumberChange(previewPage.id, e.target.value)}
                        className="w-28 text-center font-mono text-lg py-1.5 rounded border border-stone-200 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={previewIndex === pages.length - 1}
                      onClick={() => { setPreviewIndex(previewIndex + 1); setPreviewZoomed(false); }}
                      className="px-4 py-2 bg-stone-100 hover:bg-stone-200 disabled:opacity-40 disabled:hover:bg-stone-100 text-stone-700 rounded-lg text-sm font-medium flex items-center gap-1 transition-colors"
                    >
                      次へ <ChevronRight size={16} />
                    </button>
                  </div>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>
    </div>
  );
}
