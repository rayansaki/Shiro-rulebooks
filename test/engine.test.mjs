// Run with: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    validateRulebook, makeState, applyTurn, reviseEvents, composeNote, levelWithMargin,
    softFactor, extractJson, cleanVerdict, cleanAssessment, nextJournal, reviseJournal, statusLine, normalizeState, nextLedger, reviseLedger, hasAmounts, eventMeters,
} from '../src/engine.js';
import { SLOW_BURN } from '../src/defaults.js';

const { rulebook: rb, errors } = validateRulebook(SLOW_BURN);
const meter = (id) => rb.meters.find(m => m.id === id);

test('the bundled rulebook is valid', () => {
    assert.deepEqual(errors, []);
});

test('validation reports unknown meters and severities', () => {
    const bad = structuredClone(SLOW_BURN);
    bad.events.support.effects.huge = { nope: 3 };
    const { errors: e } = validateRulebook(bad);
    assert.ok(e.some(x => x.includes('unknown severity "huge"')));
    assert.ok(e.some(x => x.includes('unknown meter "nope"')));
});

test('starting state picks levels from values', () => {
    const s = makeState(rb, { kindness: -70, dominance: 60, affection: 10, love: 0, lust: 15, trust: 25 });
    assert.equal(s.levels.kindness, 'Cruel');
    assert.equal(s.levels.dominance, 'In charge');
    assert.equal(s.unlocked.love, false);
});

test('ordinary gains are capped per turn; serious losses are not', () => {
    const s = makeState(rb, { affection: 30, trust: 50, kindness: 0 });
    const up = applyTurn(rb, s, [
        { type: 'support', severity: 'serious', reason: 'a' },
        { type: 'quality_time', severity: 'serious', reason: 'b' },
    ]);
    assert.equal(up.state.values.affection, 35, 'affection +12 nominal is capped at +5');
    assert.ok(up.applied.every(a => a.capped));
    const down = applyTurn(rb, s, [{ type: 'dishonesty', severity: 'serious', reason: 'hid it' }]);
    assert.equal(down.state.values.trust, 20, 'trust −30 is not capped');
});

test('a trivial lie touches trust only; cheating hits everything', () => {
    const s = makeState(rb, { trust: 60, affection: 70, love: 40, kindness: 20 });
    s.unlocked.love = true;
    const lie = applyTurn(rb, s, [{ type: 'dishonesty', severity: 'trivial', reason: 'the milk' }]);
    assert.deepEqual(lie.applied[0].deltas, { trust: -3 });
    const cheat = applyTurn(rb, s, [{ type: 'dishonesty', severity: 'severe', reason: 'cheated' }]);
    assert.equal(cheat.state.values.trust, 0);
    assert.equal(cheat.state.values.affection, 30);
    assert.equal(cheat.state.values.love, 10);
    assert.equal(cheat.state.values.kindness, -5);
});

test('gains shrink near the end they move towards', () => {
    const m = meter('dominance');
    assert.equal(softFactor(m, 0, -5, 0.2), 1);
    assert.ok(softFactor(m, -90, -5, 0.2) < 0.5);
    assert.equal(softFactor(m, -90, 5, 0.2), 1, 'moving away from the end is not slowed');
    const s = makeState(rb, { dominance: -90 });
    const r = applyTurn(rb, s, [{ type: 'user_takes_charge', severity: 'serious', reason: 'x' }]);
    assert.ok(r.state.values.dominance > -93, `got ${r.state.values.dominance}`);
});

test('levels keep a margin before changing', () => {
    const m = meter('kindness');
    assert.equal(m.levels[levelWithMargin(m, -32, 'Prickly', 5)].name, 'Prickly');
    assert.equal(m.levels[levelWithMargin(m, -36, 'Prickly', 5)].name, 'Cold');
});

test('love stays locked until affection reaches 50, then stays unlocked', () => {
    let s = makeState(rb, { affection: 48, love: 0 });
    let r = applyTurn(rb, s, [{ type: 'vulnerability', severity: 'serious', reason: 'opened up' }]);
    assert.equal(r.state.values.love, 0, 'locked at the start of the turn');
    assert.equal(r.state.unlocked.love, true, 'affection reached 52, so it unlocks now');
    s = r.state;
    r = applyTurn(rb, s, [{ type: 'vulnerability', severity: 'serious', reason: 'again' }]);
    assert.equal(r.state.values.love, 3);
    r = applyTurn(rb, { ...r.state, values: { ...r.state.values, affection: 20 } }, []);
    assert.equal(r.state.unlocked.love, true);
});

