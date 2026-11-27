import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  verifyGerenteRequest,
  getHostingerMailConfig,
  parseFolderKey,
  mapMailError,
  verifyHostingerConnection,
  listMailboxMessages,
  getMailboxMessageDetail,
  getMailboxAttachment,
  setMailboxMessageSeen,
  deleteMailboxMessage,
  sendHostingerEmail,
  isValidEmailAddress,
} from './serverMail.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = 'gemini-4-hydrogen';
const GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

interface InterviewTurnItem {
  role: 'interviewer' | 'candidate';
  text: string;
}

interface InterviewTurnPayload {
  cargo: string;
  experiencia: string;
  requisitos?: string;
  totalPerguntas: number;
  history: InterviewTurnItem[];
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sanitizeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function normalizeExperienciaLabel(exp: string): string {
  switch (exp) {
    case 'primeiro-emprego':
      return 'Primeiro emprego (sem experiência formal anterior)';
    case 'iniciante':
      return 'Pouca experiência (até 1 ano na área ou áreas parecidas)';
    case 'experiente':
      return 'Experiente (mais de 1 ano de atuação)';
    default:
      return 'Candidato buscando recolocação em Maceió';
  }
}

function parseHistory(rawHistory: unknown): InterviewTurnItem[] | null {
  if (!Array.isArray(rawHistory)) return null;
  if (rawHistory.length > 20) return null;

  const cleaned: InterviewTurnItem[] = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') return null;
    const role = (item as { role?: unknown }).role;
    const text = sanitizeText((item as { text?: unknown }).text, 2500);
    if ((role !== 'interviewer' && role !== 'candidate') || !text) {
      return null;
    }
    cleaned.push({ role, text });
  }
  return cleaned;
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const lower = rawMessage.toLowerCase();

  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403') || lower.includes('401')) {
    return {
      status: 503,
      message: 'A chave da IA (GEMINI_API_KEY) não está configurada ou é inválida nas configurações do servidor.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429')) {
    return {
      status: 429,
      message: 'Muitas simulações ao mesmo tempo. Aguarde alguns segundos e tente novamente.',
    };
  }
  return {
    status: 500,
    message: 'Não foi possível comunicar com o entrevistador de IA no momento. Tente novamente em instantes.',
  };
}

async function generateWithRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
      if (msg.includes('api_key_invalid') || msg.includes('permission_denied') || msg.includes('400')) {
        break;
      }
      if (attempt < retries) {
        const isRateLimit = msg.includes('resource_exhausted') || msg.includes('429');
        const delayMs = isRateLimit ? 2500 : 800 * (attempt + 1);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastError;
}

const ttsAudioCache = new Map<string, { audioBase64: string; mimeType: string }>();
const MAX_TTS_CACHE_ITEMS = 30;

function looksMostlyEnglish(text: string): boolean {
  const sample = ` ${text.toLowerCase()} `;
  const englishHits = [
    ' hello ',
    ' welcome ',
    ' thank you ',
    ' thanks for ',
    ' tell me ',
    ' could you ',
    ' can you ',
    ' what are ',
    ' how do you ',
    ' why do you ',
    ' describe a ',
    ' interview ',
    ' candidate ',
    ' strengths ',
    ' weaknesses ',
    ' improve ',
    ' position ',
    ' skills ',
    ' experience ',
    ' your answer ',
    ' great! ',
  ].filter((token) => sample.includes(token)).length;

  const portugueseHits = [
    ' você ',
    ' voce ',
    ' olá ',
    ' ola ',
    ' vaga ',
    ' entrevista ',
    ' obrigado ',
    ' obrigada ',
    ' como ',
    ' qual ',
    ' quais ',
    ' conte ',
    ' experiência ',
    ' experiencia ',
    ' trabalho ',
    ' cliente ',
    ' atendimento ',
    ' melhorar ',
    ' resposta ',
    ' para ',
    ' com ',
    ' uma ',
    ' seu ',
    ' sua ',
  ].filter((token) => sample.includes(token)).length;

  return englishHits >= 2 && portugueseHits <= 1;
}

