// A purchase over several turns, with a scripted judge: what the judge is shown, the maths, the chips,
// correcting an amount by hand, a revision, and the builder's amount section. Prints "ok".
// (Whether a real judge model follows the rules can only be seen in a real chat.)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { boot, greeting, HERE } from './harness.mjs';

const book = JSON.parse(await readFile(path.join(HERE, 'adventure.json'), 'utf8'));
book.events.pays = { description: '{{user}} pays for something.', effects: {}, amount: { meter: 'gold', change: 'subtract', max: 5000 } };
const app = await boot({ rulebook: book, chat: greeting(), answers: [{ meters: { trust: { value: 45, reason: 'x' } } }] });
const { controller, el, text } = app;
app.c.extensionSettings.shuri_rulebooks.assess.confirm = false;
await controller.attach('adventure');
const judged = () => app.calls.at(-1);
const pay = (amount, reason = 'paid the merchant') => ({ events: [{ type: 'pays', severity: 'minor', reason, ...(amount === undefined ? {} : { amount }) }], revise: [] });
const nothing = { events: [], revise: [] };
const gold = () => app.c.chat.at(-1).extra.shuri_rulebook.after.values.gold;

await app.turn('Sam agrees to pay 1000 gold.', 'Ada nods: a deal.', nothing);
assert.ok(judged()[0].content.includes('- pays (always counts, even when expected) (Sam\'s stats) (needs an amount): Sam pays'));
assert.ok(judged()[0].content.includes('is not a payment') && judged()[0].content.includes('"amount": <whole number'));
assert.ok(judged()[1].content.includes('<recent_transactions note="already counted, never count these again">\n- None yet.'));
await app.turn('Sam hands 1000 gold over.', 'Ada counts it.', pay(1000));
assert.equal(gold(), 500);
assert.ok(text('.srb-chips[data-index="4"]').startsWith('Gold −1,000 · paid the merchant'));
await app.turn('Sam admires the sword he paid 1000 gold for.', 'Ada smiles.', nothing);
assert.ok(judged()[1].content.includes('- 1 turn ago: Gold −1,000, paid the merchant'));
await app.turn('Sam waits.', 'Ada waits.', nothing);
assert.ok(judged()[1].content.includes('- 2 turns ago: Gold −1,000, paid the merchant'));

// No figure: the event shows, nothing is charged, and tapping the chip sets the amount.
await app.turn('Sam buys an apple.', 'Ada takes the coins.', pay(undefined, 'bought an apple'));
const last = app.c.chat.length - 1;
assert.equal(gold(), 500);
assert.ok(text(`.srb-chips[data-index="${last}"]`).startsWith('Gold: no amount · bought an apple'));
el(`.srb-chips[data-index="${last}"] [data-ev="0"]`).click();
el('.srb-chip-menu input').value = '3';
el('.srb-chip-menu [data-pick="amount"]').click();
await new Promise(r => setTimeout(r, 20));
assert.equal(gold(), 497);
assert.ok(text(`.srb-chips[data-index="${last}"]`).includes('Gold −3 · bought an apple (minor, amount set by you)'), text(`.srb-chips[data-index="${last}"]`));
assert.ok(app.note().endsWith('- Gold: 497'));

// The next turn cancels it: the gold comes back and the ledger forgets it.
await app.turn('Sam puts the apple back and takes his coins.', 'Ada shrugs.', { events: [], revise: [{ index: 0, action: 'cancel', reason: 'gave it back' }] });
assert.ok(judged()[1].content.includes('Gold −3, bought an apple'));
assert.equal(gold(), 500);
assert.deepEqual(app.c.chat.at(-1).extra.shuri_rulebook.ledger.map(l => l.amount), [-1000]);

// More than there is, and more than the event allows.
await app.turn('Sam pays 800.', 'Ada takes it.', pay(800, 'paid for the horse'));
assert.equal(gold(), 0);
assert.ok(text(`.srb-chips[data-index="${app.c.chat.length - 1}"]`).startsWith('Gold −500 (amount was 800)'));
await app.turn('Sam pays 90000.', 'Ada laughs.', pay(90000));
assert.ok(text(`.srb-chips[data-index="${app.c.chat.length - 1}"]`).startsWith('Gold: no amount (the judge said 90000)'));
const dialogs = await app.load('src/ui/dialogs.js');
dialogs.openTrace();
assert.ok(text('#srb_win_trace').includes('amount not used: 90000 (it must be a whole number, at most 5000)'));

// The builder.
const b = await app.load('src/ui/builder.js');
b.openBuilder('adventure');
const click = (s) => el(`#srb_win_builder ${s}`).click();
click('[data-act="sel-event"][data-id="kindness"]');
const box = el('#srb_win_builder [data-bind="event.kindness.amount"]');
box.checked = true;
box.dispatchEvent(new window.Event('change', { bubbles: true }));
const meter = el('#srb_win_builder [data-bind="event.kindness.amount.meter"]');
meter.value = 'gold';
meter.dispatchEvent(new window.Event('change', { bubbles: true }));
const max = el('#srb_win_builder [data-bind="event.kindness.amount.max"]');
max.value = '20';
max.dispatchEvent(new window.Event('input', { bubbles: true }));
click('[data-act="sel-meter"][data-id="gold"]');
const id = el('#srb_win_builder [data-bind="meter.gold.id"]');
id.value = 'coins';
id.dispatchEvent(new window.Event('change', { bubbles: true }));
click('[data-act="save"]');
assert.ok(text('#srb_win_builder [data-role="flash"]').startsWith('Saved.'), text('#srb_win_builder [data-role="flash"]'));
const saved = app.c.extensionSettings.shuri_rulebooks.library.adventure.events;
assert.deepEqual(saved.kindness.amount, { meter: 'coins', change: 'subtract', max: 20 });
assert.equal(saved.pays.amount.meter, 'coins');
assert.equal(app.toasts.length, 0, app.toasts.join());
process.stdout.write('ok');
process.exit(0);