test('kneeling example: the refusal cancels the first turn and the reversal counts', () => {
    const start = makeState(rb, { dominance: 0 });
    // Turn X: she kneels unprompted.
    const turnX = applyTurn(rb, start, [{ type: 'char_yields', severity: 'serious', reason: 'knelt for him' }]);
    assert.equal(turnX.state.values.dominance, -4);
    // Turn X+2: the judge cancels turn X and scores the user kneeling instead.
    const revised = reviseEvents(turnX.applied, [{ index: 0, action: 'cancel', reason: 'he refused' }]);
    const mid = applyTurn(rb, start, revised);
    assert.equal(mid.state.values.dominance, 0);
    const turnX2 = applyTurn(rb, mid.state, [{ type: 'user_yields', severity: 'serious', reason: 'knelt for her' }]);
    assert.equal(turnX2.state.values.dominance, 5, 'net gain for her (capped at +5)');
});

test('re-rating keeps the original severity for display', () => {
    const ev = reviseEvents([{ type: 'dishonesty', severity: 'severe', reason: 'x' }], [{ index: 0, action: 'rerate', severity: 'minor' }]);
    assert.equal(ev[0].severity, 'minor');
    assert.equal(ev[0].originalSeverity, 'severe');
});

test('the note skips levels that match the start and lists recent major events', () => {
    const start = makeState(rb, { kindness: -70, dominance: 60, affection: 10, trust: 25, lust: 15 });
    const now = makeState(rb, { kindness: -15, dominance: 60, affection: 40, trust: 25, lust: 15 });
    const journal = [{ turn: 40, key: '40:0', type: 'dishonesty', severity: 'serious', reason: 'caught him lying' }];
    const note = composeNote(rb, now, start, journal, 42, { header: '[H]' });
    assert.match(note, /^\[H\]/);
    assert.match(note, /Mean ↔ Kind \(began Cruel, now Prickly\)/);
    assert.match(note, /Affection \(began Indifferent, now Comfortable\)/);
    assert.doesNotMatch(note, /Sub ↔ Dom/);
    assert.match(note, /Recent \(2 turns ago\): caught him lying/);
    assert.equal(composeNote(rb, start, start, [], 1, { header: '[H]' }), '');
});

test('journal records major events and can be rebuilt after a revision', () => {
    const r = applyTurn(rb, makeState(rb, {}), [{ type: 'dishonesty', severity: 'serious', reason: 'lied' }]);
    const j = nextJournal(rb, [], 5, r.applied);
    assert.equal(j.length, 1);
    const cancelled = reviseEvents(r.applied, [{ index: 0, action: 'cancel' }]);
    assert.equal(reviseJournal(rb, j, 5, cancelled).length, 0);
});

test('parsing tolerates fences and chatter, and drops bad entries', () => {
    const raw = extractJson('Sure!\n```json\n{"events":[{"type":"support","severity":"minor","reason":"made dinner"},{"type":"nope","severity":"minor"}],"revise":[{"index":3,"action":"cancel"}]}\n```');
    const v = cleanVerdict(rb, raw, 1);
    assert.equal(v.events.length, 1);
    assert.equal(v.revise.length, 0, 'index 3 is out of range');
    assert.throws(() => extractJson('no json here'));
});

test('assessment values are clamped and rounded', () => {
    const a = cleanAssessment(rb, { meters: { kindness: { value: -140.4, reason: 'cruel' }, trust: 33.6 } });
    assert.equal(a.kindness.value, -100);
    assert.equal(a.trust.value, 34);
    assert.equal(a.affection.value, 10, 'missing meters use the rulebook start');
});

test('status line comes from the status meter', () => {
    assert.equal(statusLine(rb, makeState(rb, { kindness: -15 })), 'Thawing');
});

test('old states survive meters being added to the rulebook', () => {
    const s = normalizeState(rb, { values: { trust: 50 }, levels: { trust: 'Cautious' } });
    assert.equal(s.values.trust, 50);
    assert.equal(s.values.lust, 10);
});