async function startServer() {
 const app = express();

app.use((req, res, next) => {
  const allowedOrigins = [
    'https://vagasmaceio.com',
    'https://www.vagasmaceio.com',
  ];
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

  app.use(express.json({ limit: '8mb' }));

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // 1. Interview simulation turn (asks next realistic interview question)
  app.post('/api/interview/turn', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'O simulador de entrevista precisa da chave GEMINI_API_KEY configurada em Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as Partial<InterviewTurnPayload>;
    const cargo = sanitizeText(body.cargo, 120);
    const experiencia = sanitizeText(body.experiencia, 40);
    const requisitos = sanitizeText(body.requisitos, 900);
    const totalPerguntas = Math.min(6, Math.max(3, Math.trunc(Number(body.totalPerguntas) || 5)));
    const history = body.history === undefined ? [] : parseHistory(body.history);

    if (!cargo) {
      res.status(400).json({ error: 'Informe o cargo ou área da vaga para iniciar a entrevista.' });
      return;
    }
    if (history === null) {
      res.status(400).json({ error: 'Histórico da entrevista inválido.' });
      return;
    }

    const candidateAnswersCount = history.filter((h) => h.role === 'candidate').length;
    if (candidateAnswersCount >= totalPerguntas) {
      res.json({
        finished: true,
        questionNumber: totalPerguntas,
        message: 'Muito obrigado pelas suas respostas! Concluímos todas as perguntas desta etapa. Agora estou preparando sua avaliação personalizada com orientações práticas.',
        tipHint: '',
      });
      return;
    }

    const nextQuestionNumber = candidateAnswersCount + 1;
    const expLabel = normalizeExperienciaLabel(experiencia);

    const transcriptText =
      history.length === 0
        ? '(Início da entrevista — nenhuma pergunta feita ainda.)'
        : history
            .map((h) => `${h.role === 'interviewer' ? 'Entrevistador' : 'Candidato'}: ${h.text}`)
            .join('\n');

    const prompt = [
      'IDIOMA OBRIGATÓRIO: Responda 100% em PORTUGUÊS DO BRASIL (pt-BR). Nunca escreva em inglês.',
      `Vaga pretendida: ${cargo}`,
      `Perfil do candidato: ${expLabel}`,
      requisitos ? `Requisitos / detalhes da vaga: ${requisitos}` : '',
      `Progresso: Você deve fazer agora a PERGUNTA ${nextQuestionNumber} de ${totalPerguntas}.`,
      '',
      'Histórico até agora:',
      transcriptText,
      '',
      nextQuestionNumber === 1
        ? 'Cumprimente o candidato em português do Brasil (como um recrutador de Maceió/AL, ex.: "Olá! Seja bem-vindo(a)...") e faça apenas a primeira pergunta de entrevista em português brasileiro.'
        : 'Reaja brevemente em português do Brasil (1 frase curta e natural ao que o candidato respondeu, sem dar aula ainda) e faça apenas a próxima pergunta relevante para a vaga em português brasileiro, sem repetir temas já perguntados.',
    ]
      .filter(Boolean)
      .join('\n');

    const callTurn = async (extraInstruction = '') => {
      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: extraInstruction ? `${prompt}\n\nATENÇÃO CRÍTICA: ${extraInstruction}` : prompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'Você é um recrutador experiente de RH entrevistando candidatos para vagas de emprego em Maceió (Alagoas, Brasil). REGRA ABSOLUTA DE IDIOMA: Responda SEMPRE e EXCLUSIVAMENTE em Português do Brasil (pt-BR), mesmo que o nome da vaga ou algum termo técnico esteja em inglês. Jamais responda em inglês. Seja humano, acolhedor, respeitoso e direto. Faça sempre UMA única pergunta objetiva por turno (máximo 80 palavras na fala completa). Adapte o nível das perguntas à vaga e à experiência informada.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                message: {
                  type: Type.STRING,
                  description: 'Fala do entrevistador obrigatoriamente em português do Brasil (pt-BR), contendo reação breve e uma única pergunta.',
                },
                tipHint: {
                  type: Type.STRING,
                  description: 'Dica curta obrigatoriamente em português do Brasil (pt-BR), de até 25 palavras, sobre o que o recrutador espera ouvir.',
                },
              },
              required: ['message', 'tipHint'],
            },
          },
        })
      );

      const rawJson = (response.text || '{}').trim();
      return JSON.parse(rawJson) as { message?: string; tipHint?: string };
    };

    try {
      let parsed = await callTurn();
      if (parsed.message && looksMostlyEnglish(parsed.message)) {
        parsed = await callTurn('Sua resposta anterior veio em inglês. Reescreva TUDO obrigatoriamente em Português do Brasil (pt-BR).');
      }

      if (!parsed.message || !parsed.message.trim()) {
        throw new Error('Empty interviewer response');
      }

      res.json({
        finished: false,
        questionNumber: nextQuestionNumber,
        message: parsed.message.trim(),
        tipHint: (parsed.tipHint || '').trim(),
      });
    } catch (err) {
      console.error('Gemini interview turn error:', err);
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 2. Final AI coaching report & improvement guidance
  app.post('/api/interview/feedback', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'O simulador de entrevista precisa da chave GEMINI_API_KEY configurada em Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as Partial<InterviewTurnPayload>;
    const cargo = sanitizeText(body.cargo, 120);
    const experiencia = sanitizeText(body.experiencia, 40);
    const requisitos = sanitizeText(body.requisitos, 900);
    const history = parseHistory(body.history);

    if (!cargo || !history || history.filter((h) => h.role === 'candidate').length === 0) {
      res.status(400).json({
        error: 'É necessário responder pelo menos uma pergunta da simulação para gerar a avaliação.',
      });
      return;
    }

    const expLabel = normalizeExperienciaLabel(experiencia);
    const transcriptText = history
      .map((h) => `${h.role === 'interviewer' ? 'Entrevistador' : 'Candidato'}: ${h.text}`)
      .join('\n\n');

    const prompt = [
      'IDIOMA OBRIGATÓRIO: Escreva TODO o relatório 100% em PORTUGUÊS DO BRASIL (pt-BR). Nunca escreva nenhuma frase em inglês.',
      `Vaga simulada: ${cargo}`,
      `Perfil do candidato: ${expLabel}`,
      requisitos ? `Requisitos da vaga: ${requisitos}` : '',
      '',
      'Transcrição completa da entrevista:',
      transcriptText,
      '',
      'Analise com atenção as respostas reais dadas pelo candidato e gere orientações práticas, encorajadoras e honestas em português brasileiro sobre onde ele pode melhorar para conquistar a vaga.',
    ]
      .filter(Boolean)
      .join('\n');

    const callFeedback = async (extraInstruction = '') => {
      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: extraInstruction ? `${prompt}\n\nATENÇÃO CRÍTICA: ${extraInstruction}` : prompt,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'Você é um especialista em RH e orientador de carreira preparando candidatos em Maceió (Alagoas, Brasil) para entrevistas de emprego. REGRA ABSOLUTA DE IDIOMA: Escreva TODOS os campos da resposta SEMPRE e EXCLUSIVAMENTE em Português do Brasil (pt-BR). Jamais utilize inglês em nenhum texto ou título. Avalie exclusivamente o que o candidato realmente escreveu na transcrição. Seja acolhedor, sincero, construtivo e prático: aponte pontos fortes reais, mostre exatamente onde ele pode melhorar e dê exemplos concretos em português do Brasil de como responder ainda melhor.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                notaGeral: {
                  type: Type.INTEGER,
                  description: 'Nota inteira realista de 1 a 10 baseada na qualidade, clareza e preparo demonstrados nas respostas.',
                },
                nivelProntidao: {
                  type: Type.STRING,
                  description: 'Em português do Brasil: "Precisa de Preparação", "Em Evolução", "Bom Desempenho" ou "Excelente Preparo".',
                },
                resumoGeral: {
                  type: Type.STRING,
                  description: 'Resumo motivador em português do Brasil (pt-BR) com 2 a 3 frases sobre a performance geral.',
                },
                pontosFortes: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: 'Lista em português do Brasil (pt-BR) com 2 a 4 pontos positivos observados nas respostas.',
                },
                pontosAMelhorar: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      tema: {
                        type: Type.STRING,
                        description: 'Título curto em português do Brasil (pt-BR), ex: "Falar com exemplos práticos".',
                      },
                      oQueMelhorar: {
                        type: Type.STRING,
                        description: 'Explicação clara em português do Brasil (pt-BR) do que faltou ou pode ser ajustado.',
                      },
                      comoResponderMelhor: {
                        type: Type.STRING,
                        description: 'Exemplo prático em português do Brasil (pt-BR) de resposta melhorada.',
                      },
                    },
                    required: ['tema', 'oQueMelhorar', 'comoResponderMelhor'],
                  },
                  description: 'Lista em português do Brasil (pt-BR) com 2 a 4 orientações de melhoria.',
                },
                avaliacaoPorPergunta: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      pergunta: { type: Type.STRING },
                      respostaCandidato: { type: Type.STRING },
                      avaliacao: {
                        type: Type.STRING,
                        description: 'Comentário curto e direto em português do Brasil (pt-BR) sobre a resposta dada.',
                      },
                      nota: {
                        type: Type.INTEGER,
                        description: 'Nota de 1 a 10 para essa resposta.',
                      },
                    },
                    required: ['pergunta', 'respostaCandidato', 'avaliacao', 'nota'],
                  },
                },
                planoDeAcao: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: '3 passos práticos em português do Brasil (pt-BR) para treinar antes da entrevista real.',
                },
              },
              required: [
                'notaGeral',
                'nivelProntidao',
                'resumoGeral',
                'pontosFortes',
                'pontosAMelhorar',
                'avaliacaoPorPergunta',
                'planoDeAcao',
              ],
            },
          },
        })
      );

      const rawJson = (response.text || '{}').trim();
      return JSON.parse(rawJson) as { resumoGeral?: string };
    };

    try {
      let parsed = await callFeedback();
      if (parsed.resumoGeral && looksMostlyEnglish(parsed.resumoGeral)) {
        parsed = await callFeedback('Sua avaliação anterior veio em inglês. Reescreva TODOS os textos obrigatoriamente em Português do Brasil (pt-BR).');
      }
      res.json(parsed);
    } catch (err) {
      console.error('Gemini interview feedback error:', err);
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 3. Text-to-Speech (TTS) so the AI interviewer speaks questions aloud in pt-BR
  app.post('/api/interview/tts', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'A voz da IA precisa da chave GEMINI_API_KEY configurada em Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as { text?: unknown };
    const text = sanitizeText(body.text, 1200);
    if (!text) {
      res.status(400).json({ error: 'Texto vazio para conversão em áudio.' });
      return;
    }

    const cached = ttsAudioCache.get(text);
    if (cached) {
      res.json(cached);
      return;
    }

    try {
      const response = await generateWithRetry(
        () =>
          ai.models.generateContent({
            model: GEMINI_TTS_MODEL,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text,
                    speechMetadata: {
                      style:
                        'Recrutadora brasileira acolhedora, clara, natural e profissional falando em português do Brasil',
                    },
                  },
                ],
              },
            ],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            },
          }),
        0
      );

      const inlinePart = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const audioBase64 = inlinePart?.data;
      if (!audioBase64) {
        throw new Error('No audio generated by TTS model');
      }

      const payload = {
        audioBase64,
        mimeType: inlinePart?.mimeType || 'audio/wav',
      };
      if (ttsAudioCache.size >= MAX_TTS_CACHE_ITEMS) {
        const oldestKey = ttsAudioCache.keys().next().value;
        if (oldestKey) ttsAudioCache.delete(oldestKey);
      }
      ttsAudioCache.set(text, payload);

      res.json(payload);
    } catch (err) {
      console.error('Gemini TTS error:', err);
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 4. Speech-to-Text transcription for candidate microphone recordings
  app.post('/api/interview/transcribe', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'A transcrição por áudio precisa da chave GEMINI_API_KEY configurada em Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as { audioBase64?: unknown; mimeType?: unknown };
    const rawBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
    const rawMime = typeof body.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : 'audio/webm';

    const allowedAudioMimes = new Set([
      'audio/webm',
      'audio/mp4',
      'audio/ogg',
      'audio/wav',
      'audio/mp3',
      'audio/mpeg',
    ]);
    const safeMime = allowedAudioMimes.has(rawMime) ? rawMime : 'audio/webm';

    if (!rawBase64 || rawBase64.length > 3_500_000) {
      res.status(400).json({
        error: 'Áudio inválido ou muito longo. Grave respostas de até 45 segundos.',
      });
      return;
    }

    try {
      const response = await generateWithRetry(
        () =>
          ai.models.generateContent({
            model: GEMINI_TRANSCRIBE_MODEL,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: safeMime,
                    data: rawBase64,
                  },
                },
                {
                  text: 'Transcreva fielmente em Português do Brasil (pt-BR) exatamente o que a pessoa falou neste áudio de entrevista de emprego. Retorne apenas a frase falada, sem comentários extras. Se houver apenas silêncio ou ruído sem palavras, retorne uma string vazia.',
                },
              ],
            },
          }),
        1
      );

      const transcript = (response.text || '').trim();
      res.json({ transcript });
    } catch (err) {
      console.error('Gemini audio transcribe error:', err);
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 5. Resume / CV screenshot analysis with actionable improvement suggestions
  app.post('/api/resume/analyze', async (req: Request, res: Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'A análise de currículo precisa da chave GEMINI_API_KEY configurada em Settings > Secrets.',
      });
      return;
    }

    const body = (req.body || {}) as {
      imageBase64?: unknown;
      mimeType?: unknown;
      cargoAlvo?: unknown;
      objetivo?: unknown;
    };

    const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
    const rawMime = typeof body.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : 'image/png';
    const cargoAlvo = sanitizeText(body.cargoAlvo, 120);
    const objetivo = sanitizeText(body.objetivo, 400);

    const allowedImageMimes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);
    const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;

    if (!allowedImageMimes.has(normalizedMime)) {
      res.status(400).json({
        error: 'Formato de imagem não suportado. Envie um print em PNG, JPG ou WEBP.',
      });
      return;
    }

    if (!rawBase64 || rawBase64.length > 6_000_000) {
      res.status(400).json({
        error: 'Imagem ausente ou muito pesada. Envie um print de currículo nítido de até 4 MB.',
      });
      return;
    }

    const promptText = [
      'IDIOMA OBRIGATÓRIO: Escreva TODO o resultado 100% em PORTUGUÊS DO BRASIL (pt-BR). Jamais responda em inglês.',
      'Analise a imagem enviada pelo candidato.',
      cargoAlvo ? `Vaga ou área desejada pelo candidato: ${cargoAlvo}` : 'Vaga desejada: Não especificada (analise de forma geral para o mercado de trabalho em Maceió/AL).',
      objetivo ? `Observação adicional do candidato: ${objetivo}` : '',
      '',
      'Instruções de avaliação:',
      '1. Primeiro verifique se a imagem realmente mostra um currículo (ou parte legível de um currículo/perfil profissional). Se não for um currículo ou estiver totalmente ilegível/borrado, defina ehCurriculo = false e explique educadamente em resumoGeral o que enviar.',
      '2. Se for um currículo legível (ehCurriculo = true), avalie com olhar prático de recrutador de RH no Brasil: apresentação visual, clareza dos dados de contato, objetivo profissional, descrição de experiências ou cursos, habilidades, erros de português/digitação e adequação à vaga desejada.',
      '3. Dê sugestões concretas, respeitosas e fáceis de aplicar, mostrando exatamente o que ajustar e um exemplo prático de como escrever melhor.',
    ]
      .filter(Boolean)
      .join('\n');

    const callAnalyze = async (extraInstruction = '') => {
      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: normalizedMime,
                  data: rawBase64,
                },
              },
              {
                text: extraInstruction ? `${promptText}\n\nATENÇÃO CRÍTICA: ${extraInstruction}` : promptText,
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'Você é um especialista brasileiro em RH e recrutamento em Maceió (Alagoas). REGRA ABSOLUTA DE IDIOMA: Escreva TODOS os textos SEMPRE e EXCLUSIVAMENTE em Português do Brasil (pt-BR). Avalie apenas o que está visível na imagem do currículo, sem inventar experiências que não estão escritas nela. Seja acolhedor, objetivo e muito prático nas sugestões de melhoria.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                ehCurriculo: {
                  type: Type.BOOLEAN,
                  description: 'Verdadeiro se a imagem mostrar um currículo ou documento profissional legível; falso se for foto aleatória, meme ou ilegível.',
                },
                notaGeral: {
                  type: Type.INTEGER,
                  description: 'Nota de 1 a 10 para o currículo visível no print (use 1 se ehCurriculo for falso).',
                },
                nivelApresentacao: {
                  type: Type.STRING,
                  description: 'Em pt-BR: "Imagem Inválida", "Precisa de Ajustes", "Bom Caminho", "Muito Bom" ou "Currículo Forte".',
                },
                resumoGeral: {
                  type: Type.STRING,
                  description: 'Resumo direto e acolhedor em pt-BR (2 a 3 frases) sobre a impressão geral do currículo.',
                },
                checklistVisual: {
                  type: Type.OBJECT,
                  properties: {
                    legibilidade: {
                      type: Type.STRING,
                      description: 'Em pt-BR: "Boa", "Regular" ou "Precisa Melhorar".',
                    },
                    organizacao: {
                      type: Type.STRING,
                      description: 'Em pt-BR: "Boa", "Regular" ou "Precisa Melhorar".',
                    },
                    focoNaVaga: {
                      type: Type.STRING,
                      description: 'Em pt-BR: "Bom", "Regular" ou "Precisa Melhorar".',
                    },
                  },
                  required: ['legibilidade', 'organizacao', 'focoNaVaga'],
                },
                pontosFortes: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: '2 a 4 pontos positivos reais observados no print do currículo (em pt-BR).',
                },
                sugestoesMelhoria: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      secao: {
                        type: Type.STRING,
                        description: 'Ex: "Objetivo Profissional", "Experiências", "Visual e Formatação", "Contato", "Cursos e Habilidades".',
                      },
                      prioridade: {
                        type: Type.STRING,
                        description: 'Use exatamente uma opção: "Alta", "Média" ou "Recomendada".',
                      },
                      oQueMelhorar: {
                        type: Type.STRING,
                        description: 'Explicação clara em pt-BR do que pode ficar melhor nessa parte.',
                      },
                      comoCorrigir: {
                        type: Type.STRING,
                        description: 'Sugestão prática ou exemplo pronto em pt-BR de como reescrever ou ajustar.',
                      },
                    },
                    required: ['secao', 'prioridade', 'oQueMelhorar', 'comoCorrigir'],
                  },
                  description: '3 a 6 sugestões práticas de melhoria em pt-BR.',
                },
                proximosPassos: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: '3 passos rápidos em pt-BR para atualizar o currículo antes de enviar para vagas.',
                },
              },
              required: [
                'ehCurriculo',
                'notaGeral',
                'nivelApresentacao',
                'resumoGeral',
                'checklistVisual',
                'pontosFortes',
                'sugestoesMelhoria',
                'proximosPassos',
              ],
            },
          },
        })
      );

      const rawJson = (response.text || '{}').trim();
      return JSON.parse(rawJson) as { resumoGeral?: string };
    };

    try {
      let parsed = await callAnalyze();
      if (parsed.resumoGeral && looksMostlyEnglish(parsed.resumoGeral)) {
        parsed = await callAnalyze('Sua análise anterior veio em inglês. Reescreva TUDO obrigatoriamente em Português do Brasil (pt-BR).');
      }
      res.json(parsed);
    } catch (err) {
      console.error('Gemini resume analyze error:', err);
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 6. Gerente Hostinger Mailbox Routes (Protected by Firebase ID Token + Gerente verification)
  app.get('/api/mail/status', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      const shouldVerify = req.query.verify === '1';

      if (!cfg.configured) {
        res.json({
          configured: false,
          mailboxEmail: cfg.user,
          imapHost: cfg.imapHost,
          imapPort: cfg.imapPort,
          smtpHost: cfg.smtpHost,
          smtpPort: cfg.smtpPort,
          missingVars: cfg.missingVars,
        });
        return;
      }

      if (shouldVerify) {
        const verification = await verifyHostingerConnection(cfg);
        res.json({
          configured: true,
          mailboxEmail: cfg.user,
          imapHost: cfg.imapHost,
          imapPort: cfg.imapPort,
          smtpHost: cfg.smtpHost,
          smtpPort: cfg.smtpPort,
          missingVars: [],
          ...verification,
        });
        return;
      }

      res.json({
        configured: true,
        mailboxEmail: cfg.user,
        imapHost: cfg.imapHost,
        imapPort: cfg.imapPort,
        smtpHost: cfg.smtpHost,
        smtpPort: cfg.smtpPort,
        missingVars: [],
      });
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail status error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.get('/api/mail/messages', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error: 'Configure HOSTINGER_MAIL_PASS em Settings > Secrets para acessar os e-mails.',
          configured: false,
        });
        return;
      }

      const folder = parseFolderKey(req.query.folder);
      const limit = Number(req.query.limit) || 25;
      const result = await listMailboxMessages(cfg, folder, limit);
      res.json({ configured: true, mailboxEmail: cfg.user, ...result });
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail list error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.get('/api/mail/message', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error: 'Configure HOSTINGER_MAIL_PASS em Settings > Secrets para ler os e-mails.',
        });
        return;
      }

      const folder = parseFolderKey(req.query.folder);
      const uid = Math.trunc(Number(req.query.uid));
      if (!Number.isInteger(uid) || uid <= 0) {
        res.status(400).json({ error: 'Identificador de e-mail inválido.' });
        return;
      }

      const detail = await getMailboxMessageDetail(cfg, folder, uid);
      if (!detail) {
        res.status(404).json({ error: 'E-mail não encontrado nesta pasta.' });
        return;
      }
      res.json(detail);
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail read error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.get('/api/mail/attachment', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error: 'Configure HOSTINGER_MAIL_PASS em Settings > Secrets para abrir anexos.',
        });
        return;
      }

      const folder = parseFolderKey(req.query.folder);
      const uid = Math.trunc(Number(req.query.uid));
      const index = Math.trunc(Number(req.query.index));
      const wantInline = req.query.inline === '1';

      if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(index) || index < 0 || index >= 50) {
        res.status(400).json({ error: 'Identificador de anexo inválido.' });
        return;
      }

      const attachment = await getMailboxAttachment(cfg, folder, uid, index);
      if (!attachment) {
        res.status(404).json({ error: 'Anexo não encontrado neste e-mail.' });
        return;
      }

      const disposition = attachment.previewable && wantInline ? 'inline' : 'attachment';
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', attachment.contentType);
      res.setHeader('Content-Disposition', `${disposition}; filename="${attachment.filename}"`);
      res.send(attachment.content);
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail attachment error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.post('/api/mail/read', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({ error: 'Caixa de e-mail não configurada no servidor.' });
        return;
      }

      const body = (req.body || {}) as { folder?: unknown; uid?: unknown; seen?: unknown };
      const folder = parseFolderKey(body.folder);
      const uid = Math.trunc(Number(body.uid));
      const seen = Boolean(body.seen);

      if (!Number.isInteger(uid) || uid <= 0) {
        res.status(400).json({ error: 'Identificador de e-mail inválido.' });
        return;
      }

      const updated = await setMailboxMessageSeen(cfg, folder, uid, seen);
      res.json({ ok: updated });
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail flag error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.post('/api/mail/delete', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({ error: 'Caixa de e-mail não configurada no servidor.' });
        return;
      }

      const body = (req.body || {}) as { folder?: unknown; uid?: unknown };
      const folder = parseFolderKey(body.folder);
      const uid = Math.trunc(Number(body.uid));

      if (!Number.isInteger(uid) || uid <= 0) {
        res.status(400).json({ error: 'Identificador de e-mail inválido.' });
        return;
      }

      const deleted = await deleteMailboxMessage(cfg, folder, uid);
      res.json({ ok: deleted });
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail delete error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  app.post('/api/mail/send', async (req: Request, res: Response) => {
    try {
      await verifyGerenteRequest(req);
      const cfg = getHostingerMailConfig();
      if (!cfg.configured) {
        res.status(503).json({
          error: 'Configure HOSTINGER_MAIL_PASS em Settings > Secrets para enviar respostas.',
        });
        return;
      }

      const body = (req.body || {}) as {
        to?: unknown;
        subject?: unknown;
        text?: unknown;
        inReplyTo?: unknown;
        references?: unknown;
      };

      const sent = await sendHostingerEmail(cfg, {
        to: typeof body.to === 'string' ? body.to : '',
        subject: typeof body.subject === 'string' ? body.subject : '',
        text: typeof body.text === 'string' ? body.text : '',
        inReplyTo: typeof body.inReplyTo === 'string' ? body.inReplyTo : undefined,
        references: Array.isArray(body.references)
          ? body.references.filter((r): r is string => typeof r === 'string')
          : undefined,
      });

      res.json({ ok: true, messageId: sent.messageId });
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 400 || statusCode === 401 || statusCode === 403) {
        res.status(statusCode).json({ error: (err as Error).message });
        return;
      }
      console.error('Mail send error:', err);
      const mapped = mapMailError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  // 7. Public Contact Form direct delivery into contato@vagasmaceio.com (strictly locked to cfg.user)
  const contactRateLimit = new Map<string, { count: number; resetAt: number }>();
  app.post('/api/contact/send', async (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      nome?: unknown;
      email?: unknown;
      telefone?: unknown;
      motivo?: unknown;
      mensagem?: unknown;
      website?: unknown; // Honeypot field
    };

    if (typeof body.website === 'string' && body.website.trim().length > 0) {
      res.json({ ok: true, mode: 'smtp' });
      return;
    }

    const cfg = getHostingerMailConfig();
    if (!cfg.configured) {
      res.json({ ok: false, fallbackMailto: true });
      return;
    }

    const ip = (req.headers['x-forwarded-for']?.toString().split(',')[0] || req.ip || 'unknown').trim();
    const now = Date.now();
    const existingLimit = contactRateLimit.get(ip);
    if (existingLimit && existingLimit.resetAt > now) {
      if (existingLimit.count >= 5) {
        res.status(429).json({ error: 'Muitas mensagens enviadas em sequência. Aguarde alguns minutos.' });
        return;
      }
      existingLimit.count += 1;
    } else {
      contactRateLimit.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    }

    const nome = sanitizeText(body.nome, 120);
    const email = sanitizeText(body.email, 200);
    const telefone = sanitizeText(body.telefone, 40) || 'Não informado';
    const motivo = sanitizeText(body.motivo, 100) || 'Contato via Site';
    const mensagem = sanitizeText(body.mensagem, 4000);

    if (!nome || !isValidEmailAddress(email) || !mensagem) {
      res.status(400).json({ error: 'Preencha seu nome, um e-mail válido e a mensagem.' });
      return;
    }

    try {
      const textBody = [
        'Nova mensagem recebida pelo formulário de Contato do portal Vagas em Maceió:',
        '',
        `Nome: ${nome}`,
        `E-mail do remetente: ${email}`,
        `WhatsApp / Telefone: ${telefone}`,
        `Assunto / Motivo: ${motivo}`,
        '',
        'Mensagem:',
        mensagem,
      ].join('\n');

      await sendHostingerEmail(cfg, {
        to: cfg.user, // Strictly locked to the configured portal mailbox (never an open relay)
        replyTo: email,
        subject: `[Contato Site] ${motivo} - ${nome}`,
        text: textBody,
      });

      res.json({ ok: true, mode: 'smtp' });
    } catch (err) {
      console.error('Contact form SMTP delivery error:', err);
      res.json({ ok: false, fallbackMailto: true });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal error starting server:', err);
  process.exit(1);
});
