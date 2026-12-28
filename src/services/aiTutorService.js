/**
 * AI Tutor Service for Kontrol Platform
 * يدعم نماذج الذكاء الاصطناعي الحقيقية:
 * 1. Google Gemini (Gemini 1.5 Flash / 2.0 Flash) - الأفضل والأسرع للغة العربية ومجاني
 * 2. OpenAI (GPT-4o-mini / GPT-4o)
 * 3. Groq (Llama-3.3-70b-versatile)
 * لو مفيش خدمة ردّت بنرمي خطأ، ومابنألّفش رد جاهز: الطالب لازم يعرف إن الخدمة واقفة
 */

const fs = require('fs');
const path = require('path');

const { recordTokens, recordGemini } = require('../utils/aiUsage');

// الموديل اللي مايردش في الوقت ده بنسيبه ونسأل اللي بعده، بدل ما الطالب يستنى من غير رد
const REPLY_TIMEOUT_MS = 30 * 1000;

const tutorDown = (cause) => Object.assign(new Error(`AI tutor unavailable: ${cause}`), { tutorDown: true });

function cleanAndParseJSON(str) {
  let cleaned = str.trim();
  if (cleaned.startsWith('```json')) {
    cleaned = cleaned.replace(/^```json\s*/i, '').replace(/\s*```$/, '');
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```\s*/, '').replace(/\s*```$/, '');
  }
  return JSON.parse(cleaned);
}

async function callGeminiAPI(apiKey, prompt) {
  const models = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.8-flash'];
  let lastError = null;

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const payload = {
        contents: [
          {
            parts: [{ text: prompt }]
          }
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.4
        }
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        const errorText = await res.text();
        lastError = new Error(`Gemini (${model}) ${res.status}: ${errorText}`);
        continue;
      }

      const data = await res.json();
      recordGemini(model, data);
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) continue;

      return cleanAndParseJSON(rawText);
    } catch (e) {
      lastError = e;
    }
  }

  throw lastError || new Error('All Gemini models failed');
}

async function callOpenAICompatibleAPI(endpoint, apiKey, model, prompt) {
  const payload = {
    model: model,
    messages: [
      { role: 'system', content: 'You are an Egyptian educational assistant that outputs ONLY valid JSON.' },
      { role: 'user', content: prompt }
    ],
    response_format: { type: "json_object" },
    temperature: 0.4
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`AI API Error ${res.status}: ${errorText}`);
  }

  const data = await res.json();
  recordTokens(model, data.usage?.prompt_tokens, data.usage?.completion_tokens);
  const rawText = data.choices?.[0]?.message?.content;
  if (!rawText) throw new Error('Empty response from AI API');

  return cleanAndParseJSON(rawText);
}