// ---------- per-meter overrides, set effects, fade ----------
const fast = validateRulebook({
    name: 'Fast meter test',
    meters: [
        { id: 'slow', min: 0, max: 100, start: 50, levels: [{ from: 0, name: 'Low', instruction: 'x' }, { from: 60, name: 'High', instruction: 'y' }] },
        {
            id: 'arousal', label: 'Arousal', min: 0, max: 100, start: 0, gainCap: 40, softZone: 0, levelMargin: 3, transient: true,
            fade: { amount: 10, to: 0 },
            levels: [{ from: 0, name: 'Calm', instruction: '' }, { from: 35, name: 'Warm', instruction: 'warm' }, { from: 60, name: 'Aroused', instruction: 'aroused' }],
        },
    ],
    events: {
        kiss: { description: 'kiss', always: true, effects: { serious: { arousal: 20, slow: 20 } } },
        climax: { description: 'her climax', always: true, effects: { serious: { arousal: '=0' } } },
        bad: { description: 'bad', effects: { minor: { arousal: '=x' } } },
    },
});

test('invalid set values are reported', () => {
    assert.ok(fast.errors.some(e => e.includes('"=N"')));
});

const frb = (() => { const r = structuredClone(fast.rulebook); delete r.events.bad; return validateRulebook(r).rulebook; })();

test('a meter can have its own per-turn cap and no slowdown near the end', () => {
    let s = makeState(frb, { arousal: 0, slow: 50 });
    const r = applyTurn(frb, s, [{ type: 'kiss', severity: 'serious' }, { type: 'kiss', severity: 'serious' }]);
    assert.equal(r.state.values.arousal, 40, 'two kisses: +40, within its own cap');
    assert.equal(r.state.values.slow, 55, 'the other meter keeps the rulebook cap of 5');
    s = makeState(frb, { arousal: 90 });
    assert.equal(applyTurn(frb, s, [{ type: 'kiss', severity: 'serious' }]).state.values.arousal, 100, 'softZone 0: no slowdown');
});

test('"=N" sets a meter, after other changes in the same turn', () => {
    const s = makeState(frb, { arousal: 80 });
    const r = applyTurn(frb, s, [{ type: 'kiss', severity: 'serious' }, { type: 'climax', severity: 'serious' }]);
    assert.equal(r.state.values.arousal, 0);
    assert.deepEqual(r.applied[1].sets, { arousal: 0 });
    assert.equal(r.applied[1].deltas.arousal, -80);
    assert.equal(r.applied[0].deltas.arousal, 0, 'the kiss is overridden by the reset');
});

test('fade only applies on a turn when nothing touched the meter', () => {
    const s = makeState(frb, { arousal: 45, slow: 50 });
    const quiet = applyTurn(frb, s, []);
    assert.equal(quiet.state.values.arousal, 35);
    assert.deepEqual(quiet.fades, { arousal: -10 });
    assert.equal(quiet.state.values.slow, 50, 'meters without fade stay put');
    const busy = applyTurn(frb, s, [{ type: 'kiss', severity: 'serious' }]);
    assert.equal(busy.state.values.arousal, 65);
    assert.deepEqual(busy.fades, {});
    assert.equal(applyTurn(frb, makeState(frb, { arousal: 4 }), []).state.values.arousal, 0, 'never fades past its target');
});

test('fade can wait for several quiet turns, and any touch resets the count', () => {
    const drb = validateRulebook({
        ...frb,
        meters: frb.meters.map(m => m.id === 'arousal' ? { ...m, fade: { amount: 10, to: 0, after: 3 } } : m),
    }).rulebook;
    let s = makeState(drb, { arousal: 60 });
    const seen = [];
    for (let i = 0; i < 5; i++) { const r = applyTurn(drb, s, []); s = r.state; seen.push(s.values.arousal); }
    assert.deepEqual(seen, [60, 60, 60, 50, 40], 'first fade on the 4th quiet turn');
    s = applyTurn(drb, s, [{ type: 'kiss', severity: 'serious' }]).state;
    assert.equal(s.quiet.arousal, 0, 'a touch resets the quiet count');
    const v = s.values.arousal;
    s = applyTurn(drb, s, []).state;
    assert.equal(s.values.arousal, v, 'no fade straight after a touch');
    assert.equal(normalizeState(drb, s).quiet.arousal, 1, 'the count survives normalising');
});

