const { recordGemini } = require('../utils/aiUsage');

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
// المراجعة التانية بموديل مختلف وأقوى، علشان مايكررش نفس الغلطة
const FIRST_LOOK = ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-flash-latest'];
const SECOND_LOOK = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-flash-latest'];
const CALL_TIMEOUT_MS = 60 * 1000;

const isConfigured = () => Boolean(process.env.GEMINI_API_KEY?.trim());

const textPart = (text) => ({ text });
const imagePart = ({ data, mimeType }) => ({
  inlineData: { mimeType, data: Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(data).toString('base64') }
});

// رد JSON على شكل schema بالظبط، أو خطأ. مفيش رد بديل متألّف
// check: يتأكد إن الرد كامل، ولو مش كامل بنجرب الموديل اللي بعده
async function askGemini({ system, parts, schema, models = FIRST_LOOK, thinkingLevel = 'MEDIUM', deadline = Date.now() + CALL_TIMEOUT_MS, check = () => true }) {
  if (!isConfigured()) throw new Error('GEMINI_API_KEY is missing');
  let lastError = null;

  for (const model of models) {
    const timeLeft = Math.min(CALL_TIMEOUT_MS, deadline - Date.now());
    if (timeLeft < 1000) break;
    try {
      const res = await fetch(`${BASE_URL}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim() },
        signal: AbortSignal.timeout(timeLeft),
        body: JSON.stringify({
          systemInstruction: { parts: [textPart(system)] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            thinkingConfig: { thinkingLevel }
          }
        })
      });
      if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`);

      const data = await res.json();
      recordGemini(model, data);
      const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
      const answer = JSON.parse(text);
      if (!check(answer)) throw new Error('incomplete answer');
      return answer;
    } catch (err) {
      lastError = new Error(`Gemini (${model}) ${err.message}`);
      console.warn(lastError.message);
    }
  }
  throw lastError || new Error('Gemini: no time left');
}

module.exports = { askGemini, textPart, imagePart, isConfigured, FIRST_LOOK, SECOND_LOOK };