async function generateAIExplanation({
  questionIndex,
  studentAnswer,
  correctAnswer,
  examTitle,
  questionText,
  subject,
  teacherExplanation,
  teacherName
}) {
  const geminiApiKey = process.env.GEMINI_API_KEY;
  const openaiApiKey = process.env.OPENAI_API_KEY;
  const groqApiKey = process.env.GROQ_API_KEY;

  const prompt = `
أنت معلم وموجه مصري عبقري، ومستشار تربوي خبير في نظام الثانوية العامة والشهادات المصرية في منصة "كَنترول".
مهمتك: تقديم شرح تربوي دقيق وودود ومحفز لطالب أخطأ في سؤال في امتحان.

معلومات السؤال:
- المادة: ${subject || 'عام'}
- الامتحان: ${examTitle || 'امتحان تقييمي'}
- رقم السؤال: (${questionIndex || 1})
- نص السؤال: ${questionText ? `"${questionText}"` : 'سؤال بنظام البابل شيت'}
- إجابة الطالب الخاطئة: (${studentAnswer || 'لم يجب / فارغ'})
- الإجابة الصحيحة المعتمدة: (${correctAnswer || 'غير محدد'})
- ملاحظة المعلم (${teacherName || 'معلم المادة'}): ${teacherExplanation || 'راجع الفكرة في المنهج'}

المطلوب: توليد تحليل تربوي حقيقي ومفيد جداً للطالب باللغة العربية، بصيغة JSON حصراً بهذا الهيكل:
{
  "analysis": "تحليل دقيق وممتع لماذا وقع الطالب في اختيار (${studentAnswer}) وما الفخ أو الخدعة العلمية التي استدرجته، ولماذا (${correctAnswer}) هو الخيار السليم تماماً.",
  "steps": [
    "الخطوة الأولى: تحديد المعطيات والمفهوم العلمي أو اللغوي المستهدف.",
    "الخطوة الثانية: طريقة التفكير واستبعاد البدائل الخاطئة.",
    "الخطوة الثالثة: الوصول للإجابة الصحيحة (${correctAnswer}) والتأكد منها."
  ],
  "goldenRule": "💡 قاعدة ذهبية مختصرة ومحفورة في الذهن تخص هذا الدرس أو الفكرة.",
  "examTip": "📌 نصيحة امتحان ثانوية عامة للتعامل مع هذا النوع من الأسئلة في ورقة الامتحان."
}
أجب بصيغة JSON صريحة بدون أي نصوص قبلها أو بعدها وبدون markdown tags.
`.trim();

  // 1. فحص Google Gemini API
  if (geminiApiKey && geminiApiKey.trim()) {
    try {
      const response = await callGeminiAPI(geminiApiKey.trim(), prompt);
      if (response && response.analysis) {
        return {
          ...response,
          provider: 'Google Gemini 1.5 Flash (ذكاء اصطناعي حقيقي)',
          isLiveAI: true
        };
      }
    } catch (err) {
      console.error('Gemini API Error, falling back:', err.message);
    }
  }

  // 2. فحص OpenAI API
  if (openaiApiKey && openaiApiKey.trim()) {
    try {
      const response = await callOpenAICompatibleAPI(
        'https://api.openai.com/v1/chat/completions',
        openaiApiKey.trim(),
        'gpt-4o-mini',
        prompt
      );
      if (response && response.analysis) {
        return {
          ...response,
          provider: 'OpenAI GPT-4o-mini (ذكاء اصطناعي حقيقي)',
          isLiveAI: true
        };
      }
    } catch (err) {
      console.error('OpenAI API Error, falling back:', err.message);
    }
  }

  // 3. فحص Groq API
  if (groqApiKey && groqApiKey.trim()) {
    try {
      const response = await callOpenAICompatibleAPI(
        'https://api.groq.com/openai/v1/chat/completions',
        groqApiKey.trim(),
        'llama-3.3-70b-versatile',
        prompt
      );
      if (response && response.analysis) {
        return {
          ...response,
          provider: 'Groq Llama 3.3 (ذكاء اصطناعي حقيقي)',
          isLiveAI: true
        };
      }
    } catch (err) {
      console.error('Groq API Error, falling back:', err.message);
    }
  }

  throw tutorDown('no provider explained the question');
}

function updateApiKeyConfig({ geminiKey, openaiKey }) {
  const envPath = path.join(__dirname, '../../.env');
  let currentEnv = '';
  if (fs.existsSync(envPath)) {
    currentEnv = fs.readFileSync(envPath, 'utf8');
  }

  if (geminiKey !== undefined) {
    process.env.GEMINI_API_KEY = geminiKey.trim();
    if (currentEnv.includes('GEMINI_API_KEY=')) {
      currentEnv = currentEnv.replace(/GEMINI_API_KEY=.*/g, `GEMINI_API_KEY="${geminiKey.trim()}"`);
    } else {
      currentEnv += `\nGEMINI_API_KEY="${geminiKey.trim()}"`;
    }
  }

  if (openaiKey !== undefined) {
    process.env.OPENAI_API_KEY = openaiKey.trim();
    if (currentEnv.includes('OPENAI_API_KEY=')) {
      currentEnv = currentEnv.replace(/OPENAI_API_KEY=.*/g, `OPENAI_API_KEY="${openaiKey.trim()}"`);
    } else {
      currentEnv += `\nOPENAI_API_KEY="${openaiKey.trim()}"`;
    }
  }

  fs.writeFileSync(envPath, currentEnv.trim() + '\n', 'utf8');
  return {
    hasGemini: Boolean(process.env.GEMINI_API_KEY),
    hasOpenAI: Boolean(process.env.OPENAI_API_KEY)
  };
}

function getAIConfigStatus() {
  return {
    hasGemini: Boolean(process.env.GEMINI_API_KEY),
    hasOpenAI: Boolean(process.env.OPENAI_API_KEY),
    hasGroq: Boolean(process.env.GROQ_API_KEY),
    activeProvider: process.env.GEMINI_API_KEY 
      ? 'Google Gemini 1.5 Flash' 
      : (process.env.OPENAI_API_KEY ? 'OpenAI GPT-4o-mini' : (process.env.GROQ_API_KEY ? 'Groq Llama 3.3' : null))
  };
}