test('a meter can have its own level margin', () => {
    let s = makeState(frb, { arousal: 36 });
    assert.equal(s.levels.arousal, 'Warm');
    s = applyTurn(frb, s, []).state; // 26: more than 3 below Warm's edge
    assert.equal(s.levels.arousal, 'Calm');
});

test('transient meters leave out "began … now …" and the lowest level sends nothing', () => {
    const start = makeState(frb, { arousal: 0, slow: 50 });
    assert.equal(composeNote(frb, start, start, [], 1, {}), '');
    const now = makeState(frb, { arousal: 62, slow: 50 });
    assert.match(composeNote(frb, now, start, [], 1, {}), /- Arousal \(Aroused\): aroused/);
});

test('transient meters are described even at their starting level', () => {
    const start = makeState(frb, { arousal: 40, slow: 50 });
    assert.match(composeNote(frb, start, start, [], 1, {}), /- Arousal \(Warm\): warm/);
    assert.doesNotMatch(composeNote(frb, start, start, [], 1, {}), /Low|High/, 'slow meters at their start stay silent');
});

test('an ongoing event is journalled once while it is recent, and again if it escalates', () => {
    const rb = validateRulebook({
        name: 'j', limits: { recentTurns: 4 },
        meters: [{ id: 'a', min: 0, max: 100, levels: [{ from: 0, name: 'Low' }] }],
        events: { scene: { description: 'scene', journalFrom: 'serious', effects: { serious: { a: 1 }, severe: { a: 2 } } } },
    }).rulebook;
    const ev = (severity, reason) => [{ type: 'scene', severity, reason }];
    let j = nextJournal(rb, [], 1, ev('serious', 'starts'));
    j = nextJournal(rb, j, 2, ev('serious', 'carries on'));
    j = nextJournal(rb, j, 3, ev('serious', 'carries on'));
    assert.deepEqual(j.map(e => e.reason), ['starts'], 'one entry for the ongoing scene');
    j = nextJournal(rb, j, 4, ev('severe', 'escalates'));
    assert.deepEqual(j.map(e => [e.turn, e.reason]), [[4, 'escalates']], 'a higher severity replaces it');
    j = nextJournal(rb, j, 8, ev('severe', 'a new scene'));
    assert.deepEqual(j.map(e => e.reason), ['escalates', 'a new scene'], 'logged again once the old one has left the note');
    const two = nextJournal(rb, [], 1, [{ type: 'scene', severity: 'serious', reason: 'x' }, { type: 'scene', severity: 'serious', reason: 'y' }]);
    assert.equal(two.length, 1, 'twice in one turn is one entry');
});

