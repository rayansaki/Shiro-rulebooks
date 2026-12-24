// Pure scoring logic: no SillyTavern imports, so it can be tested in Node.
// Values live in plain objects keyed by meter id.

export const SEVERITIES = ['trivial', 'minor', 'serious', 'severe'];
const sevRank = (s) => SEVERITIES.indexOf(s);

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = (v) => Math.round(v * 10) / 10;

// ---------- meter types and owners ----------
// A meter is a "scale" (a feeling, the default) or a "counter" (an exact whole amount, like health
// or gold), and belongs to the character (the default) or to the user.

export const isCounter = (m) => m?.type === 'counter';
export const isUserMeter = (m) => m?.owner === 'user';

/** Ids of the meters an event can change, at any severity. */
export function eventMeters(rb, key) {
    const ev = rb.events[key];
    return [...new Set([...Object.values(ev?.effects || {}).flatMap(e => Object.keys(e || {})), ...(ev?.amount ? [ev.amount.meter] : [])])];
}

/** True when some event takes its amount from the story (`amount`): then the chat keeps a ledger. */
export const hasAmounts = (rb) => Object.values(rb.events || {}).some(e => e.amount);

// ---------- validation ----------

/**
 * Checks a rulebook and fills in defaults. Returns { rulebook, errors }.
 * Errors are plain sentences; a rulebook with errors should not be saved.
 */
