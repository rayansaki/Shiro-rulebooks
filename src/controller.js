// Judging turns, the note for the main model, and the starting point.
import { applyTurn, reviseEvents, nextJournal, reviseJournal, composeNote, normalizeState, makeState, isCounter, hasAmounts, nextLedger, reviseLedger } from './engine.js';
import {
    ctx, settings, chatMeta, setChatMeta, chatRulebook, judgeMode, isActive, isReply, isStoryReply, isPendingSwipe,
    getSnap, writeSnap, clearSnap, findSnapBefore, lastReplyBefore, startState, stateAt, snapMatches,
} from './state.js';
import { buildJudgeMessages, judge, assess, assessProfileId, profileLabel } from './judge.js';

const INJECT_KEY = 'shuri_rulebook';
const IN_CHAT = 1;
const ROLE_USER = 1;

/** UI listens to this: 'change' (anything to redraw) and 'assessed' (values to confirm). */
export const bus = new EventTarget();
const emit = (type, detail = {}) => bus.dispatchEvent(new CustomEvent(type, { detail }));

export const status = {
    pending: new Set(),   // message indexes being judged
    errors: new Map(),    // message index -> error text
    assessing: false,
    assessError: '',
    lastTrace: null,
};

let currentGenType = null;
let job = null;           // { index, controller, promise }

// ---------- the note ----------

function injectionFilter() {
    return isActive() && !['quiet', 'impersonate', 'continue'].includes(currentGenType);
}

/** The note for the state at `upto` (exclusive). Returns '' when nothing needs saying. */
export function noteFor(upto = ctx().chat.length) {
    const rb = chatRulebook();
    if (!rb || !isActive()) return '';
    const at = stateAt(rb, upto);
    if (!at) return '';
    const s = settings().note;
    return composeNote(rb, at.state, startState(rb), at.snap?.journal || [], at.snap?.turn ?? 0, {
        header: s.header, userHeader: s.userHeader, includeNumbers: s.includeNumbers,
    });
}

/** Sets the note. With excludeLastReply, uses the state before the last reply (swipes, regenerate). */
export function updateInjection({ excludeLastReply = false } = {}) {
    const c = ctx();
    let upto = c.chat.length;
    if (excludeLastReply && isReply(c.chat[upto - 1])) upto -= 1;
    const note = noteFor(upto);
    c.setExtensionPrompt(INJECT_KEY, note, IN_CHAT, Number(settings().note.depth) || 0, false, ROLE_USER, injectionFilter);
    return note;
}

// ---------- generation hooks ----------

export async function onGenerationStarted(type, _params, dryRun) {
    currentGenType = type || 'normal';
    if (dryRun || ['quiet', 'impersonate'].includes(currentGenType)) return;
    // Let a judgement still running finish, so the note is up to date (at most 30 seconds).
    if (job && job.index !== ctx().chat.length - 1) {
        await Promise.race([job.promise, new Promise(r => setTimeout(r, 30000))]);
    }
    updateInjection({ excludeLastReply: ['swipe', 'regenerate', 'continue'].includes(currentGenType) });
}

export function onGenerationEnded() {
    currentGenType = null;
}

export function onMessageReceived(index, type) {
    if (['first_message', 'impersonate', 'quiet'].includes(type)) return;
    const msg = ctx().chat[index];
    if (!isReply(msg) || index === 0) return;
    // A new swipe starts with a copy of the previous swipe's data: drop its old snapshot.
    if (type !== 'continue' && getSnap(msg)) clearSnap(index);
    if (!isActive()) { emit('change', { index }); return; }
    scheduleJudge(index);
}

// ---------- judging ----------

const fingerprint = (msg) => `${msg?.swipe_id ?? 0}|${msg?.mes?.length ?? 0}|${String(msg?.mes || '').slice(0, 80)}`;

