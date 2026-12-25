// Sales page shows one next action at a time: static source assertions for the default view,
// the «Alle kunder» toggle, the outcome row, the Steg button and label consistency.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SALES_PIPELINE_STATES } from '../lib/sales-next-actions.js';
import { SALES_FOCUS_CATEGORIES, salesFocusCategoriesFor } from '../lib/sales-playbook.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const section = read('app/pages/Admin/sections/SalesClientsSection.tsx');
const board = read('app/pages/Admin/sections/SalesFocusBoard.tsx');
const nextUp = read('app/pages/Admin/sections/SalesNextUp.tsx');

test('the default sales view mounts the next-action view', () => {
  assert.match(section, /import \{ SalesNextUp \} from '\.\/SalesNextUp';/);
  assert.match(section, /useState<'next' \| 'all'>\(\(\) => \(focusCategory \? 'all' : 'next'\)\)/);
  assert.match(section, /const nextUpView = !isSsuBracket && salesView === 'next' && !hasActiveFilters;/);
  assert.match(section, /\{nextUpView \? \(\s*<SalesNextUp/);
  assert.match(nextUp, /pickNextUp\(/);
  assert.match(nextUp, /data-next-up/);
});

test('the Alle kunder toggle keeps the previous board reachable and unchanged', () => {
  assert.match(section, /role="tablist" aria-label="Visning"/);
  assert.match(section, /onClick=\{\(\) => setSalesView\('all'\)\}/);
  assert.match(section, /onClick=\{\(\) => setSalesView\('next'\)\}/);
  const toggleEnd = section.indexOf('Alle kunder\n            </button>');
  assert.ok(toggleEnd > 0);
  const afterToggle = section.slice(toggleEnd);
  assert.match(afterToggle, /<SalesFocusBoard/);
  assert.match(section, /\{allClientsOpen && !nextUpView && \(/);
});

test('the next-action card is followed by Neste rows and a collapsed Forfalt list', () => {
  assert.match(nextUp, /data-up-next/);
  assert.match(nextUp, /<h3[^>]*>Neste<\/h3>/);
  assert.match(nextUp, /const \[pastDueOpen, setPastDueOpen\] = useState\(false\)/);
  assert.match(nextUp, /aria-expanded=\{pastDueOpen\}/);
  assert.match(nextUp, /\{pastDueOpen \? \(/);
  assert.match(nextUp, /data-past-due/);
  assert.match(nextUp, /eyebrow=\{/);
});

test('Tildel selger is a separate admin-only strip', () => {
  assert.match(nextUp, /\{isAdmin && picked\.toAssign\.length \? \(\s*<div data-assign-strip/);
  assert.match(nextUp, /Tildel selger/);
  assert.match(nextUp, /picked\.toAssign/);
});

test('the outcome row follows availableOutcomes and offers Ikke møtt next to Skip', () => {
  assert.match(board, /import \{ availableOutcomes, outcomeLabel \} from '\.\.\/\.\.\/\.\.\/\.\.\/lib\/sales-next-up\.js';/);
  assert.match(board, /availableOutcomes\(client, nowMs\)/);
  for (const key of ['notSold', 'secondary', 'noShow', 'skip']) {
    assert.match(board, new RegExp(`data-outcome="${key}"`), key);
  }
  const noShow = board.indexOf('data-outcome="noShow"');
  const skip = board.indexOf('data-outcome="skip"');
  assert.ok(noShow > 0 && skip > noShow);
  // Ikke møtt posts the existing noShow playbook step; Skip still needs a written note.
  assert.match(board, /onMissedStep\(client, 'noShow', true, 'Møtte ikke opp'\)/);
  assert.match(board, /onMissedStep\(client, 'skip', true, line\)/);
  assert.match(board, /Skriv noe i Notater før du hopper over\./);
  assert.match(board, /Angre \{missed\.label\.toLowerCase\(\)\}/);
});

test('the card shows the outcome label', () => {
  assert.match(board, /outcomeLabel\(client, nowMs\)/);
  assert.match(board, /data-outcome-label/);
});

test('the Rediger button is called Steg', () => {
  assert.match(board, /aria-label="Steg"/);
  assert.match(board, /\n\s+Steg\n/);
  assert.equal(board.includes('Rediger'), false);
});

test('the rep board keeps exactly six categories and Tildel selger stays admin only', () => {
  const rep = SALES_FOCUS_CATEGORIES.filter((category) => !category.adminOnly);
  assert.equal(rep.length, 6);
  assert.deepEqual(SALES_FOCUS_CATEGORIES.filter((category) => category.adminOnly).map((category) => category.id), ['assign']);
  assert.deepEqual(salesFocusCategoriesFor({ isAdmin: false }).map((category) => category.id), rep.map((category) => category.id));
  assert.equal(salesFocusCategoriesFor({ isAdmin: true }).length, 7);
});

test('one label means one thing: the pipeline state and the board tab differ', () => {
  const tabLabels = SALES_FOCUS_CATEGORIES.map((category) => category.label);
  const pipeline = SALES_PIPELINE_STATES.find((state) => state.id === 'awaitingMeetingConfirm');
  assert.equal(pipeline.label, 'Ikke bekreftet av kunde');
  assert.equal(tabLabels.includes(pipeline.label), false);
  // The board tab keeps its own name and it names exactly one tab.
  assert.equal(tabLabels.filter((label) => label === 'Venter møtebekreftelse').length, 1);
  // Only Solgt may repeat a tab label: both mean the signed set.
  for (const state of SALES_PIPELINE_STATES.filter((entry) => entry.id !== 'win')) {
    assert.equal(tabLabels.includes(state.label), false, state.id);
  }
});

test('the card is resolved from the pin helper during render, not patched in an effect', () => {
  assert.match(nextUp, /import \{[^}]*resolvePin[^}]*\} from '\.\.\/\.\.\/\.\.\/\.\.\/lib\/sales-next-up-view\.js';/);
  assert.match(nextUp, /const resolved = resolvePin\(\{/);
  assert.match(nextUp, /entriesByClient: picked\.entriesByClient/);
  assert.match(nextUp, /const listReady = !clientsLoading;/);
  assert.equal(nextUp.includes('clients.length > 0'), false);
  assert.match(nextUp, /statuses: statusById,/);
  assert.match(nextUp, /ready: listReady,/);
  assert.match(nextUp, /const shownItem = resolved\.shown;/);
  assert.equal(nextUp.includes('pinnedOrNext'), false);
  assert.equal(nextUp.includes('afterPinVanished'), false);
  assert.match(nextUp, /Tilbake til neste handling/);
});

test('only a tick the rep made in this session can leave a finished card', () => {
  assert.match(nextUp, /import \{[^}]*tickedCall[^}]*\} from/);
  assert.match(nextUp, /const tickedRef = useRef<Map<string, number>>\(new Map\(\)\);/);
  assert.match(nextUp, /tickedKeys: \[\.\.\.tickedRef\.current\.keys\(\)\]/);
  assert.match(nextUp, /const ticking = \(fn: unknown\) => tickedCall\(fn, shownKey, tickedRef\.current\);/);
  for (const name of ['onReadUp', 'onToggleGoal', 'onMutateAction', 'onSendConfirmation', 'onApproveLetter']) {
    assert.match(nextUp, new RegExp(`${name}: ticking\\(`), name);
  }
  assert.match(nextUp, /Angre med haken under\./);
  assert.match(nextUp, /Neste: \{picked\.next\.clientName/);
});

test('the tick callbacks of the next-action mount report whether the change was saved', () => {
  // void-wrapped callbacks would hide a failed save from the tick mark
  assert.equal(/on(ReadUp|ToggleGoal|SendConfirmation|ApproveLetter)=\{[^}]*\bvoid\b/.test(section), false);
  for (const fn of ['setReadUp', 'toggleProgress', 'approveOfferLetter', 'mutateNextAction', 'sendClientMail']) {
    assert.match(section, new RegExp(`async function ${fn}\\([^)]*\\): Promise<boolean> \\{`), fn);
  }
  assert.match(board, /onMutateAction: \(client: SalesClient, body: Record<string, unknown>\) => Promise<void \| boolean>;/);
});

test('a kept pin on an empty or loading list is drawn from the last card, never the empty state', () => {
  assert.match(nextUp, /const lastShownRef = useRef/);
  assert.match(nextUp, /const lastHeldRef = useRef/);
  assert.match(nextUp, /!listReady && cachedShown && cachedShown\.key === itemKey\(shownItem\)/);
  assert.match(nextUp, /!listReady && cachedHeld && cachedHeld\.key === itemKey\(heldNow\.item\)/);
  assert.match(nextUp, /\) : waiting \? \(\s*<div data-next-up-loading/);
  assert.match(nextUp, /secondaryKeys: \[\.\.\.secondaryRef\.current\]/);
});

test('the undo strip waits for the saved step and clears only on a saved undo', () => {
  assert.match(nextUp, /const handleMissedStep = async \(/);
  assert.match(nextUp, /const saved = await onMissedStep\(client, step, done, note\);\s*if \(saved === false\) \{[^}]*return false;/);
  assert.match(nextUp, /disabled=\{undoBusy\}/);
  assert.match(board, /\) => void \| Promise<boolean>;/);
  assert.match(section, /async function setPlaybookStep\([^)]*\): Promise<boolean> \{/);
  assert.equal((section.match(/onMissedStep=\{\(client, step, done, note\) => setPlaybookStep\(client, step, done, note\)\}/g) || []).length, 2);
});

test('a no-show card shows its label once and the tooltip no longer says Venter møtebekreftelse', () => {
  assert.match(board, /!\(status\?\.text \|\| ''\)\.startsWith\(outcomeText\.split\(' · '\)\[0\]\)/);
  assert.equal(board.includes('title="Kunden kom ikke. Skriver «Møtte ikke opp» i Notater og ber om ny møtetid."'), true);
  assert.equal(section.includes('Kunden kom ikke. Skriver «Møtte ikke opp» i Notater og ber om ny møtetid.'), true);
  assert.equal(/title="[^"]*Venter møtebekreftelse/.test(board + section), false);
});

test('the section hands the card the unfiltered status map and the real loading flag', () => {
  assert.match(section, /const productStatusById = useMemo\(\(\) => statusMapFor\(productClients\), \[productClients\]\);/);
  assert.match(section, /<SalesNextUp\s+clients=\{focusBoardClients\}\s+statusById=\{productStatusById\}\s+clientsLoading=\{loading\}/);
});

test('mutateNextAction reports true only for a saved complete', () => {
  const body = section.slice(section.indexOf('async function mutateNextAction('));
  const fn = body.slice(0, body.indexOf('\n  }\n'));
  assert.match(fn, /return body\.op === 'complete';/);
  assert.equal(/return true;/.test(fn), false);
  assert.match(fn, /return false;/);
});