export function validateRulebook(input) {
    const errors = [];
    const rb = structuredClone(input ?? {});
    if (!rb || typeof rb !== 'object') return { rulebook: null, errors: ['The rulebook must be a JSON object.'] };
    if (!rb.name || typeof rb.name !== 'string') errors.push('Give the rulebook a "name".');
    rb.limits = { gainCap: 5, levelMargin: 5, softZone: 0.2, recentTurns: 8, ...(rb.limits || {}) };
    if (!Array.isArray(rb.meters) || !rb.meters.length) errors.push('Add at least one meter in "meters".');
    const ids = new Set();
    const counters = new Set();
    for (const [i, m] of (rb.meters || []).entries()) {
        const where = `Meter ${i + 1}${m?.id ? ` ("${m.id}")` : ''}`;
        if (!m || typeof m !== 'object') { errors.push(`${where} must be an object.`); continue; }
        if (!m.id || !/^[a-z0-9_]+$/.test(m.id)) errors.push(`${where} needs an "id" of lower-case letters, digits or underscores.`);
        if (ids.has(m.id)) errors.push(`${where}: the id "${m.id}" is used twice.`);
        ids.add(m.id);
        m.label = m.label || m.id;
        if (m.description !== undefined && typeof m.description !== 'string') errors.push(`${where}: "description" must be text.`);
        m.min = Number(m.min ?? 0); m.max = Number(m.max ?? 100);
        if (!(m.max > m.min)) errors.push(`${where}: "max" must be above "min".`);
        m.start = clamp(Number(m.start ?? m.min), m.min, m.max);
        for (const k of ['gainCap', 'softZone', 'levelMargin']) {
            if (m[k] !== undefined && !(Number.isFinite(Number(m[k])) && Number(m[k]) >= 0)) errors.push(`${where}: "${k}" must be a number of 0 or more.`);
            else if (m[k] !== undefined) m[k] = Number(m[k]);
        }
        if (m.displayOnly !== undefined && typeof m.displayOnly !== 'boolean') errors.push(`${where}: "displayOnly" must be true or false.`);
        if (m.fade !== undefined) {
            if (!m.fade || !(Number(m.fade.amount) > 0)) errors.push(`${where}: "fade" needs an "amount" above 0.`);
            else m.fade = { amount: Number(m.fade.amount), to: clamp(Number(m.fade.to ?? m.min), m.min, m.max), after: Math.max(0, Math.floor(Number(m.fade.after ?? 0)) || 0) };
        }
        if (m.type !== undefined && !['scale', 'counter'].includes(m.type)) errors.push(`${where}: "type" must be "scale" or "counter".`);
        if (m.owner !== undefined && !['char', 'user'].includes(m.owner)) errors.push(`${where}: "owner" must be "char" or "user".`);
        if (m.showMax !== undefined && typeof m.showMax !== 'boolean') errors.push(`${where}: "showMax" must be true or false.`);
        if (isCounter(m)) {
            counters.add(m.id);
            for (const [k, v] of [['min', m.min], ['max', m.max], ['start', m.start], ['fade.amount', m.fade?.amount ?? 0], ['fade.to', m.fade?.to ?? 0]]) {
                if (!Number.isInteger(v)) errors.push(`${where}: an exact amount uses whole numbers only, so "${k}" can't be ${v}.`);
            }
            // Levels are optional on a counter: without any, one unnamed level says nothing.
            if (!m.levels?.length) m.levels = [{ from: m.min, name: '', status: '', instruction: '' }];
        }
        if (!Array.isArray(m.levels) || !m.levels.length) { errors.push(`${where} needs at least one level.`); m.levels = []; }
        m.levels.forEach((l, j) => {
            if (!l.name && !(isCounter(m) && m.levels.length === 1 && !l.instruction)) errors.push(`${where}, level ${j + 1}: give it a "name".`);
            l.from = Number(l.from ?? m.min);
            l.instruction = l.instruction || '';
            l.status = l.status || l.name;
        });
        m.levels.sort((a, b) => a.from - b.from);
        if (m.levels.length && m.levels[0].from > m.min) errors.push(`${where}: the first level must start at ${m.min} (its "from").`);
    }
    for (const m of rb.meters || []) {
        if (m.gate) {
            if (!ids.has(m.gate.meter)) errors.push(`Meter "${m.id}": its gate points at an unknown meter "${m.gate.meter}".`);
            m.gate.min = Number(m.gate.min ?? 0);
        }
    }
    rb.events = rb.events || {};
    if (typeof rb.events !== 'object' || Array.isArray(rb.events) || !Object.keys(rb.events).length) errors.push('Add at least one event in "events".');
    for (const [key, ev] of Object.entries(rb.events || {})) {
        if (!/^[a-z0-9_]+$/.test(key)) errors.push(`Event "${key}": ids are lower-case letters, digits or underscores.`);
        if (!ev.description) errors.push(`Event "${key}" needs a "description" for the judge.`);
        ev.effects = ev.effects || {};
        for (const [sev, eff] of Object.entries(ev.effects)) {
            if (!SEVERITIES.includes(sev)) errors.push(`Event "${key}": unknown severity "${sev}" (use ${SEVERITIES.join(', ')}).`);
            for (const [mid, d] of Object.entries(eff || {})) {
                if (!ids.has(mid)) errors.push(`Event "${key}", ${sev}: unknown meter "${mid}".`);
                if (!Number.isFinite(Number(d)) && parseSet(d) === null) errors.push(`Event "${key}", ${sev}: the change for "${mid}" must be a number, or "=N" to set it to N.`);
                else if (counters.has(mid) && !Number.isInteger(parseSet(d) ?? Number(d))) errors.push(`Event "${key}", ${sev}: "${mid}" is an exact amount, so its change must be a whole number.`);
            }
        }
        if (ev.cooldown !== undefined) {
            if (!ev.cooldown || typeof ev.cooldown !== 'object' || Array.isArray(ev.cooldown)) { errors.push(`Event "${key}": "cooldown" must be an object of meter ids.`); ev.cooldown = {}; }
            for (const [mid, c] of Object.entries(ev.cooldown)) {
                const turns = Math.floor(Number(typeof c === 'object' && c ? c.turns : c));
                const cap = Number(typeof c === 'object' && c ? (c.cap ?? 0) : 0);
                if (!ids.has(mid)) errors.push(`Event "${key}": its cooldown is on an unknown meter "${mid}".`);
                if (!(turns >= 1)) errors.push(`Event "${key}": the cooldown on "${mid}" needs "turns" of 1 or more.`);
                if (!(Number.isFinite(cap) && cap >= 0)) errors.push(`Event "${key}": the cooldown cap on "${mid}" must be a number of 0 or more.`);
                else if (counters.has(mid) && !Number.isInteger(cap)) errors.push(`Event "${key}": "${mid}" is an exact amount, so its cooldown cap must be a whole number.`);
                ev.cooldown[mid] = { turns, cap };
            }
        }
        if (ev.amount !== undefined) {
            const a = ev.amount;
            if (!a || typeof a !== 'object' || Array.isArray(a)) { errors.push(`Event "${key}": "amount" must be an object with "meter", "change" and "max".`); delete ev.amount; }
            else {
                a.max = Number(a.max);
                if (!counters.has(a.meter)) errors.push(`Event "${key}": it takes an amount from the story, so its meter must be an exact amount ("${a.meter ?? ''}" isn't).`);
                if (!['add', 'subtract'].includes(a.change)) errors.push(`Event "${key}": the amount's "change" must be "add" or "subtract".`);
                if (!(Number.isInteger(a.max) && a.max > 0)) errors.push(`Event "${key}": the amount from the story needs a "max": a whole number above 0.`);
                if (Object.values(ev.effects).some(e => e && a.meter in e)) errors.push(`Event "${key}": "${a.meter}" gets its amount from the story, so it can't also have a fixed change in the table.`);
            }
        }
        if (ev.bypassCapFrom && !SEVERITIES.includes(ev.bypassCapFrom)) errors.push(`Event "${key}": "bypassCapFrom" must be one of ${SEVERITIES.join(', ')}.`);
        if (ev.journalFrom && !SEVERITIES.includes(ev.journalFrom)) errors.push(`Event "${key}": "journalFrom" must be one of ${SEVERITIES.join(', ')}.`);
    }
    if (rb.statusMeter && !ids.has(rb.statusMeter)) errors.push(`"statusMeter" points at an unknown meter "${rb.statusMeter}".`);
    return { rulebook: rb, errors };
}

