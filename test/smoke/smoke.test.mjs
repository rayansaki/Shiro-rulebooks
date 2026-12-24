// Runs the whole extension in a pretend SillyTavern. Run with: npm install, then npm run smoke
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { boot, greeting, HERE, ROOT } from './harness.mjs';

const json = async (f) => JSON.parse(await readFile(path.join(HERE, f), 'utf8'));

// The expected files were made with 0.6.14, before counters existed. If a later change to the prompts
// or the maths is intended, remake them: node test/smoke/scenario.mjs . <rulebook> > <expected>
for (const book of ['slow-burn', 'slice-of-life-arousal']) {
    test(`${book}: prompts, notes and results are exactly as in 0.6.14`, async () => {
        const out = execFileSync('node', [path.join(HERE, 'scenario.mjs'), ROOT, path.join(HERE, `golden/${book}.rulebook.json`)], { maxBuffer: 1e8 });
        assert.deepEqual(JSON.parse(out), await json(`golden/${book}.expected.json`));
    });
}

test('counters: a chat from the assessment to the chips, the window and the builder', async () => {
    const app = await boot({ rulebook: await json('adventure.json'), chat: greeting(), answers: [{ meters: { trust: { value: 45, reason: 'just met' } } }] });
    const { controller, el, text } = app;
    assert.equal(app.toasts.length, 0, app.toasts.join());

    // The assessment asks about Trust only; the dialog offers the counters at the rulebook's amounts.
    await controller.attach('adventure');
    const ask = app.calls[0].map(m => m.content).join('\n');
    assert.ok(ask.includes('trust') && !/gold|health/i.test(ask), 'counters stay out of the assessment');
    const gold = el('#srb_win_start input[data-meter="gold"]');
    assert.equal(gold.value, '1500');
    gold.value = '2000';
    gold.dispatchEvent(new window.Event('input', { bubbles: true }));
    el('#srb_win_start [data-act="apply"]').click();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(app.note().includes('- Gold: 2,000'), app.note());

    // A judged turn.
    const snap = await app.turn('Sam pays for the sword.', 'A bolt grazes Sam.', { events: [{ type: 'big_purchase', severity: 'serious', reason: 'bought the sword' }, { type: 'hurt', severity: 'minor', reason: 'grazed by a bolt' }], revise: [] });
    assert.equal(snap.after.values.gold, 1000);
    assert.equal(snap.after.values.health, 95);
    const system = app.calls[1][0].content, state = app.calls[1][1].content;
    assert.ok(system.includes('- hurt (always counts, even when expected) (Sam\'s stats): Sam is wounded.'));
    assert.ok(system.includes('- kindness: Sam is kind to Ada.'));
    assert.ok(system.includes('Events marked "Sam\'s stats"'));
    assert.ok(state.includes('Sam\'s stats:\nHealth: 100 of 100\nGold: 2,000'), state);
    assert.ok(app.note().includes('[{{user}}\'s current state.') && app.note().endsWith('- Health: 95 of 100\n- Gold: 1,000'), app.note());

    // Chips and the window.
    assert.ok(text('.srb-chips').includes('Gold −1,000 · bought the sword'), text('.srb-chips'));
    assert.ok(/You Health 95 \/ 100 −5 Gold 1,000 −1,000/.test(text('#srb_win_main .srb-meters')), text('#srb_win_main .srb-meters'));
    await controller.overrideEvent(2, 0, 'remove');
    assert.ok(app.note().endsWith('- Gold: 2,000'));

    // Reassessing a chat that's under way keeps the counters' amounts.
    app.c.extensionSettings.shuri_rulebooks.assess.confirm = false;
    const answers = app.c.ConnectionManagerRequestService;
    const send = answers.sendRequest;
    answers.sendRequest = async (_i, m) => { app.calls.push(m); return { content: '{"meters": {"trust": {"value": 60, "reason": "warmer"}}}' }; };
    await controller.runAssessment();
    answers.sendRequest = send;
    const { stateAt, chatRulebook } = await app.load('src/state.js');
    assert.deepEqual(stateAt(chatRulebook()).state.values, { trust: 60, health: 95, gold: 2000 });

    // The builder: a counter's page, switching type back and forth, and saving.
    const b = await app.load('src/ui/builder.js');
    b.openBuilder('adventure');
    const click = (s) => el(`#srb_win_builder ${s}`).click();
    const pick = (bind, v) => { const s = el(`#srb_win_builder [data-bind="${bind}"]`); s.value = v; s.dispatchEvent(new window.Event('change', { bubbles: true })); };
    click('[data-act="sel-meter"][data-id="gold"]');
    assert.ok(!el('#srb_win_builder [data-bind="meter.gold.gainCap"]'), 'cap fields are hidden for a counter');
    pick('meter.gold.type', 'scale');
    assert.ok(el('#srb_win_builder [data-bind="meter.gold.gainCap"]'));
    pick('meter.gold.type', 'counter');
    click('[data-act="sel-meter"][data-id="trust"]');
    pick('meter.trust.owner', 'user');
    pick('meter.trust.owner', 'char');
    click('[data-act="save"]');
    assert.ok(text('#srb_win_builder [data-role="flash"]').startsWith('Saved.'), text('#srb_win_builder [data-role="flash"]'));
    const saved = app.c.extensionSettings.shuri_rulebooks.library.adventure;
    assert.equal(saved.meters[2].type, 'counter');
    assert.equal('type' in saved.meters[0] || 'owner' in saved.meters[0], false, 'defaults are left out');
    assert.equal(app.toasts.length, 0, app.toasts.join());
    app.done();
});

test('only counters: no assessment call is made', async () => {
    const book = await json('adventure.json');
    book.meters.shift(); delete book.events.kindness; delete book.statusMeter;
    const out = execFileSync('node', ['--input-type=module', '-e', `
        import { boot, greeting } from ${JSON.stringify(path.join(HERE, 'harness.mjs'))};
        const app = await boot({ rulebook: ${JSON.stringify(book)}, chat: greeting() });
        app.c.extensionSettings.shuri_rulebooks.assess.confirm = false;
        await app.controller.attach('adventure');
        process.stdout.write(JSON.stringify({ calls: app.calls.length, note: app.note(), error: app.controller.status.assessError }));
        process.exit(0);`]);
    const r = JSON.parse(out);
    assert.equal(r.calls, 0);
    assert.equal(r.error, '');
    assert.ok(r.note.endsWith('- Health: 100 of 100\n- Gold: 1,500'));
});

test('amounts: the ledger reaches the judge, and a chip\'s amount can be corrected', () => {
    const out = execFileSync('node', [path.join(HERE, 'amounts.mjs')], { encoding: 'utf8' });
    assert.equal(out, 'ok');
});
