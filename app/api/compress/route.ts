import { NextRequest, NextResponse } from 'next/server';

const LEVEL_MAP: Record<string, 'low' | 'recommended' | 'extreme'> = {
  light: 'low',
  standard: 'recommended',
  strong: 'extreme',
};

export async function POST(req: NextRequest) {
  const publicKey = process.env.ILOVEPDF_PUBLIC_KEY;
  if (!publicKey) {
    return NextResponse.json(
      { error: 'ILOVEPDF_PUBLIC_KEY が設定されていません。環境変数（.env.local や Vercel）に設定してください。' },
      { status: 503 },
    );
  }

  try {
    const formData = await req.formData();
    const file = formData.get('file');
    const level = String(formData.get('level') ?? 'standard');
    const compressionLevel = LEVEL_MAP[level] ?? 'recommended';

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'PDFファイルが見つかりません。' }, { status: 400 });
    }

    // 1. Auth
    const authRes = await fetch('https://api.ilovepdf.com/v1/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ public_key: publicKey }),
    });
    if (!authRes.ok) {
      return NextResponse.json({ error: `iLovePDF認証に失敗しました (${authRes.status})` }, { status: 502 });
    }
    const { token } = (await authRes.json()) as { token: string };
    const authHeader = { Authorization: `Bearer ${token}` };

    // 2. Start compress task
    const startRes = await fetch('https://api.ilovepdf.com/v1/start/compress', {
      method: 'GET',
      headers: authHeader,
    });
    if (!startRes.ok) {
      return NextResponse.json({ error: `iLovePDFタスク開始に失敗しました (${startRes.status})` }, { status: 502 });
    }
    const { server, task } = (await startRes.json()) as { server: string; task: string };

    // 3. Upload PDF
    const uploadForm = new FormData();
    uploadForm.append('task', task);
    uploadForm.append('file', file, file.name || 'document.pdf');
    const uploadRes = await fetch(`https://${server}/v1/upload`, {
      method: 'POST',
      headers: authHeader,
      body: uploadForm,
    });
    if (!uploadRes.ok) {
      return NextResponse.json({ error: `iLovePDFへのアップロードに失敗しました (${uploadRes.status})` }, { status: 502 });
    }
    const { server_filename } = (await uploadRes.json()) as { server_filename: string };

    // 4. Process
    const processRes = await fetch(`https://${server}/v1/process`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task,
        tool: 'compress',
        files: [{ server_filename, filename: file.name || 'document.pdf' }],
        compression_level: compressionLevel,
      }),
    });
    if (!processRes.ok) {
      return NextResponse.json({ error: `iLovePDF圧縮処理に失敗しました (${processRes.status})` }, { status: 502 });
    }

    // 5. Download compressed PDF
    const downloadRes = await fetch(`https://${server}/v1/download/${task}`, {
      method: 'GET',
      headers: authHeader,
    });
    if (!downloadRes.ok) {
      return NextResponse.json({ error: `圧縮済みPDFのダウンロードに失敗しました (${downloadRes.status})` }, { status: 502 });
    }

    const compressedBytes = await downloadRes.arrayBuffer();
    return new NextResponse(compressedBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('iLovePDF API error:', err);
    return NextResponse.json({ error: 'iLovePDF APIとの通信中にエラーが発生しました。' }, { status: 500 });
  }
}