/** "=N" in an effect sets the meter to N instead of changing it. Returns N, or null. */
export function parseSet(v) {
    const m = typeof v === 'string' ? v.trim().match(/^=\s*(-?\d+(?:\.\d+)?)$/) : null;
    return m ? Number(m[1]) : null;
}

const marginFor = (rb, m) => (isCounter(m) ? 0 : m.levelMargin ?? rb.limits.levelMargin);

// ---------- levels ----------

export function levelIndexFor(meter, value) {
    let idx = 0;
    meter.levels.forEach((l, i) => { if (value >= l.from) idx = i; });
    return idx;
}

/** Range of a level: [from, next.from) — the last level runs to max. */
function levelRange(meter, i) {
    const lo = meter.levels[i].from;
    const hi = i + 1 < meter.levels.length ? meter.levels[i + 1].from : meter.max + 1e-9;
    return [lo, hi];
}

/**
 * The level for a value, with a margin: the current level is kept until the value
 * moves more than `margin` points outside it, so levels don't flicker at the edges.
 */
export function levelWithMargin(meter, value, currentName, margin) {
    const candidate = levelIndexFor(meter, value);
    const cur = meter.levels.findIndex(l => l.name === currentName);
    if (cur === -1 || cur === candidate) return candidate;
    const [lo, hi] = levelRange(meter, cur);
    if (value >= lo - margin && value < hi + margin) return cur;
    return candidate;
}

// ---------- state ----------

