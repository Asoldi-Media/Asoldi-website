import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClientProfileByUserId } from '../../data/client-portal.js';
import * as sales from '../../data/sales.js';
import { INTAKE_STEPS } from '../ai-assistant/intake.js';
import { readLatestBrief } from '../delivery-brief/store.js';
import { buildWorkshopGuide, routeHashesOf } from './build-guide.js';
import { loadInternalState } from './internal-source.js';

const bankPath = join(dirname(fileURLToPath(import.meta.url)), 'question-bank.json');

function readQuestionBank() {
  return JSON.parse(readFileSync(bankPath, 'utf8'));
}

// shortcut: intake flags on the bank only; getAssistantState calls the Maker, upgrade when that read is local.
function assistantFromBank(bank) {
  const intake = bank?.assistantIntake;
  if (!intake || typeof intake !== 'object') return null;
  const doneSteps = INTAKE_STEPS.filter((step) => intake[step] === 'done');
  return doneSteps.length ? { doneSteps } : null;
}

function portalBank(client) {
  const userId = String(client?.portalUserId || '').trim();
  if (!userId) return {};
  const profile = getClientProfileByUserId(userId);
  const bank = profile?.clientDataBank;
  return bank && typeof bank === 'object' ? bank : {};
}

export async function loadWorkshopGuideForClient(client) {
  const brief = readLatestBrief(client.id);
  const profile = brief?.profile && typeof brief.profile === 'object' ? brief.profile : null;
  const facts = brief?.facts && typeof brief.facts === 'object' ? brief.facts : null;
  const factSources = brief?.factSources && typeof brief.factSources === 'object' ? brief.factSources : null;
  const bank = portalBank(client);
  const internal = await loadInternalState(client);
  return buildWorkshopGuide({
    questionBank: readQuestionBank(),
    profile,
    internalProfile: internal.profile,
    internalUnreadable: internal.unreadable,
    routeHashes: routeHashesOf(brief?.directives),
    bank,
    facts,
    factSources,
    needsDoc: null,
    assistant: assistantFromBank(bank),
  });
}

function sendGuideError(res, error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) {
    console.warn(`[workshop-guide] failed code=${error?.code || 'unknown'}`);
    res.status(500).json({ message: 'Failed to load workshop guide.' });
    return;
  }
  res.status(status).json({ message: error?.message || 'Failed to load workshop guide.' });
}

export function handleWorkshopGuideRequest(req, res) {
  return sendWorkshopGuide(req, res).catch((error) => {
    if (res.headersSent) return;
    sendGuideError(res, error);
  });
}

async function sendWorkshopGuide(req, res) {
  if (!req.salesUser?.isAdmin) {
    res.status(403).json({ message: 'Only admin can open the workshop guide.' });
    return;
  }
  const client = sales.getSalesClientById(req.params.id);
  if (!client) {
    res.status(404).json({ message: 'Sales client not found.' });
    return;
  }
  try {
    const guide = await loadWorkshopGuideForClient(client);
    res.json(guide);
  } catch (error) {
    sendGuideError(res, error);
  }
}
