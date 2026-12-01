import { deepseekChatJson, isDeepseekConfigured } from '../deepseek.js';
import { aiTaskConfigured } from '../llm-hooks.js';
import { parseLayoutChoice } from './layout-detect.js';
import { PRODUCT_LAYOUT_RULES, summarizeCatalogs } from '../client-product-catalog.js';
import { businessLabel, nextIntakeStep, promptFor, questionFor } from './intake.js';
import { firstSiteUrlFromText, looksLikeTypedProductList } from './site-urls.js';

export const PRODUCT_ASSISTANT_GREETING = questionFor('products', '');

export function extractFirstUrl(text = '') {
  return firstSiteUrlFromText(text);
}

export function buildOpeningState(profile = {}, ctx = null) {
  const bank = profile?.clientDataBank || {};
  const industry = bank?.businessCard?.industry || '';
  const summary = summarizeCatalogs(bank?.productCatalogs || []);
  const name = businessLabel(bank, profile);
  const currentStep = ctx ? nextIntakeStep(bank, ctx) : nextIntakeStep(bank);
  return {
    currentStep,
    stepLabel: currentStep,
    greeting: ctx ? promptFor(currentStep, name, bank, { ctx }) : promptFor(currentStep, name, bank),
    redirectTo: '',
    industry,
    layout: summary.layout || null,
    layoutConfidence: summary.layout ? 'high' : 'none',
    summary,
    chips: [
      { id: 'upload', label: 'Last opp fil' },
      { id: 'type', label: 'Skriv inn' },
      { id: 'manual', label: 'Sett opp manuelt' },
    ],
  };
}

function fallbackReply({ userText, industry, summary, layout }) {
  const url = extractFirstUrl(userText);
  const layoutChoice = parseLayoutChoice(userText);
  if (url || (/\b(sjekk|se på|hent|les|scrape|gjennomgå|finn)\b/i.test(userText)
    && /\b(nettside|nettsted|hjemmeside|side|url|lenke)\b/i.test(userText))) {
    return {
      assistantMessage: 'Jeg henter ikke lenger innhold fra nettsider. Last opp en prisliste, PDF, Word, Excel eller tekstfil, eller skriv produktene her.',
      layout: layout || null,
      catalogPatch: null,
      nextAction: 'wait',
      skipModel: true,
      questions: [],
    };
  }
  if (layoutChoice) {
    return {
      assistantMessage: `Da bruker vi ${layoutChoice === 'meny' ? 'meny' : layoutChoice === 'tiers' ? 'tiers' : 'normale produkter'}. Last opp et dokument, eller skriv inn produktene.`,
      layout: layoutChoice,
      catalogPatch: null,
      nextAction: 'set_layout',
      questions: [],
    };
  }
  if (!layout && !summary.productCount) {
    return {
      assistantMessage: 'Last opp et dokument, eller skriv tilbudene her. Jeg velger kategori ut fra det som står i kilden.',
      layout: null,
      catalogPatch: null,
      nextAction: 'wait',
      questions: [],
    };
  }
  if (looksLikeTypedProductList(userText)) {
    return {
      assistantMessage: 'Jeg leser listen og legger produktene inn i katalogen.',
      layout: layout || null,
      catalogPatch: null,
      nextAction: 'ingest_text',
      questions: [],
    };
  }
  return {
    assistantMessage: 'Du kan laste opp Excel, PDF, Word eller en tekstfil, skrive produktene her, eller sette dem opp manuelt i Kundedata.',
    layout: layout || null,
    catalogPatch: null,
    nextAction: 'wait',
    questions: [],
  };
}

export async function runProductAssistantTurn({
  messages = [],
  industry = '',
  layout = '',
  summary = {},
  salesClientId = '',
} = {}) {
  const lastUser = [...messages].reverse().find((row) => row.role === 'user');
  const clientId = String(salesClientId || '').trim();
  const userText = lastUser?.text || '';
  const deterministic = fallbackReply({ userText, industry, summary, layout });
  if (deterministic.nextAction !== 'wait' || deterministic.skipModel || !aiTaskConfigured('assistant.chat', isDeepseekConfigured)) {
    return deterministic;
  }

  try {
    const parsed = await deepseekChatJson({
      task: 'assistant.chat',
      ctx: clientId ? { salesClientId: clientId } : undefined,
      temperature: 0.3,
      maxTokens: 1200,
      system: `Du er Asoldi sin datainnsamling for produkter. Snakk norsk, kort og konkret.
Ikke spør om bransje, tonalitet, adresse, farger, org.nr, språk, sted, telefon eller e-post.
Ikke spør hvilken layout (normal/meny/tiers) de vil ha. Kategorien velges fra kilden.
${PRODUCT_LAYOUT_RULES}
Svar JSON:
{
  "assistantMessage": string,
  "layout": "normal"|"meny"|"tiers"|null,
  "nextAction": "wait"|"ingest_text"|"manual",
  "questions": string[]
}
Ikke hent eller scrape nettsider. Be dem laste opp PDF, Word, Excel eller tekstfil.
Hvis de limer inn en produktliste: nextAction=ingest_text.
Hvis de vil gjøre det selv: nextAction=manual.
Ikke late som produktene allerede er hentet.`,
      user: JSON.stringify({
        industry,
        currentLayout: layout || null,
        catalogSummary: summary,
        messages: messages.slice(-8).map((row) => ({ role: row.role, text: row.text })),
      }),
    });
    return {
      assistantMessage: parsed.nextAction === 'scrape'
        ? 'Jeg henter ikke lenger innhold fra nettsider. Last opp en prisliste, PDF, Word, Excel eller tekstfil, eller skriv produktene her.'
        : (parsed.assistantMessage || deterministic.assistantMessage),
      layout: parsed.layout || layout || null,
      catalogPatch: null,
      nextAction: parsed.nextAction === 'scrape' ? 'wait' : (parsed.nextAction || 'wait'),
      questions: Array.isArray(parsed.questions) ? parsed.questions : [],
    };
  } catch {
    return deterministic;
  }
}