/** Builds a full state from values, computing levels without a margin. */
export function makeState(rb, values = {}, prev = null) {
    const state = { values: {}, levels: {}, unlocked: {}, quiet: { ...(prev?.quiet || {}) }, cool: { ...(prev?.cool || {}) } };
    for (const m of rb.meters) {
        const v = Number.isFinite(Number(values[m.id])) ? Number(values[m.id]) : (prev?.values?.[m.id] ?? m.start);
        state.values[m.id] = clamp(isCounter(m) ? Math.round(v) : v, m.min, m.max);
    }
    for (const m of rb.meters) {
        state.unlocked[m.id] = !m.gate || !!prev?.unlocked?.[m.id] || state.values[m.gate.meter] >= m.gate.min;
        const i = prev?.levels?.[m.id] !== undefined
            ? levelWithMargin(m, state.values[m.id], prev.levels[m.id], marginFor(rb, m))
            : levelIndexFor(m, state.values[m.id]);
        state.levels[m.id] = m.levels[i].name;
    }
    return state;
}

/** Makes an old state fit the current rulebook (meters added or removed since). */
export function normalizeState(rb, state, fallback = null) {
    const values = { ...(fallback?.values || {}), ...(state?.values || {}) };
    const s = makeState(rb, values, null);
    for (const m of rb.meters) {
        if (state?.levels?.[m.id] && m.levels.some(l => l.name === state.levels[m.id])) {
            s.levels[m.id] = m.levels[levelWithMargin(m, s.values[m.id], state.levels[m.id], marginFor(rb, m))].name;
        }
        if (state?.unlocked?.[m.id]) s.unlocked[m.id] = true;
    }
    s.quiet = { ...(state?.quiet || {}) };
    s.cool = { ...(state?.cool || {}) };
    return s;
}

// ---------- applying a turn ----------

/**
 * Nominal effect of one event, or null when the event or severity is unknown. An event that takes
 * its amount from the story adds or subtracts it; without an amount it changes nothing there.
 */
export function eventEffect(rb, ev) {
    const def = rb.events[ev.type];
    if (!def || !SEVERITIES.includes(ev.severity)) return null;
    const eff = def.effects?.[ev.severity] || {};
    if (!def.amount || !(ev.amount > 0)) return eff;
    return { ...eff, [def.amount.meter]: def.amount.change === 'subtract' ? -ev.amount : ev.amount };
}

const bypasses = (rb, ev) => {
    const from = rb.events[ev.type]?.bypassCapFrom;
    return !!from && sevRank(ev.severity) >= sevRank(from);
};

/** Gains shrink as a value nears the end it is moving towards. */
export function softFactor(meter, value, delta, softZone) {
    if (!delta || !softZone) return 1;
    const remaining = delta > 0 ? meter.max - value : value - meter.min;
    const zone = (meter.max - meter.min) * softZone;
    if (remaining >= zone) return 1;
    return Math.max(0.2, remaining / zone);
}

/**
 * Applies a turn's events to a state.
 * Returns { state, applied, meters } where `applied` lists each event with the change it
 * actually made per meter, and `meters` explains each meter's maths (for the trace).
 * Per meter: `gainCap`, `softZone` and `levelMargin` override the rulebook's limits; an effect of
 * "=N" sets the meter to N (the last one wins, after other changes); `fade` moves a meter towards
 * `fade.to` by `fade.amount` once it has gone more than `fade.after` judged turns in a row without
 * any event touching it. An event's `cooldown` ({ meter: { turns, cap } }) limits how much that
 * meter can rise per turn, to `cap`, for the next `turns` judged turns (drops and drift still apply).
 * A counter changes by exactly the stated amount: no per-turn cap and no slowing near the ends.
 */
