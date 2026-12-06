'use client';

import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Upload, FileText, Settings, Loader2, CheckCircle, Download, ChevronRight, ChevronLeft, RefreshCw, Trash2 } from 'lucide-react';
import { extractPages, generatePdf, PageData } from '@/lib/pdf-utils';
import { detectPageNumbersWithOcr } from '@/lib/ocr';

export default function App() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const [file, setFile] = useState<File | null>(null);
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  
  // Settings
  const [splitBooklet, setSplitBooklet] = useState(false);
  const [outputFormat, setOutputFormat] = useState<'single' | 'spread' | 'booklet'>('single');
  const [binding, setBinding] = useState<'left' | 'right'>('left');
  
  // Processing State
  const [progress, setProgress] = useState({ current: 0, total: 0, message: '' });
  const [pages, setPages] = useState<PageData[]>([]);
  
  // Result State
  const [resultUrl, setResultUrl] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
      setStep(2);
    }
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

      // 2. Detect page numbers.
      //    テキストレイヤーから拾えたページは extractPages 内で検出済み。
      //    残り (スキャン画像など) はブラウザ内 OCR で検出する。外部 API は使わない。
      let updatedPages = [...extractedPages];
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

      setPages(updatedPages);
      setStep(4);
    } catch (error) {
      console.error(error);
      alert('処理中にエラーが発生しました。');
      setStep(2);
    }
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
      const pdfBytes = await generatePdf(file, pages, outputFormat, binding);
      const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      setResultUrl(url);
      setStep(5);
    } catch (error) {
      console.error(error);
      alert('PDFの生成中にエラーが発生しました。');
      setStep(4);
    }
  };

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
                onClick={() => fileInputRef.current?.click()}
                className="border-2 border-dashed border-stone-300 rounded-2xl p-12 flex flex-col items-center justify-center gap-4 bg-white hover:bg-stone-50 hover:border-indigo-400 transition-colors cursor-pointer group"
              >
                <div className="w-16 h-16 rounded-full bg-indigo-50 flex items-center justify-center text-indigo-600 group-hover:scale-110 transition-transform">
                  <Upload size={28} />
                </div>
                <div className="text-center">
                  <p className="font-medium text-stone-900">クリックしてアップロード、またはドラッグ＆ドロップ</p>
                  <p className="text-sm text-stone-500 mt-1">PDFファイルのみ</p>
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
                    <label className="flex items-start gap-3 p-4 rounded-xl border border-stone-200 hover:bg-stone-50 cursor-pointer transition-colors">
                      <input 
                        type="checkbox" 
                        checked={splitBooklet}
                        onChange={(e) => setSplitBooklet(e.target.checked)}
                        className="mt-1 w-4 h-4 text-indigo-600 rounded border-stone-300 focus:ring-indigo-600"
                      />
                      <div>
                        <p className="font-medium">見開きスキャンを分割</p>
                        <p className="text-sm text-stone-500 mt-1">A3見開きでスキャンされたPDF（1枚にA4が2ページ）を中央で分割する場合にチェックしてください。</p>
                      </div>
                    </label>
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

                      {outputFormat !== 'single' && (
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
                  <p className="text-sm text-stone-500">検出されたページ番号を確認してください。必要に応じて編集・削除できます。</p>
                </div>
                <div className="flex items-center gap-3">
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
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img 
                        src={page.thumbnailUrl} 
                        alt={`Page ${page.confirmedNumber}`} 
                        className="w-full h-full object-contain"
                      />
                      <div className="absolute top-2 left-2 bg-black/60 text-white text-[10px] font-mono px-1.5 py-0.5 rounded backdrop-blur-sm">
                        元: {page.originalPageIndex + 1}{page.part !== 'full' ? ` (${page.part})` : ''}
                      </div>
                      <button
                        onClick={() => handleDeletePage(page.id)}
                        className="absolute top-2 right-2 bg-red-500/80 hover:bg-red-600 text-white p-1.5 rounded backdrop-blur-sm opacity-0 group-hover:opacity-100 transition-opacity"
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
              <p className="text-stone-500 mb-8">並び替えられたPDFのダウンロード準備ができました。</p>
              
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
                  }}
                  className="text-stone-500 hover:text-stone-900 font-medium py-2"
                >
                  最初からやり直す
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>
    </div>
  );
}