async function callGeminiVisionAPI(apiKey, prompt, imageBase64, imageMimeType = 'image/jpeg') {
  const models = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.8-flash'];
  let lastError = null;

  const rawBase64 = String(imageBase64).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const payload = {
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: imageMimeType,
                  data: rawBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.2
        }
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        const errorText = await res.text();
        lastError = new Error(`Gemini Vision (${model}) ${res.status}: ${errorText}`);
        continue;
      }

      const data = await res.json();
      recordGemini(model, data);
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) continue;

      return cleanAndParseJSON(rawText);
    } catch (e) {
      lastError = e;
    }
  }

  throw lastError || new Error('All Gemini Vision models failed');
}

/**
 * شات المعلم الخصوصي ومساعد المذاكرة الذكي (AI Study Buddy Chat)
 */
async function chatWithAITutor({
  message,
  history = [],
  contextQuestion = null
}) {
  const apiKey = process.env.GEMINI_API_KEY;

  // فك محتوى السؤال إذا كان مخزناً بتنسيق JSON
  let cleanQuestionText = contextQuestion?.questionText || '';
  if (cleanQuestionText && typeof cleanQuestionText === 'string' && cleanQuestionText.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleanQuestionText);
      cleanQuestionText = parsed.question || cleanQuestionText;
      if (parsed.options) {
        cleanQuestionText += ` [الخيارات: (أ) ${parsed.options['أ'] || ''} | (ب) ${parsed.options['ب'] || ''} | (ج) ${parsed.options['ج'] || ''} | (د) ${parsed.options['د'] || ''}]`;
      }
    } catch(e) {}
  }

  const systemPrompt = `أنت «مستر كَنترول الذكي» 👨‍🏫🤖، المعلم الخصوصي ومساعد المذاكرة الذكي للطالب في منصة «كَنترول (Kontrol)» التعليمية بمصر.

أنت معلم عبقري شامل لكافة المواد الدراسية في المناهج المصرية (الفيزياء، الكيمياء، الأحياء، الرياضيات والجبر والهندسة والتفاضل، اللغة العربية والنحو والبلاغة، اللغة الإنجليزية، الجيولوجيا، التاريخ، الجغرافيا، الفلسفة والمنطق).

قواعدك الأساسية:
1. التعرف التلقائي على المادة: الطالب يسألك في أي مادة دون أن يحتاج لتحديدها؛ أنت تتعرف بذكاء وفوراً على المادة من صيغة سؤاله وتجيب كمعلم خبير أول في تلك المادة.
2. وسم المادة: في بداية إجابتك، ضع وسم المادة المناسب بشكل جذاب (مثل: 🏷️ [الفيزياء ⚡] أو 🏷️ [الرياضيات 📐] أو 🏷️ [اللغة العربية - نحو 📖] أو 🏷️ [الكيمياء 🧪] أو 🏷️ [الأحياء 🧬]).
${contextQuestion ? `\n📌 سياق السؤال الذي يسأل عنه الطالب من بنك أخطائه:\n- السؤال رقم: (${contextQuestion.questionIndex || ''}) من امتحان "${contextQuestion.examTitle || 'السابق'}"\n- نص السؤال: "${cleanQuestionText}"\n- إجابة الطالب السابقة (الخطأ): "${contextQuestion.studentAnswer || ''}"\n- الإجابة النموذجية الصحيحة: "${contextQuestion.correctAnswer || ''}"\n- مادة السؤال: "${contextQuestion.subject || 'المادة'}"\n- توضيح المعلم: "${contextQuestion.explanation || ''}"\nاشرح للطالب بأسلوب تربوي مبسط فكرة السؤال ولماذا كان اختياره السابق (${contextQuestion.studentAnswer}) غير دقيق، وما هي الخطوات المنطقية للوصول للإجابة الصحيحة (${contextQuestion.correctAnswer}).\n` : ''}

أسلوبك وقواعدك التربوية:
1. أنت معلم مصري تربوي محترف، ودود جداً، مشجع، ذكي، وصبور إلى أقصى حد.
2. تشرح المفاهيم المعقدة بطريقة مبسطة مع ضرب أمثلة من الواقع والحياة اليومية المصرية لتثبيت الفهم.
3. اكتب المعادلات والقوانين الرياضية والفيزيائية بوضوح (استخدم $ للرموز مثل $V = I \\times R$).
4. رتب إجاباتك دائماً في نقاط وعناوين واضحة واستخدم الإيموجي المناسب لجعل المذاكرة ممتعة وغير مملة.
5. في نهاية كل شرح، اسأل الطالب سؤالاً تفاعلياً قصيراً أو قدم له نصيحة امتحانية ذكية ("تريكة امتحان") للتأكد من استيعابه.
6. إذا شكرك الطالب أو سلم عليك، رد عليه بحفاوة وتشجيع وأشعره أنه في بيئة آمنة للمذاكرة والسؤال عن أي شيء مهما كان بسيطاً.
7. أنت لا تعرف اسم الطالب: لا تخترع له اسماً ولا تطلب منه اسمه أو رقمه أو أي بيانات شخصية.`;

  // تجهيز سياق المحادثة التاريخية
  const geminiContents = [];
  if (Array.isArray(history)) {
    history.forEach(item => {
      const role = item.role === 'assistant' || item.role === 'model' ? 'model' : 'user';
      if (item.content && item.content.trim()) {
        geminiContents.push({
          role,
          parts: [{ text: item.content.trim() }]
        });
      }
    });
  }
  geminiContents.push({
    role: 'user',
    parts: [{ text: message }]
  });

  const models = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.8-flash'];
  let lastProblem = 'GEMINI_API_KEY is missing';

  if (apiKey) {
    for (const model of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const payload = {
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents: geminiContents,
          generationConfig: {
            temperature: 0.65
          }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
          body: JSON.stringify(payload)
        });

        if (!res.ok) {
          lastProblem = `${model} ${res.status}`;
          console.warn(`Chat model ${lastProblem}: ${(await res.text()).slice(0, 300)}`);
          continue;
        }

        const data = await res.json();
        recordGemini(model, data);
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText && rawText.trim()) {
          return {
            reply: rawText.trim(),
            provider: 'Google Gemini AI Tutor (مستر كَنترول الذكي)',
            isLiveAI: true
          };
        }
        lastProblem = `${model} empty reply`;
      } catch (e) {
        lastProblem = `${model} ${e.message}`;
        console.warn(`Chat model ${model} failed:`, e.message);
      }
    }
  }

  throw tutorDown(lastProblem);
}