export function applyTurn(rb, before, events) {
    const lim = rb.limits;
    const applied = [];
    const perMeter = {};
    for (const m of rb.meters) perMeter[m.id] = { normal: 0, bypass: 0, set: null, touched: false };

    for (const ev of events || []) {
        if (ev.cancelled) { applied.push({ ...ev, deltas: {}, sets: {} }); continue; }
        const eff = eventEffect(rb, ev);
        // Kept even when it changes nothing at this severity, so chips and revisions keep their place.
        if (!eff) { applied.push({ ...ev, bypass: false, nominal: {}, sets: {}, deltas: {} }); continue; }
        const by = bypasses(rb, ev);
        const nominal = {}, sets = {};
        for (const [mid, d] of Object.entries(eff)) {
            if (!perMeter[mid]) continue;
            perMeter[mid].touched = true;
            const setTo = parseSet(d);
            if (setTo !== null) { sets[mid] = setTo; perMeter[mid].set = setTo; continue; }
            nominal[mid] = Number(d);
            perMeter[mid][by ? 'bypass' : 'normal'] += Number(d);
        }
        applied.push({ ...ev, bypass: by, nominal, sets, deltas: {} });
    }

    const meters = {};
    const values = {};
    for (const m of rb.meters) {
        const old = before.values[m.id];
        const pm = perMeter[m.id];
        const locked = m.gate && !before.unlocked?.[m.id];
        const counter = isCounter(m);
        const cap = counter ? 0 : m.gainCap ?? lim.gainCap;
        let normal = pm.normal;
        const factor = softFactor(m, old, normal, counter ? 0 : m.softZone ?? lim.softZone);
        normal *= factor;
        const capped = cap > 0 && Math.abs(normal) > cap;
        if (capped) normal = Math.sign(normal) * cap;
        let next = locked ? old : clamp(round1(old + normal + pm.bypass), m.min, m.max);
        if (!locked && pm.set !== null) next = clamp(pm.set, m.min, m.max);
        const cd = before.cool?.[m.id];
        let cooled = 0;
        if (!locked && cd?.left > 0 && next > old + cd.cap) { cooled = round1(next - (old + cd.cap)); next = round1(old + cd.cap); }
        let faded = 0;
        const quiet = pm.touched ? 0 : (before.quiet?.[m.id] ?? 0) + 1;
        if (!locked && !pm.touched && m.fade && quiet > m.fade.after && old !== m.fade.to) {
            const toward = old > m.fade.to ? -1 : 1;
            next = toward < 0 ? Math.max(m.fade.to, old - m.fade.amount) : Math.min(m.fade.to, old + m.fade.amount);
            faded = round1(next - old);
        }
        values[m.id] = next;
        meters[m.id] = {
            old, next, nominal: pm.normal, bypass: pm.bypass, set: pm.set, faded, quiet, cooled, coolLeft: cd?.left > 0 ? cd.left : 0, factor: round1(factor), capped, locked: !!locked,
            scale: pm.normal ? normal / pm.normal : 1,
        };
    }

    // Spread each meter's actual change back over the events, for the chips.
    for (const a of applied) {
        if (!a.nominal) continue;
        for (const [mid, d] of Object.entries(a.nominal)) {
            const mm = meters[mid];
            if (mm.locked || mm.set !== null) { a.deltas[mid] = 0; continue; }
            a.deltas[mid] = round1(a.bypass ? d : d * mm.scale);
            if (mm.capped && !a.bypass) a.capped = true;
        }
        for (const mid of Object.keys(a.sets || {})) {
            const mm = meters[mid];
            if (!mm.locked) a.deltas[mid] = round1(mm.next - mm.old);
        }
    }
    // A counter's chips show what really changed: whatever its limits (or a cooldown) stopped comes
    // off the turn's last events first, so the chips always add up to the new amount.
    for (const m of rb.meters) {
        const mm = meters[m.id];
        if (!isCounter(m) || mm.locked || mm.set !== null) continue;
        let excess = mm.old + mm.nominal + mm.bypass - mm.next;
        if (!excess || (!mm.nominal && !mm.bypass)) continue;
        for (const a of [...applied].reverse()) {
            const d = a.deltas[m.id];
            if (!d || Math.sign(d) !== Math.sign(excess)) continue;
            const off = Math.sign(d) * Math.min(Math.abs(d), Math.abs(excess));
            a.deltas[m.id] = d - off;
            if (mm.cooled) a.cooled = true;
            excess -= off;
            if (!excess) break;
        }
    }
    // A cooldown takes its blocked amount out of the turn's gains, in proportion.
    for (const [mid, mm] of Object.entries(meters)) {
        if (!mm.cooled || mm.set !== null || isCounter(rb.meters.find(m => m.id === mid))) continue;
        const gains = applied.filter(a => a.deltas?.[mid] > 0);
        const total = gains.reduce((t, a) => t + a.deltas[mid], 0);
        if (!total) continue;
        const keep = Math.max(0, total - mm.cooled) / total;
        for (const a of gains) { a.deltas[mid] = round1(a.deltas[mid] * keep); a.cooled = true; }
    }

    const state = makeState(rb, values, before);
    state.quiet = Object.fromEntries(rb.meters.filter(m => m.fade).map(m => [m.id, meters[m.id].quiet]));
    // Cooldowns: running ones count down; this turn's events start new ones (the later end wins).
    const cool = {};
    for (const m of rb.meters) { const c = before.cool?.[m.id]; if (c?.left > 1) cool[m.id] = { left: c.left - 1, cap: c.cap }; }
    const started = {};
    for (const a of applied) {
        if (a.cancelled) continue;
        for (const [mid, c] of Object.entries(rb.events[a.type]?.cooldown || {})) {
            if (!meters[mid] || !(c.turns >= 1)) continue;
            const cur = cool[mid];
            if (!cur || c.turns > cur.left || (c.turns === cur.left && c.cap < cur.cap)) { cool[mid] = { left: c.turns, cap: c.cap }; started[mid] = cool[mid]; }
        }
    }
    state.cool = cool;
    for (const m of rb.meters) meters[m.id].level = state.levels[m.id];
    const fades = Object.fromEntries(Object.entries(meters).filter(([, x]) => x.faded).map(([id, x]) => [id, x.faded]));
    const cooled = Object.fromEntries(Object.entries(meters).filter(([, x]) => x.cooled).map(([id, x]) => [id, { blocked: x.cooled, left: x.coolLeft - 1 }]));
    return { state, applied, meters, fades, cooled, cooling: started };
}

