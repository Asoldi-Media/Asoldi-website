// Sales page shows one next action at a time: static source assertions for the default view,
// the «Alle kunder» toggle, the outcome row, the Steg button and label consistency.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SALES_PIPELINE_STATES } from '../lib/sales-next-actions.js';
import { SALES_FOCUS_CATEGORIES } from '../lib/sales-playbook.js';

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
  assert.match(nextUp, />Neste</);
  assert.match(nextUp, /useState\(false\)/);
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

test('one label means one thing: the pipeline state and the board tab differ', () => {
  const tabLabels = SALES_FOCUS_CATEGORIES.map((category) => category.label);
  const pipeline = SALES_PIPELINE_STATES.find((state) => state.id === 'awaitingMeetingConfirm');
  assert.equal(pipeline.label, 'Ikke bekreftet av kunde');
  assert.equal(tabLabels.includes(pipeline.label), false);
  assert.equal(tabLabels.filter((label) => label === 'Venter møtebekreftelse').length, 1);
  // Only Solgt may repeat a tab label: both mean the signed set.
  for (const state of SALES_PIPELINE_STATES.filter((entry) => entry.id !== 'win')) {
    assert.equal(tabLabels.includes(state.label), false, state.id);
  }
});

test('the rep board keeps exactly six categories and Tildel selger stays admin only', () => {
  const rep = SALES_FOCUS_CATEGORIES.filter((category) => !category.adminOnly);
  assert.equal(rep.length, 6);
  assert.deepEqual(SALES_FOCUS_CATEGORIES.filter((category) => category.adminOnly).map((category) => category.id), ['assign']);
});