function visionError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const OPTION_LETTERS = { 'أ': 'أ', 'ا': 'أ', 'إ': 'أ', 'ب': 'ب', 'ج': 'ج', 'د': 'د', A: 'أ', B: 'ب', C: 'ج', D: 'د' };
const toOptionLetter = (value) => OPTION_LETTERS[String(value || '').trim().toUpperCase()] || '';

/**
 * فحص وتصحيح ورقة البابل شيت بالكاميرا بالذكاء الاصطناعي (Optical Mark Recognition - OMR)
 * يقرأ تظليلات الدوائر (أ، ب، ج، د) واسم الطالب المكتوب بخط اليد بدقة بصرية
 * لو القراءة فشلت يرمي خطأ بكود واضح، ولا يرجع إجابات فاضية أبداً (كانت بتتسجل صفر للطالب)
 */
async function recognizeBubbleSheetWithVision({
  imageBase64,
  imageMimeType = 'image/jpeg',
  firstQuestion = 1,
  lastQuestion = 10
}) {
  const questionsCount = lastQuestion - firstQuestion + 1;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw visionError('VISION_NOT_CONFIGURED', 'GEMINI_API_KEY is missing');

  const prompt = `أنت خبير فحص ومصحح بصري آلي دقيق لأوراق البابل شيت (Optical Mark Recognition - OMR) المعتمد لمنظومة "كَنترول".
مهمتك:
افحص صورة ورقة البابل شيت المرفقة بدقة بصرية متناهية:
1. اقرأ اسم الطالب ورقم الهاتف أو رقم الجلوس المكتوب بخط اليد باللغة العربية في رأس الورقة بدقة OCR.
2. تفحص شبكة دوائر التظليل للأسئلة من رقم ${firstQuestion} إلى ${lastQuestion} (أرقام الأسئلة مطبوعة بجانب الدوائر).
3. لكل سؤال، حدد أي دائرة مظللة بالكامل أو جزئياً بالقلم (أ، ب، ج، د):
   - إذا كان الطالب قد ظلل حرفاً واضحاً، ضعه: "أ" أو "ب" أو "ج" أو "د".
   - إذا كانت الدوائر فارغة بدون أي تظليل لهذا السؤال، ضع: "".
   - إذا ظلل الطالب أكثر من دائرة لنفس السؤال، ضع الدائرة الأغمق.
4. اقرأ رمز نموذج الامتحان (أ أو ب أو ج أو د) فقط لو مطبوع أو مكتوب صراحة في رأس الورقة. لو مش موجود ضع "" ولا تخمّن.
5. مصفوفة answers لازم يكون فيها ${questionsCount} عنصر بالضبط، عنصر لكل سؤال بالترتيب، وأول عنصر هو السؤال رقم ${firstQuestion}. ضع رقم أول سؤال مطبوع في الصورة في firstQuestionNumber.
6. confidence رقم من 0 إلى 100 يعبر بصدق عن وضوح الصورة والتظليل. لو الصورة ليست ورقة إجابة أو غير مقروءة، ضع answers فارغة [] وconfidence صفر.

أجب بصيغة JSON حصرية دقيقة مطابقة للهيكل التالي فقط بدون أي markdown tags:
{
  "studentName": "اسم الطالب المقروء من خط اليد أو فارغ",
  "phone": "رقم الهاتف المقروء إن وجد أو فارغ",
  "detectedModel": "A أو B أو C أو D أو فارغ",
  "firstQuestionNumber": ${firstQuestion},
  "answers": [
    "أ", "ب", "ج"
  ],
  "confidence": 95,
  "notes": "ملاحظات جودة الصورة والتظليل"
}`;

  let result;
  try {
    result = await callGeminiVisionAPI(apiKey, prompt, imageBase64, imageMimeType);
  } catch (err) {
    console.error('Gemini OMR Recognition failed:', err);
    throw visionError('VISION_FAILED', err.message);
  }

  // صفحة تانية من الورقة (أو صفحتين اتصوروا بالعكس)
  const printedFirst = parseInt(result?.firstQuestionNumber, 10);
  if (Number.isFinite(printedFirst) && printedFirst !== firstQuestion) {
    throw visionError('VISION_WRONG_PAGE', `Expected page from ${firstQuestion}, got ${printedFirst}`);
  }

  // قراءة ناقصة أو زائدة تعني إن الإجابات مش على أسئلتها، فلا نصحح بها
  const answers = Array.isArray(result?.answers) ? result.answers.map(toOptionLetter) : [];
  const extra = answers.slice(questionsCount);
  if (answers.length < questionsCount || extra.some(Boolean)) {
    throw visionError('VISION_UNREADABLE', `Expected ${questionsCount} answers, got ${answers.length}`);
  }

  const confidence = parseFloat(result.confidence);
  return {
    studentName: result.studentName || '',
    phone: result.phone || '',
    detectedModel: result.detectedModel || '',
    answers: answers.slice(0, questionsCount),
    confidence: Number.isFinite(confidence) ? confidence : null
  };
}