/**
 * Applies the judge's revisions of the previous turn to that turn's events.
 * Each revision: { index, action: 'cancel' | 'rerate', severity?, reason? }.
 */
export function reviseEvents(events, revisions) {
    const out = (events || []).map(e => ({ ...e }));
    for (const r of revisions || []) {
        const e = out[r.index];
        if (!e || e.cancelled) continue;
        if (r.action === 'cancel') { e.cancelled = true; e.revisedReason = r.reason || ''; }
        else if (r.action === 'rerate' && SEVERITIES.includes(r.severity) && r.severity !== e.severity) {
            e.originalSeverity = e.originalSeverity || e.severity;
            e.severity = r.severity;
            e.revisedReason = r.reason || '';
        }
    }
    return out;
}

// ---------- journal (recent major events) ----------

export function isMajor(rb, ev) {
    const from = rb.events[ev.type]?.journalFrom;
    return !!from && !ev.cancelled && sevRank(ev.severity) >= sevRank(from);
}

/**
 * Journal after a turn: earlier entries plus this turn's major events, newest last, at most 20.
 * An event that is still in the note's recent window isn't logged again (so a scene that carries on
 * over several turns is one entry, from when it started), unless it comes back at a higher severity,
 * which replaces the earlier entry.
 */
export function nextJournal(rb, journal, turn, applied) {
    const window = rb.limits?.recentTurns ?? 8;
    let out = [...(journal || [])];
    applied.forEach((a, i) => {
        if (!isMajor(rb, a)) return;
        const entry = { turn, key: `${turn}:${i}`, type: a.type, severity: a.severity, reason: a.reason || '' };
        const same = out.findIndex(j => j.type === a.type && turn - j.turn < window);
        if (same >= 0) {
            if (sevRank(a.severity) <= sevRank(out[same].severity)) return;
            out.splice(same, 1);
        }
        out.push(entry);
    });
    return out.slice(-20);
}