/** What differs between the reply as it was when judging started and as it is now, for the trace. */
function describeChange(before, msg, extra) {
    const out = { ...extra };
    const a = before.mes, b = String(msg?.mes ?? '');
    if (before.swipeId !== (msg?.swipe_id ?? 0)) out.swipe = `${before.swipeId} → ${msg?.swipe_id ?? 0}`;
    if (before.swipes !== (msg?.swipes?.length ?? 0)) out.swipeCount = `${before.swipes} → ${msg?.swipes?.length ?? 0}`;
    if (a !== b) {
        let i = 0;
        while (i < a.length && i < b.length && a[i] === b[i]) i++;
        let ea = a.length, eb = b.length;
        while (ea > i && eb > i && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
        out.length = `${a.length} → ${b.length}`;
        out.at = i;
        out.removed = a.slice(i, ea).slice(0, 300);
        out.added = b.slice(i, eb).slice(0, 300);
        out.context = a.slice(Math.max(0, i - 60), i);
    }
    return out;
}

export function scheduleJudge(index) {
    if (job) job.controller.abort();
    const controller = new AbortController();
    const entry = { index, controller, promise: null };
    entry.promise = judgeMessage(index, controller.signal).finally(() => {
        if (job === entry) job = null;
        emit('change', { index });
    });
    job = entry;
    return entry.promise;
}

/** Judges the reply at `index` and saves a snapshot on it. */
async function judgeMessage(index, signal) {
    const c = ctx();
    const rb = chatRulebook();
    const meta = chatMeta();
    const msg = c.chat[index];
    if (!rb || !meta || !isReply(msg) || isPendingSwipe(msg)) return;
    const chatId = c.getCurrentChatId();
    const fp = fingerprint(msg);
    const startedAs = { mes: String(msg.mes), swipeId: msg.swipe_id ?? 0, swipes: msg.swipes?.length ?? 0 };
    const mode = judgeMode();
    status.pending.add(index);
    status.errors.delete(index);
    emit('change', { index });

    const start = startState(rb);
    const prev = findSnapBefore(index);
    const prevMsg = prev ? c.chat[prev.index] : null;
    const prevEligible = !!prev && prev.index === lastReplyBefore(index);
    const base = prev ? normalizeState(rb, prev.snap.after, start) : stateAt(rb, index).state;
    const trace = { kind: 'judge', at: Date.now(), index, mode, model: profileLabel(settings().judge.profileId), attempts: [] };

    try {
        const messages = await buildJudgeMessages({ rb, index, mode, prev, base, prevEligible });
        trace.messages = messages;
        const { raw, verdict } = await judge({ rb, messages, prevEventCount: prevEligible ? prev.snap.events.length : 0, signal, log: trace.attempts });
        trace.raw = raw;
        trace.verdict = verdict;
        // Messages before this one may have been deleted meanwhile (e.g. /cut on a tool-call message),
        // which shifts indexes: find the reply and the previous judged reply again by identity.
        const now = c.chat.indexOf(msg);
        const prevNow = prevMsg ? c.chat.indexOf(prevMsg) : -1;
        if (c.getCurrentChatId() !== chatId || now < 0 || fingerprint(msg) !== fp || (prevMsg && prevNow < 0)) {
            trace.error = 'The reply changed while it was being judged, so the result was dropped.';
            trace.change = describeChange(startedAs, msg, {
                ...(c.getCurrentChatId() !== chatId ? { chat: 'a different chat was opened' } : {}),
                ...(now < 0 ? { reply: 'the reply is no longer in the chat' } : {}),
                ...(prevMsg && prevNow < 0 ? { previous: 'the previous judged reply was deleted' } : {}),
                ...(now >= 0 && now !== index ? { moved: `#${index} → #${now}` } : {}),
                seconds: Math.round((Date.now() - trace.at) / 1000),
            });
            console.warn('[Rulebook] Result dropped, the reply changed while judging', trace.change);
            return;
        }
        if (now !== index) { trace.index = now; trace.note = `Earlier messages were removed while judging; the reply moved from #${index} to #${now}.`; }
        if (prev) prev.index = prevNow;

        let mid = base;
        let journalBase = prev?.snap?.journal || [];
        let ledgerBase = prev?.snap?.ledger || [];
        let revise = null;
        if (prevEligible && verdict.revise.length) {
            const revised = reviseEvents(prev.snap.events, verdict.revise);
            const redone = applyTurn(rb, normalizeState(rb, prev.snap.before, start), revised);
            mid = redone.state;
            ledgerBase = reviseLedger(rb, ledgerBase, prev.snap.turn, redone.applied);
            journalBase = reviseJournal(rb, journalBase, prev.snap.turn, revised);
            revise = { index: prev.index, date: c.chat[prev.index]?.send_date ?? null, list: verdict.revise, events: revised };
        }
        const result = applyTurn(rb, mid, verdict.events);
        const turn = (prev?.snap?.turn ?? 0) + 1;
        const snap = {
            v: 1, rb: rb.id, epoch: meta.epoch, turn,
            before: mid, after: result.state, events: result.applied, revise, fades: result.fades, cooled: result.cooled, cooling: result.cooling,
            journal: nextJournal(rb, journalBase, turn, result.applied),
            ...(hasAmounts(rb) ? { ledger: nextLedger(rb, ledgerBase, turn, result.applied) } : {}),
            judged: { at: Date.now(), mode, model: trace.model },
        };
        writeSnap(now, snap);
        await c.saveChat();
        trace.math = result.meters;
        trace.revisedPrevious = revise;
    } catch (err) {
        if (signal?.aborted) { trace.error = 'Cancelled by a newer judgement.'; return; }
        console.error('[Rulebook] Judge failed', err);
        trace.error = err.message;
        trace.raw = trace.raw || err.raw;
        status.errors.set(index, err.message);
    } finally {
        status.pending.delete(index);
        if (!signal?.aborted) status.lastTrace = trace;
        updateInjection();
        emit('change', { index: trace.index ?? index });
    }
}

/** Re-judges the newest reply. */
export function rejudgeLatest() {
    const c = ctx();
    const i = lastReplyBefore(c.chat.length);
    if (i <= 0) return null;
    return scheduleJudge(i);
}

/**
 * Changes one event of the newest judged turn: a new severity, 'remove', 'type:<event>' or 'amount:<number>'.
 * Only the newest turn can be changed, because later turns build on it.
 */
export async function overrideEvent(index, eventIndex, action) {
    const rb = chatRulebook();
    const latest = findSnapBefore(ctx().chat.length);
    if (!rb || !latest || latest.index !== index) return;
    const snap = structuredClone(latest.snap);
    const ev = snap.events[eventIndex];
    if (!ev) return;
    if (action === 'remove') ev.cancelled = true;
    else if (String(action).startsWith('type:')) {
        const type = String(action).slice(5);
        if (!rb.events[type]) return;
        if (type !== ev.type) { ev.originalType = ev.originalType || ev.type; ev.type = type; }
        if (ev.originalType === ev.type) delete ev.originalType;
        ev.cancelled = false;
    } else if (String(action).startsWith('amount:')) {
        // Your own figure isn't held to the event's maximum, which is there to catch a misreading.
        const n = Number(String(action).slice(7));
        if (!Number.isInteger(n) || n < 0 || !rb.events[ev.type]?.amount) return;
        if (n) ev.amount = n; else delete ev.amount;
        delete ev.badAmount;
        ev.amountEdited = true;
        ev.cancelled = false;
    } else { ev.originalSeverity = ev.originalSeverity || ev.severity; ev.severity = action; ev.cancelled = false; }
    ev.userEdited = true;
    const result = applyTurn(rb, normalizeState(rb, snap.before, startState(rb)), snap.events);
    snap.after = result.state;
    snap.events = result.applied;
    snap.fades = result.fades;
    snap.cooled = result.cooled;
    snap.cooling = result.cooling;
    snap.journal = nextJournal(rb, (snap.journal || []).filter(j => j.turn !== snap.turn), snap.turn, result.applied);
    if (hasAmounts(rb)) snap.ledger = reviseLedger(rb, snap.ledger, snap.turn, result.applied);
    writeSnap(index, snap);
    await ctx().saveChat();
    updateInjection();
    emit('change', { index });
}

// ---------- attaching and the starting point ----------

export async function attach(rulebookId) {
    await setChatMeta({ rulebookId, enabled: true, epoch: Date.now(), start: null, context: null }, { now: true });
    emit('change');
    return runAssessment();
}

export async function detach() {
    if (job) job.controller.abort();
    await setChatMeta(null, { now: true });
    status.errors.clear();
    updateInjection();
    emit('change');
}

export async function setEnabled(on) {
    await setChatMeta({ enabled: !!on });
    updateInjection();
    emit('change');
}

export async function setContextMode(mode) {
    await setChatMeta({ context: mode });
    emit('change');
}

/**
 * Runs the starting-point assessment (card only, plus the story so far for a chat that has one).
 * Emits 'assessed' for confirmation, or applies the result straight away.
 */
export async function runAssessment() {
    const rb = chatRulebook();
    if (!rb) return;
    status.assessing = true;
    status.assessError = '';
    emit('change');
    const attempts = [];
    const model = profileLabel(assessProfileId());
    try {
        const r = withCounters(rb, await assess(rb, attempts));
        status.lastTrace = { kind: 'assessment', at: Date.now(), runs: r.runs, baseline: r.baseline, current: r.current, model, attempts };
        if (settings().assess.confirm) emit('assessed', { baseline: r.baseline, current: r.current });
        else await applyAssessment(r);
    } catch (err) {
        console.error('[Rulebook] Assessment failed', err);
        status.assessError = err.message;
        status.lastTrace = { kind: 'assessment', at: Date.now(), runs: err.runs, error: err.message, model, attempts };
    } finally {
        status.assessing = false;
        emit('change');
    }
}

/**
 * Adds the counters to an assessment, which doesn't rate them: they keep the amounts they already
 * have in this chat, or start at the rulebook's amount.
 */
function withCounters(rb, r) {
    const start = chatMeta()?.start?.values;
    const now = stateAt(rb)?.state.values;
    const baseline = { ...r.baseline }, current = r.current ? { ...r.current } : null;
    for (const m of rb.meters.filter(isCounter)) {
        const from = Number(start?.[m.id] ?? m.start);
        baseline[m.id] = { value: from, reason: '' };
        if (current) current[m.id] = { value: Number(now?.[m.id] ?? from), reason: '' };
    }
    return { ...r, baseline, current };
}

const splitValues = (rb, values) => {
    const vals = {}, reasons = {};
    for (const m of rb.meters) {
        const v = values?.[m.id];
        vals[m.id] = Number(typeof v === 'object' ? v?.value : v);
        if (!Number.isFinite(vals[m.id])) vals[m.id] = m.start;
        if (typeof v === 'object' && v?.reason) reasons[m.id] = v.reason;
    }
    return { vals, reasons };
};

/**
 * Applies an assessment: `baseline` (where the card puts the character) becomes the starting point
 * the note compares against; `current` (where the story has taken them, or null for a new chat)
 * becomes the current values — on the newest snapshot if there are judged turns, otherwise as the
 * chat's state at attach time.
 */
export async function applyAssessment({ baseline, current = null }) {
    const rb = chatRulebook();
    if (!rb) return;
    const b = splitValues(rb, baseline);
    const patch = { start: { values: b.vals, reasons: b.reasons, at: Date.now() } };
    const latest = findSnapBefore(ctx().chat.length);
    if (current) {
        const cur = splitValues(rb, current);
        if (latest) {
            const snap = structuredClone(latest.snap);
            snap.after = makeState(rb, cur.vals, normalizeState(rb, snap.after, makeState(rb, b.vals)));
            snap.manual = { at: Date.now(), reassessed: true };
            writeSnap(latest.index, snap);
            await ctx().saveChat();
        } else {
            patch.anchor = { values: cur.vals, reasons: cur.reasons, at: Date.now() };
        }
    } else if (!latest) {
        patch.anchor = null;
    }
    await setChatMeta(patch, { now: true });
    updateInjection();
    emit('change');
}

/**
 * Applies values from the starting-point dialog. Before any judged turn they become the
 * starting point; after, they adjust the newest snapshot (the starting point stays as it was).
 * values: { meterId: { value, reason } | number }
 */
export async function applyValues(values) {
    const rb = chatRulebook();
    if (!rb) return;
    const vals = {}, reasons = {};
    for (const m of rb.meters) {
        const v = values[m.id];
        vals[m.id] = Number(typeof v === 'object' ? v?.value : v);
        if (typeof v === 'object' && v?.reason) reasons[m.id] = v.reason;
    }
    const latest = findSnapBefore(ctx().chat.length);
    if (!chatMeta()?.start) {
        await setChatMeta({ start: { values: vals, reasons, at: Date.now() } }, { now: true });
    } else if (!latest) {
        await setChatMeta({ anchor: { values: vals, reasons, at: Date.now() } }, { now: true });
    } else {
        const snap = structuredClone(latest.snap);
        snap.after = makeState(rb, vals, normalizeState(rb, snap.after, startState(rb)));
        snap.manual = { at: Date.now() };
        writeSnap(latest.index, snap);
        await ctx().saveChat();
    }
    updateInjection();
    emit('change');
}

/** Values the starting-point dialog should open with: current values once turns exist. */
export function dialogValues() {
    const rb = chatRulebook();
    const meta = chatMeta();
    if (!rb) return null;
    const at = stateAt(rb);
    const out = {};
    for (const m of rb.meters) {
        const reason = at?.snap ? '' : (meta?.anchor?.reasons?.[m.id] || meta?.start?.reasons?.[m.id] || '');
        out[m.id] = { value: at ? at.state.values[m.id] : m.start, reason };
    }
    return { values: out, adjusting: !!at?.snap || !!meta?.anchor };
}

// ---------- read helpers for the UI ----------

/** What the chips under a message should show. */
export function chipModel(index) {
    const c = ctx();
    const msg = c.chat[index];
    if (!isStoryReply(msg) || index === 0 || !chatMeta()) return null;
    if (isPendingSwipe(msg) || status.pending.has(index)) return { kind: 'pending' };
    if (status.errors.has(index)) return { kind: 'error', text: status.errors.get(index) };
    const snap = getSnap(msg);
    if (snapMatches(snap)) {
        // A later turn may have revised this one.
        let revised = null;
        for (let i = index + 1; i < c.chat.length; i++) {
            const s = getSnap(c.chat[i]);
            if (snapMatches(s)) { if (s.revise?.index === index) revised = s.revise.events; break; }
        }
        const latest = findSnapBefore(c.chat.length);
        return { kind: 'judged', snap, revised, editable: latest?.index === index && !revised };
    }
    if (!isActive() && index === lastReplyBefore(c.chat.length)) return { kind: 'off' };
    return null;
}

export const currentGeneration = () => currentGenType;
export const isJudging = () => status.pending.size > 0;