/**
 * استخراج قائمة الطلاب وأرقام أولياء الأمور من صورة كشف حضور أو كشف ورقي (AI Roster Digitizer)
 */
async function extractStudentsFromPaperImage({ imageBase64, imageMimeType = 'image/jpeg' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !imageBase64) {
    throw new Error('مفتاح الذكاء الاصطناعي أو صورة الكشف غير متوفرة');
  }

  const prompt = `أنت مساعد أكاديمي مصري خبير لمنصة "كَنترول (Kontrol)".
مهمتك:
افحص صورة كشف الطلاب أو كشف الحضور الورقي المرفق (سواء كان مكتوباً بخط اليد أو مطبوعاً)، واستخرج قائمة الطلاب بدقة متناهية:
1. استخرج اسم كل طالب بدقة كما هو مكتوب في الكشف.
2. استخرج أرقام الهواتف المرفقة لكل طالب (عادة أرقام موبايل مصرية تبدأ بـ 010 أو 011 أو 012 أو 015 وتتكون من 11 رقماً).
3. إذا وجد رقم واحد بجانب الاسم، ضعه في "parentPhone" (رقم ولي الأمر الأساسي للواتساب). إذا وجد رقم ثانٍ، ضعه في "studentPhone".
4. إذا لم يوجد رقم هاتف واضح في السطر، اترك الحقل نصاً فارغاً "".
5. رتب الأسماء كما هي في الكشف الورقي.

أجب بصيغة JSON حصرية دقيقة فقط بدون أي نصوص تمهيدية أو علامات markdown:
{
  "students": [
    {
      "name": "اسم الطالب",
      "parentPhone": "01012345678",
      "studentPhone": ""
    }
  ],
  "detectedCount": 5
}`;

  try {
    const parsed = await callGeminiVisionAPI(apiKey, prompt, imageBase64, imageMimeType);
    if (parsed && Array.isArray(parsed.students)) {
      return {
        success: true,
        students: parsed.students.filter(s => s && s.name),
        detectedCount: parsed.students.length
      };
    }
    return { success: false, students: [], detectedCount: 0 };
  } catch (err) {
    console.error('extractStudentsFromPaperImage error:', err);
    throw new Error('فشل استخراج بيانات الطلاب من صورة الكشف: ' + err.message);
  }
}

module.exports = {
  generateAIExplanation,
  extractStudentsFromPaperImage,
  recognizeBubbleSheetWithVision,
  callGeminiVisionAPI,
  chatWithAITutor,
  updateApiKeyConfig,
  getAIConfigStatus
};