/** Journal with one turn's entries rebuilt after a revision. */
export function reviseJournal(rb, journal, turn, revisedEvents) {
    const kept = (journal || []).filter(j => j.turn !== turn);
    return nextJournal(rb, kept, turn, revisedEvents).sort((a, b) => a.turn - b.turn);
}

// ---------- ledger (recent money movements) ----------

/**
 * Ledger after a turn: earlier movements plus this turn's, newest last, at most 10. It lists every
 * change by an event to a meter that some event fills from the story, so the judge can see what
 * has already been counted. An event whose amount is unknown isn't a movement yet.
 */
export function nextLedger(rb, ledger, turn, applied) {
    const tracked = new Set(Object.values(rb.events).filter(e => e.amount).map(e => e.amount.meter));
    const out = [...(ledger || [])];
    applied.forEach((a, i) => {
        if (a.cancelled) return;
        for (const [mid, d] of Object.entries(a.nominal || {})) {
            if (tracked.has(mid) && d) out.push({ turn, key: `${turn}:${i}`, meter: mid, amount: d, reason: a.reason || a.type });
        }
    });
    return out.slice(-10);
}

/** Ledger with one turn's movements rebuilt after a revision. `revised` are that turn's applied events. */
export function reviseLedger(rb, ledger, turn, revised) {
    return nextLedger(rb, (ledger || []).filter(l => l.turn !== turn), turn, revised);
}

// ---------- the note for the main model ----------

/**
 * Builds the note sent to the main model. Levels that match the starting point send nothing,
 * because the character card already describes them (except transient meters, which always
 * describe their current level). Levels with an empty instruction send nothing. Returns '' when
 * there is nothing to say.
 * Counters are always listed, with their number. The user's own meters go in a section of their own,
 * under `opts.userHeader`.
 * Keeps {{char}} and {{user}} as macros; SillyTavern substitutes them.
 */
export function composeNote(rb, state, start, journal, turn, opts = {}) {
    const charLines = [], userLines = [], recentLines = [];
    for (const m of rb.meters) {
        const lines = isUserMeter(m) ? userLines : charLines;
        if (m.gate && !state.unlocked[m.id]) continue;
        if (m.displayOnly) continue; // shown in the extension, never sent to the main model
        const level = state.levels[m.id];
        if (isCounter(m)) {
            const says = m.levels.find(l => l.name === level)?.instruction;
            lines.push(`- ${m.label}: ${counterText(m, state.values[m.id])}${level ? ` (${level})` : ''}${says ? `: ${says}` : ''}`);
            continue;
        }
        const startLevel = start?.levels?.[m.id];
        // A fast (transient) meter is a state of the moment: the card's opening scene doesn't cover
        // it later on, so it's always described. Slow meters only when they've moved from the start.
        if (!m.transient && startLevel && level === startLevel) continue;
        const lv = m.levels.find(l => l.name === level);
        if (!lv?.instruction) continue;
        const num = opts.includeNumbers ? ` ${fmtValue(m, state.values[m.id])}` : '';
        const from = !m.transient && startLevel && startLevel !== level ? `began ${startLevel}, now ${level}${num}` : `${level}${num}`;
        lines.push(`- ${m.label} (${from}): ${lv.instruction}`);
    }
    const recent = (journal || []).filter(j => turn - j.turn < rb.limits.recentTurns);
    for (const j of recent) {
        const ago = turn - j.turn;
        const when = ago <= 0 ? 'this turn' : ago === 1 ? '1 turn ago' : `${ago} turns ago`;
        recentLines.push(`- Recent (${when}): ${j.reason || j.type}. {{char}} is still affected by it.`);
    }
    const out = [];
    if (charLines.length || recentLines.length) out.push(opts.header || '', ...charLines);
    if (userLines.length) out.push(opts.userHeader || '', ...userLines);
    return [...out, ...recentLines].filter(Boolean).join('\n');
}

