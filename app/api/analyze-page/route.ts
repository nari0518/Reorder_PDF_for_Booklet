import { GoogleGenAI } from "@google/genai";
import { NextRequest, NextResponse } from "next/server";

export async function POST(req: NextRequest) {
  try {
    const { base64Image } = await req.json();
    if (!base64Image) {
      return NextResponse.json({ error: 'Image is required' }, { status: 400 });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('GEMINI_API_KEY environment variable is not defined.');
      return NextResponse.json({ pageNumber: -1, error: 'API key not configured' });
    }

    const ai = new GoogleGenAI({ apiKey });

    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: [
        {
          inlineData: {
            data: base64Image.split(',')[1],
            mimeType: 'image/jpeg',
          }
        },
        {
          text: 'Find the page number printed on this page. It is usually at the bottom or top corner. Return ONLY the integer number. If you cannot find any page number, return -1.'
        }
      ]
    });

    const text = response.text?.trim() || '-1';
    const num = parseInt(text, 10);
    return NextResponse.json({ 
      pageNumber: isNaN(num) ? -1 : num 
    });
  } catch (error: any) {
    console.error('Error in analyze-page API:', error);
    return NextResponse.json({ pageNumber: -1, error: error.message }, { status: 500 });
  }
}