test('a cooldown caps gains for the next N turns, then ends', () => {
    const { rulebook: rb, errors } = validateRulebook({
        name: 'c',
        meters: [{ id: 'arousal', min: 0, max: 100, gainCap: 40, softZone: 0, levels: [{ from: 0, name: 'Calm' }] }, { id: 'love', min: 0, max: 100, levels: [{ from: 0, name: 'Low' }] }],
        events: {
            climax: { description: 'c', effects: { severe: { arousal: '=0', love: 1 } }, cooldown: { arousal: 3 } },
            kiss: { description: 'k', effects: { serious: { arousal: 20, love: 2 } } },
            chill: { description: 'x', effects: { minor: { arousal: -5 } } },
            peck: { description: 'p', effects: { minor: { arousal: 4 } }, cooldown: { arousal: { turns: 1, cap: 5 } } },
        },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(rb.events.climax.cooldown, { arousal: { turns: 3, cap: 0 } }, 'a number means turns with no gain allowed');
    let r = applyTurn(rb, makeState(rb, { arousal: 90, love: 50 }), [{ type: 'climax', severity: 'severe' }, { type: 'kiss', severity: 'serious' }]);
    assert.equal(r.state.values.arousal, 0, 'the climax turn itself is unaffected: the reset wins');
    assert.deepEqual(r.state.cool, { arousal: { left: 3, cap: 0 } });
    assert.deepEqual(r.cooling, { arousal: { left: 3, cap: 0 } });
    const seen = [];
    let s = r.state;
    for (let i = 0; i < 4; i++) {
        r = applyTurn(rb, s, [{ type: 'kiss', severity: 'serious' }]);
        s = r.state;
        seen.push(s.values.arousal);
    }
    assert.deepEqual(seen, [0, 0, 0, 20], 'blocked for three turns, then back to normal');
    assert.equal(s.values.love, 61, 'other meters keep counting');
    // the blocked amount shows on the chips
    s = applyTurn(rb, makeState(rb, { arousal: 0 }), [{ type: 'climax', severity: 'severe' }]).state;
    r = applyTurn(rb, s, [{ type: 'kiss', severity: 'serious' }]);
    assert.equal(r.applied[0].deltas.arousal, 0);
    assert.equal(r.applied[0].cooled, true);
    assert.deepEqual(r.cooled, { arousal: { blocked: 20, left: 2 } });
    // drops still apply
    s = applyTurn(rb, makeState(rb, { arousal: 30 }), [{ type: 'peck', severity: 'minor' }]).state;
    assert.equal(applyTurn(rb, s, [{ type: 'chill', severity: 'minor' }]).state.values.arousal, 29);
    // a cap lets a little through
    assert.equal(applyTurn(rb, s, [{ type: 'kiss', severity: 'serious' }]).state.values.arousal, 39);
    // a longer cooldown isn't shortened by a shorter one
    s = applyTurn(rb, makeState(rb, { arousal: 0 }), [{ type: 'climax', severity: 'severe' }]).state;
    s = applyTurn(rb, s, [{ type: 'peck', severity: 'minor' }]).state;
    assert.deepEqual(s.cool.arousal, { left: 2, cap: 0 });
    // a cancelled event starts no cooldown
    assert.deepEqual(applyTurn(rb, makeState(rb, {}), [{ type: 'climax', severity: 'severe', cancelled: true }]).state.cool, {});
    assert.ok(validateRulebook({ ...rb, events: { ...rb.events, bad: { description: 'b', effects: {}, cooldown: { nope: 2 } } } }).errors.some(e => /unknown meter "nope"/.test(e)));
});

test('a display-only meter is scored but never appears in the note', () => {
    const { rulebook: rb, errors } = validateRulebook({
        name: 'd',
        meters: [
            { id: 'love', min: 0, max: 100, levels: [{ from: 0, name: 'Low', instruction: 'cold' }, { from: 50, name: 'High', instruction: 'warm' }] },
            { id: 'arousal', min: 0, max: 100, transient: true, displayOnly: true, gainCap: 40, levels: [{ from: 0, name: 'Calm', instruction: '' }, { from: 30, name: 'Warm', instruction: 'flustered' }] },
        ],
        events: { flirt: { description: 'f', always: true, effects: { serious: { arousal: 35, love: 5 } } } },
    });
    assert.deepEqual(errors, []);
    const start = makeState(rb, { love: 20, arousal: 0 });
    const s = applyTurn(rb, makeState(rb, { love: 60, arousal: 0 }), [{ type: 'flirt', severity: 'serious' }]).state;
    assert.equal(s.values.arousal, 35, 'still scored');
    assert.equal(s.levels.arousal, 'Warm');
    const note = composeNote(rb, s, start, [], 1, { header: 'H' });
    assert.match(note, /warm/);
    assert.doesNotMatch(note, /flustered|Arousal|arousal/, 'nothing about it is sent');
    assert.ok(validateRulebook({ ...rb, meters: rb.meters.map(m => ({ ...m, displayOnly: 'yes' })) }).errors.some(e => /displayOnly/.test(e)));
});

// ---------- counters and owners (0.7.0) ----------

const COUNTERS = {
    name: 'Adventure',
    meters: [
        { id: 'trust', label: 'Trust', min: 0, max: 100, start: 40, levels: [{ from: 0, name: 'Low', instruction: 'wary' }, { from: 50, name: 'High', instruction: 'open' }] },
        { id: 'health', label: 'Health', type: 'counter', owner: 'user', showMax: true, min: 0, max: 100, start: 100, levels: [{ from: 0, name: 'Down', instruction: '{{user}} can\'t stand.' }, { from: 1, name: 'Up' }] },
        { id: 'gold', label: 'Gold', type: 'counter', owner: 'user', min: 0, max: 1000000, start: 1500 },
        { id: 'stamina', label: 'Stamina', type: 'counter', owner: 'user', showMax: true, min: 0, max: 50, start: 50, fade: { amount: 5, to: 50, after: 0 } },
    ],
    events: {
        hurt: { description: 'x', effects: { minor: { health: -5 }, serious: { health: -30 }, severe: { health: -60 } } },
        healed: { description: 'x', effects: { minor: { health: 20 } }, cooldown: { health: { turns: 2, cap: 0 } } },
        effort: { description: 'x', effects: { minor: { stamina: -12 }, serious: { stamina: -30 } } },
        rest: { description: 'x', effects: { minor: { stamina: '=50' } } },
        kind: { description: 'x', effects: { minor: { trust: 2 } } },
    },
};
const { rulebook: cb, errors: cbErrors } = validateRulebook(COUNTERS);
const ev = (type, severity = 'minor') => ({ type, severity, reason: type });

test('counters: a rulebook with counters is valid, with levels optional', () => {
    assert.deepEqual(cbErrors, []);
    assert.equal(makeState(cb).levels.gold, '');
});

test('counters: decimals, unknown types and unknown owners are refused', () => {
    const bad = structuredClone(COUNTERS);
    bad.meters[2].start = 1.5;
    bad.meters[1].type = 'number';
    bad.meters[3].owner = 'me';
    bad.events.effort.effects.minor.stamina = -1.5;
    const { errors: e } = validateRulebook(bad);
    for (const t of ['whole numbers only, so "start"', '"type" must be', '"owner" must be', 'its change must be a whole number']) assert.ok(e.some(x => x.includes(t)), t);
});

test('counters: exact changes, no cap and no slowing near the ends', () => {
    const r = applyTurn(cb, makeState(cb, { health: 100 }), [ev('hurt', 'severe'), ev('hurt', 'serious')]);
    assert.equal(r.state.values.health, 10);
    assert.deepEqual(r.applied.map(a => a.deltas.health), [-60, -30]);
    assert.ok(!r.applied.some(a => a.capped));
});

test('counters: levels change exactly at their edge', () => {
    let s = makeState(cb, { health: 5 });
    s = applyTurn(cb, s, [ev('hurt')]).state;
    assert.equal(s.levels.health, 'Down');
    s = applyTurn(cb, s, [ev('healed')]).state;
    assert.equal(s.levels.health, 'Up');
});

test('counters: chips show what really changed at the limits and under a cooldown', () => {
    const top = applyTurn(cb, makeState(cb, { health: 95 }), [ev('healed')]);
    assert.equal(top.state.values.health, 100);
    assert.equal(top.applied[0].deltas.health, 5);
    const blocked = applyTurn(cb, { ...top.state, values: { ...top.state.values, health: 40 } }, [ev('healed')]);
    assert.equal(blocked.state.values.health, 40);
    assert.equal(blocked.applied[0].deltas.health, 0);
    const mixed = applyTurn(cb, makeState(cb, { health: 10 }), [ev('hurt', 'serious'), ev('hurt')]);
    assert.equal(mixed.state.values.health, 0);
    assert.equal(mixed.applied.reduce((t, a) => t + a.deltas.health, 0), -10);
});

test('counters: stamina recovers every turn nothing spends it, and a rest fills it', () => {
    let r = applyTurn(cb, makeState(cb), [ev('effort', 'serious')]);
    assert.equal(r.state.values.stamina, 20);
    r = applyTurn(cb, r.state, [ev('kind')]);
    assert.equal(r.state.values.stamina, 25);
    r = applyTurn(cb, r.state, [ev('effort')]);
    assert.equal(r.state.values.stamina, 13);
    r = applyTurn(cb, r.state, [ev('rest')]);
    assert.equal(r.state.values.stamina, 50);
});

test('the note: counters always show their amount; yours go under their own header', () => {
    const start = makeState(cb);
    const note = composeNote(cb, start, start, [], 0, { header: 'CHAR', userHeader: 'YOU' });
    assert.equal(note, 'YOU\n- Health: 100 of 100 (Up)\n- Gold: 1,500\n- Stamina: 50 of 50');
    const later = makeState(cb, { trust: 80, health: 0, gold: 0, stamina: 3 }, null);
    const full = composeNote(cb, later, start, [{ turn: 1, key: '1:0', type: 'hurt', severity: 'severe', reason: 'fell' }], 1, { header: 'CHAR', userHeader: 'YOU' });
    assert.deepEqual(full.split('\n').map(l => l.slice(0, 12)), ['CHAR', '- Trust (beg', 'YOU', '- Health: 0 ', '- Gold: 0', '- Stamina: 3', '- Recent (th']);
    assert.ok(full.includes('- Health: 0 of 100 (Down): {{user}} can\'t stand.'));
});

test('the assessment leaves counters out', () => {
    assert.deepEqual(Object.keys(cleanAssessment(cb, { meters: { trust: 60, gold: 9 } })), ['trust']);
});

// ---------- amounts read from the story (0.7.1) ----------

const SHOP = structuredClone(COUNTERS);
SHOP.events.pays = { description: 'x', effects: {}, amount: { meter: 'gold', change: 'subtract', max: 5000 } };
SHOP.events.earns = { description: 'x', effects: { minor: { trust: 1 } }, amount: { meter: 'gold', change: 'add', max: 5000 } };
SHOP.events.fine = { description: 'x', effects: { minor: { gold: -50 } } };
const { rulebook: sb, errors: sbErrors } = validateRulebook(SHOP);
const read = (type, amount) => cleanVerdict(sb, { events: [{ type, severity: 'minor', reason: 'r', amount }] }).events[0];

test('amounts: a rulebook with them is valid; mistakes are reported', () => {
    assert.deepEqual(sbErrors, []);
    assert.equal(hasAmounts(sb), true);
    assert.equal(hasAmounts(cb), false);
    assert.deepEqual(eventMeters(sb, 'earns').sort(), ['gold', 'trust']);
    const bad = structuredClone(SHOP);
    bad.events.pays.amount = { meter: 'trust', change: 'lose', max: 0 };
    bad.events.earns.effects.minor.gold = 5;
    const { errors: e } = validateRulebook(bad);
    for (const t of ['its meter must be an exact amount', '"add" or "subtract"', 'needs a "max"', 'can\'t also have a fixed change']) assert.ok(e.some(x => x.includes(t)), t);
});

test('amounts: only a whole number up to the maximum is used', () => {
    assert.equal(read('pays', 1000).amount, 1000);
    assert.equal(read('pays', '1,000').amount, 1000);
    for (const v of [9000, -5, 2.5, 'about 40']) {
        assert.equal(read('pays', v).amount, undefined);
        assert.equal(read('pays', v).badAmount, String(v));
    }
    assert.deepEqual(read('pays', undefined), { type: 'pays', severity: 'minor', reason: 'r' });
    assert.equal(read('hurt', 40).amount, undefined, 'other events never take one');
});

test('amounts: added or subtracted exactly; nothing happens without one', () => {
    const s = makeState(sb, { gold: 1500 });
    const go = (e) => applyTurn(sb, s, [e]);
    assert.equal(go(read('pays', 1000)).state.values.gold, 500);
    const got = go(read('earns', 37));
    assert.equal(got.state.values.gold, 1537);
    assert.deepEqual(got.applied[0].deltas, { trust: 1, gold: 37 });
    const none = go(read('pays'));
    assert.equal(none.state.values.gold, 1500);
    assert.equal(none.applied.length, 1);
    const short = go(read('pays', 4000));
    assert.equal(short.state.values.gold, 0);
    assert.equal(short.applied[0].deltas.gold, -1500);
});

test('the ledger lists what moved, is rebuilt after a revision, and keeps the last 10', () => {
    const turn1 = applyTurn(sb, makeState(sb), [read('pays', 1000), read('pays'), ev('fine'), ev('kind')]).applied;
    let l = nextLedger(sb, [], 1, turn1);
    assert.deepEqual(l.map(x => x.amount), [-1000, -50]);
    const redone = applyTurn(sb, makeState(sb), reviseEvents(turn1, [{ index: 0, action: 'cancel' }])).applied;
    assert.deepEqual(reviseLedger(sb, l, 1, redone).map(x => x.amount), [-50]);
    for (let t = 2; t < 15; t++) l = nextLedger(sb, l, t, applyTurn(sb, makeState(sb), [read('earns', t)]).applied);
    assert.equal(l.length, 10);
    assert.equal(l.at(-1).amount, 14);
});