/** A counter's amount in words: "1,250", or "45 of 100" when the meter shows its maximum. */
export function counterText(meter, v, sep = ' of ') {
    const f = (n) => Math.round(n).toLocaleString('en-US').replace('-', '−');
    return meter.showMax ? `${f(v)}${sep}${f(meter.max)}` : f(v);
}

/** A meter value for display: whole numbers by default; `decimals: 1` keeps one decimal when there is one. */
export function fmtValue(meter, v, { decimals = 0 } = {}) {
    if (isCounter(meter)) return counterText({ ...meter, showMax: false }, v);
    const f = 10 ** decimals;
    const r = Math.round(v * f) / f;
    return meter.min < 0 && r > 0 ? `+${r}` : String(r).replace('-', '−');
}

export function statusLine(rb, state) {
    const m = rb.meters.find(x => x.id === rb.statusMeter) || rb.meters.find(x => !isCounter(x)) || rb.meters[0];
    const lv = m?.levels.find(l => l.name === state.levels[m.id]);
    return lv?.status || '';
}

// ---------- parsing the judge's answer ----------

/** Pulls the first JSON object out of a model reply (tolerates code fences and chatter). */
export function extractJson(text) {
    if (text && typeof text === 'object') return text;
    const s = String(text || '').replace(/```(?:json)?/gi, '');
    const start = s.indexOf('{');
    if (start === -1) throw new Error('No JSON object in the reply.');
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
        const c = s[i];
        if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return JSON.parse(s.slice(start, i + 1));
    }
    throw new Error('The JSON object in the reply is incomplete.');
}

/**
 * The amount the judge read for an event, if it can be used: a whole number above 0, up to the
 * event's maximum. Anything else is kept as `badAmount`, for the trace and the chip.
 */
function readAmount(def, raw) {
    if (!def.amount || raw === undefined || raw === null || raw === '') return {};
    const n = typeof raw === 'string' && /^\d[\d,]*$/.test(raw.trim()) ? Number(raw.replaceAll(',', '')) : raw;
    if (Number.isInteger(n) && n > 0 && n <= def.amount.max) return { amount: n };
    return n === 0 ? {} : { badAmount: String(raw).slice(0, 30) };
}

/** Keeps only well-formed events and revisions. */
export function cleanVerdict(rb, raw, prevEventCount = 0) {
    const events = (Array.isArray(raw?.events) ? raw.events : [])
        .filter(e => e && rb.events[e.type] && SEVERITIES.includes(e.severity))
        .map(e => ({ type: e.type, severity: e.severity, reason: String(e.reason || '').slice(0, 120), ...readAmount(rb.events[e.type], e.amount) }));
    const revise = (Array.isArray(raw?.revise) ? raw.revise : [])
        .filter(r => r && Number.isInteger(Number(r.index)) && Number(r.index) >= 0 && Number(r.index) < prevEventCount
            && (r.action === 'cancel' || (r.action === 'rerate' && SEVERITIES.includes(r.severity))))
        .map(r => ({ index: Number(r.index), action: r.action, severity: r.severity, reason: String(r.reason || '').slice(0, 120) }));
    return { events, revise };
}

/** Keeps assessment values in range. Counters aren't assessed, so they're left out. */
export function cleanAssessment(rb, raw) {
    const out = {};
    const src = raw?.meters || raw || {};
    for (const m of rb.meters) {
        if (isCounter(m)) continue;
        const r = src[m.id];
        const v = Number(typeof r === 'object' ? r?.value : r);
        out[m.id] = {
            value: Number.isFinite(v) ? clamp(Math.round(v), m.min, m.max) : m.start,
            reason: typeof r === 'object' ? String(r?.reason || '').slice(0, 200) : '',
        };
    }
    return out;
}
