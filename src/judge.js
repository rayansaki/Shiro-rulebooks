// Builds the judge's and the assessor's prompts, calls the model and parses the answers.
import { SEVERITIES, extractJson, cleanVerdict, cleanAssessment, fmtValue, counterText, isCounter, isUserMeter, eventMeters, hasAmounts } from './engine.js';
import { ctx, settings, isStoryReply, currentCharacter } from './state.js';

const sub = (text) => ctx().substituteParams(String(text ?? ''));
const names = () => ({ char: ctx().name2 || 'the character', user: ctx().name1 || 'the user' });

// ---------- text cleaning ----------

/** Parses the settings' strip list: one /pattern/flags per line. Bad lines are skipped. */
function stripPatterns() {
    return String(settings().judge.strip || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
        const m = l.match(/^\/(.*)\/([a-z]*)$/s);
        try { return m ? new RegExp(m[1], m[2].includes('g') ? m[2] : m[2] + 'g') : null; } catch { return null; }
    }).filter(Boolean);
}

export function cleanText(text) {
    let t = String(text || '');
    for (const re of stripPatterns()) t = t.replace(re, '');
    return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const line = (msg) => `${msg.name}: ${cleanText(msg.mes)}`;

// ---------- background for the full judge and the assessor ----------

function sheet({ withGreeting = false } = {}) {
    const n = names();
    const f = ctx().getCharacterCardFields();
    const parts = [];
    if (f.description) parts.push(`Description:\n${f.description}`);
    if (f.personality) parts.push(`Personality:\n${f.personality}`);
    if (f.scenario) parts.push(`Scenario:\n${f.scenario}`);
    if (withGreeting) {
        // The card's own greeting, not the chat's first message: an imported or continued chat
        // can start in the middle of the story.
        const greeting = sub(currentCharacter()?.first_mes || currentCharacter()?.data?.first_mes || '');
        if (greeting.trim()) parts.push(`Opening message:\n${cleanText(greeting)}`);
    }
    const persona = f.persona ? `${n.user}'s persona:\n${f.persona}` : '';
    return { sheet: parts.join('\n\n'), persona };
}

async function lorebookText(mode) {
    if (mode === 'none') return '';
    try {
        const wi = await import('../../../../world-info.js');
        if (mode === 'constant') {
            // getSortedEntries puts the highest order first (for budget priority); the prompt
            // SillyTavern builds runs lowest order first, so dated summaries read oldest to newest.
            const entries = (await wi.getSortedEntries()).map((e, i) => ({ e, i }))
                .sort((a, b) => (Number(a.e.order) || 0) - (Number(b.e.order) || 0) || b.i - a.i)
                .map(x => x.e);
            const seen = new Set();
            return entries
                .filter(e => e.constant && !e.disable && e.content)
                .map(e => sub(e.content).trim())
                .filter(t => t && !seen.has(t) && seen.add(t))
                .join('\n\n');
        }
        const c = ctx();
        const chatForWI = c.chat.filter(m => !m.is_system).map(m => `${m.name}: ${m.mes}`).reverse();
        const f = c.getCharacterCardFields();
        const res = await wi.getWorldInfoPrompt(chatForWI, c.maxContext, true, {
            trigger: 'normal', personaDescription: f.persona, characterDescription: f.description,
            characterPersonality: f.personality, characterDepthPrompt: f.charDepthPrompt, scenario: f.scenario, creatorNotes: f.creatorNotes,
        });
        const depth = (res.worldInfoDepth || []).flatMap(d => d.entries || []);
        return [res.worldInfoBefore, res.worldInfoAfter, ...depth].map(t => String(t || '').trim()).filter(Boolean).join('\n\n');
    } catch (err) {
        console.warn('[Rulebook] Could not read lorebook entries', err);
        return '';
    }
}

/** True for a message that is only an out-of-character note, like "[OOC: ...]" or "(OOC: ...)". */
const isOocOnly = (text) => /^[\[(]\s*ooc\s*[:\-][\s\S]*[\])]$/i.test(text.trim()) || /^ooc\s*:/i.test(text.trim());

/** Visible messages before `index` (exclusive), newest last, at most `limit`. Empty and OOC-only messages are left out. */
function history(index, limit) {
    const msgs = ctx().chat.slice(0, Math.max(0, index)).filter(m => {
        if (m.is_system || typeof m.mes !== 'string') return false;
        const t = cleanText(m.mes);
        return t && !isOocOnly(t);
    });
    return msgs.slice(-limit).map(line).join('\n\n');
}

// ---------- the judge ----------

function stateText(rb, state, journal, turn) {
    const row = (m) => {
        if (m.gate && !state.unlocked[m.id]) return `${m.label}: locked (opens when ${rb.meters.find(x => x.id === m.gate.meter)?.label || m.gate.meter} reaches ${m.gate.min})`;
        return `${m.label}${m.description ? ` (${sub(m.description)})` : ''}: ${isCounter(m)
            ? `${counterText(m, state.values[m.id])}${state.levels[m.id] ? ` (${state.levels[m.id]})` : ''}`
            : `${state.levels[m.id]} (${fmtValue(m, state.values[m.id])})`}`;
    };
    const own = rb.meters.filter(isUserMeter);
    const levels = `${rb.meters.filter(m => !isUserMeter(m)).map(row).join('\n') || '- None.'}${own.length ? `\n\n${names().user}'s stats:\n${own.map(row).join('\n')}` : ''}`;
    const recent = (journal || []).slice(-6).map(j => `- Turn ${j.turn} (${j.severity}): ${j.reason || j.type}`).join('\n');
    return `Current levels, ${turn ? `after turn ${turn}` : 'at the start'}:\n${levels}\n\nRecent major events:\n${recent || '- None yet.'}`;
}

function ledgerText(rb, ledger, turn) {
    return (ledger || []).map(l => {
        const m = rb.meters.find(x => x.id === l.meter);
        const ago = turn - l.turn;
        return `- ${ago === 1 ? '1 turn ago' : `${ago} turns ago`}: ${m?.label || l.meter} ${l.amount > 0 ? '+' : '−'}${Math.abs(l.amount).toLocaleString('en-US')}, ${l.reason}`;
    }).join('\n') || '- None yet.';
}

function systemPrompt(rb) {
    const n = names();
    // Only a rulebook with counters or meters of the user's own gets the extra marks and rules below.
    const meter = (id) => rb.meters.find(m => m.id === id);
    const changes = (k, test) => eventMeters(rb, k).some(id => test(meter(id)));
    const events = Object.entries(rb.events).map(([k, e]) => `- ${k}${e.always || changes(k, isCounter) ? ' (always counts, even when expected)' : ''}${changes(k, isUserMeter) ? ` (${n.user}'s stats)` : ''}${e.amount ? ' (needs an amount)' : ''}: ${sub(e.description)}`).join('\n');
    const userRules = rb.meters.some(isUserMeter) ? `
- Events marked "${n.user}'s stats" are facts about ${n.user}, not about the relationship. Score them whether or not ${n.char} notices, and rate them by how much they affect ${n.user}, following the event's description.
- For those events, what ${n.user} chooses to do (spending, giving, using something, resting) still counts only when ${n.user}'s own message does it. What happens to ${n.user} (being hurt, healed, paid or robbed by someone or something else) counts from either message, ${n.char}'s reply included.` : '';
    const amounts = hasAmounts(rb);
    const amountRules = amounts ? `
- Events marked "needs an amount": also give "amount", copied in digits from a figure actually written in the latest exchange. Never estimate, work out or guess one: if no figure is written there, report the event without an amount.
- Report those events only when the money or goods actually change hands in the latest exchange. Naming a price, haggling, offering, agreeing or promising to pay is not a payment.
- Everything under recent transactions has already been counted. Never report the same transaction again, even when the latest exchange mentions it, confirms it or finishes the deal. A separate, new payment does count, even for the same amount.` : '';
    return `You are the referee for an ongoing roleplay between ${n.char} (the character) and ${n.user} (the user). You never write story text. You read the latest exchange and report which of the listed events happened in it, from ${n.char}'s point of view.

Rules:
- Score only the LATEST EXCHANGE. Everything before it is background: never score it again, even when it is mentioned or remembered.
- Only count what ${n.char} sees, hears or finds out. ${n.user}'s private thoughts and inner narration are never evidence. A lie ${n.char} hasn't discovered doesn't count until ${n.char} discovers it.
- ${n.user}'s own message is the only evidence of what ${n.user} chose to do. When ${n.char}'s reply describes ${n.user} acting, speaking or touching in a way ${n.user}'s message didn't, it's the narrator's invention: never score it as ${n.user}'s choice.
- Behaviour that fits ${n.char}'s current levels is expected, not an event. Score what ${n.user} chooses to do, and ${n.char} acting against or beyond ${n.char}'s current levels. Exception: events marked "always counts" are scored whenever they happen, whoever starts them.
- Judge severity by how much it matters in this relationship, using the current state and recent events.
- Check who acts. Each event's description says whether it's something ${n.user} does or something ${n.char} does: pick the event that matches who actually did it in the exchange.
- Several events can happen in one exchange. List only events that actually happened in the latest exchange: never list an event to say it didn't happen, doesn't apply or doesn't count. If nothing on the list happened, return an empty list.
- Keep each reason under 8 words: a plain description of what happened.
- You also get the previous turn's verdict. If the latest exchange changes what the previous turn meant (for example ${n.user} refused, undid or reversed it), cancel or re-rate those events by their index. Only revise when the meaning clearly changed.${userRules}${amountRules}

Severity:
- trivial: barely matters; ${n.char} would forget it by tomorrow.
- minor: noticeable; ${n.char} would remember it for a few days.
- serious: changes how ${n.char} sees ${n.user} for a while.
- severe: a turning point ${n.char} won't get past easily.

Events:
${events}

Reply with JSON only, in this shape:
{"events": [{"type": "<event>", "severity": "<${SEVERITIES.join('|')}>", "reason": "<under 8 words>"${amounts ? ', "amount": <whole number, only for events that need an amount>' : ''}}], "revise": [{"index": <number>, "action": "cancel|rerate", "severity": "<new severity, for rerate>", "reason": "<under 8 words>"}]}`;
}

/**
 * Builds the judge's messages for the reply at `index`.
 * prev: { index, snap } of the previous judged turn, or null. base: the state before this turn.
 */
export async function buildJudgeMessages({ rb, index, mode, prev, base, prevEligible }) {
    const c = ctx();
    const n = names();
    const s = settings().judge;
    const prevReplyIdx = (() => { for (let i = index - 1; i >= 0; i--) if (isStoryReply(c.chat[i])) return i; return -1; })();
    const userMsgs = c.chat.slice(prevReplyIdx + 1, index).filter(m => m.is_user && !m.is_system);

    const blocks = [];
    if (mode === 'full') {
        const bg = [];
        if (s.includeCard) {
            const { sheet: sh, persona } = sheet();
            if (sh) bg.push(`${n.char}'s character sheet. It describes where ${n.char} started, not where ${n.char} is now:\n${sh}`);
            if (persona) bg.push(persona);
        }
        const lore = await lorebookText(s.lorebook);
        if (lore) bg.push(`Lorebook entries:\n${lore}`);
        if (s.includeHistory) {
            const h = history(prevReplyIdx >= 0 ? prevReplyIdx : index, Number(s.historyLimit) || 60);
            if (h) bg.push(`Earlier messages:\n${h}`);
        }
        if (bg.length) blocks.push(`<background note="never score this">\n${bg.join('\n\n')}\n</background>`);
    }
    blocks.push(`<current_state>\n${stateText(rb, base, prev?.snap?.journal, prev?.snap?.turn ?? 0)}\n</current_state>`);

    const pv = prevEligible && prev?.snap?.events?.length
        ? prev.snap.events.map((e, i) => `${i}. ${e.type} (${e.severity})${e.cancelled ? ' [already cancelled]' : ''}: ${e.reason || ''}`).join('\n')
        : 'None to revise.';
    blocks.push(`<previous_verdict>\n${pv}\n</previous_verdict>`);

    if (hasAmounts(rb)) blocks.push(`<recent_transactions note="already counted, never count these again">\n${ledgerText(rb, prev?.snap?.ledger, (prev?.snap?.turn ?? 0) + 1)}\n</recent_transactions>`);

    if (prevReplyIdx >= 0) blocks.push(`<previous_reply note="already scored as the previous turn">\n${line(c.chat[prevReplyIdx])}\n</previous_reply>`);
    const latest = [...userMsgs.map(line), line(c.chat[index])].join('\n\n');
    blocks.push(`<latest_exchange note="score only this">\n${latest}\n</latest_exchange>`);
    blocks.push('Score only the latest exchange. Reply with JSON only.');

    return [
        { role: 'system', content: systemPrompt(rb) },
        { role: 'user', content: blocks.join('\n\n') },
    ];
}

// ---------- the assessor ----------

/** True when the chat has more than the greeting: then the assessment also reads the story. */
export function hasStory() {
    return ctx().chat.some(m => m.is_user && !m.is_system);
}

/** The meters the assessment rates: counters start at an amount set in the rulebook or by the user. */
const rated = (rb) => rb.meters.filter(m => !isCounter(m));

function meterList(rb) {
    return rated(rb).map(m => {
        const head = `- ${m.id} (${m.label}, ${m.min} to ${m.max}${isUserMeter(m) ? `; about ${names().user}, not ${names().char}` : ''})${m.description ? `: ${sub(m.description)}` : ''}`;
        const lv = m.levels.map(l => `  - ${l.name}, from ${fmtValue(m, l.from)}${l.instruction ? `: ${sub(l.instruction)}` : ''}`).join('\n');
        return `${head}\n  Levels:\n${lv}`;
    }).join('\n');
}

const jsonShape = (rb) => `{"meters": {${rated(rb).map(m => `"${m.id}": {"reason": "<15 words>", "value": <number>}`).join(', ')}}}`;

/**
 * Messages for one assessment run.
 * Without `baseline`: the card-only run (sheet, greeting and persona) — where the card puts the character.
 * With `baseline`: the story run (also lorebook entries and visible messages) — where things stand now,
 * compared with the baseline, so only real changes in the story move a value.
 */
export async function buildAssessMessages(rb, baseline = null) {
    const n = names();
    const s = settings();
    const intro = `Rate how things already stand between ${n.char} and ${n.user}: what is established between them, not who ${n.char} is in general. ${n.char}'s personality, wishes and plans, and anything ${n.char} attempts in the opening scene, show where things may go; they don't count until they have actually happened between them. Feelings and habits the sheet says already exist do count. Someone vicious to everyone else can still be kind toward ${n.user}.`;
    const anchors = `Use the level descriptions as anchors: pick the level that matches how things stand, then place the number toward the less extreme end of that level unless the sheet clearly puts it further out. Leave room for the story to move things. A meter's description, where given, says what it measures and what it ignores. A reason that describes what ${n.char} wants, intends or plans means the value is too far out: rate what has actually happened.`;
    const system = baseline
        ? `You update a roleplay rulebook's meters. You get ${n.char}'s character sheet, where the meters stood at the start (as the sheet describes ${n.char}), and the story so far. Work out where ${n.char} stands toward ${n.user} now, at the end of the story so far. ${intro} Use the starting values as the reference point and rate where things stand now on the same scale. Leave a meter where it started if the story hasn't touched it, but don't hold back a change the story supports: a long story can move a meter a long way.

Meters:
${meterList(rb)}

${anchors}

For each meter give a reason of at most 15 words, based on what happened in the story, then a whole number within its range.
Reply with JSON only, in this shape:
${jsonShape(rb)}`
        : `You set the starting point for a roleplay rulebook. Read the character sheet and work out where ${n.char} stands toward ${n.user} at the start of the story, as the sheet describes it, on each meter below. ${intro} If the sheet doesn't mention a meter directly, infer it from the relationship that is established: a long, happy marriage implies trust even if the sheet never says the word. Only when they have no history at all in that area (they have just met, or have never been intimate) start it at the level that fits two people with no history there: the middle of a two-sided meter, the low end of a one-sided one. Don't fill the gap with personality or plans.

Meters:
${meterList(rb)}

${anchors}

For each meter give a reason of at most 15 words, based on the sheet, then a whole number within its range.
Reply with JSON only, in this shape:
${jsonShape(rb)}`;

    const { sheet: sh, persona } = sheet({ withGreeting: true });
    const parts = [`${n.char}'s character sheet:\n${sh || '(empty)'}`];
    if (persona) parts.push(persona);
    if (baseline) {
        const lore = await lorebookText(s.judge.lorebook);
        if (lore) parts.push(`Lorebook entries:\n${lore}`);
        parts.push(`Where the meters stood at the start, as the sheet describes ${n.char}:\n${rated(rb).map(m => `- ${m.id}: ${baseline[m.id]?.value ?? m.start}${baseline[m.id]?.reason ? ` (${baseline[m.id].reason})` : ''}`).join('\n')}`);
        parts.push(`The story so far:\n${history(ctx().chat.length, Number(s.judge.historyLimit) || 60)}`);
    }
    return [
        { role: 'system', content: system },
        { role: 'user', content: `${parts.join('\n\n')}\n\nReply with JSON only.` },
    ];
}

// ---------- calling the model ----------

export function profiles() {
    try { return ctx().ConnectionManagerRequestService.getSupportedProfiles() || []; } catch { return []; }
}

export function profileLabel(id) {
    const p = profiles().find(x => x.id === id);
    return p ? `${p.model || p.name}` : '';
}

function isChatCompletion(profileId) {
    try {
        const svc = ctx().ConnectionManagerRequestService;
        return svc.validateProfile(svc.getProfile(profileId)).selected === 'openai';
    } catch { return false; }
}

const EFFORT = { off: 'none', minimal: 'minimal', low: 'low' };
const DEFAULT_MAX_TOKENS = 5000;

/**
 * Sends messages through a connection profile, using only its API, model and key.
 * Each attempt is added to `log` (for the trace).
 */
export async function callModel(profileId, messages, { maxTokens, temperature, reasoning, signal, log = [], note } = {}) {
    if (!profileId) throw new Error('Choose a judge model in the Rulebook settings.');
    const svc = ctx().ConnectionManagerRequestService;
    if (!svc) throw new Error('The Connection Manager extension is needed for the judge.');
    const prompt = svc.constructPrompt(messages, profileId);
    const max = Number(maxTokens) || DEFAULT_MAX_TOKENS;
    const payload = { temperature: Number(temperature ?? 0.2) };
    if (isChatCompletion(profileId) && EFFORT[reasoning]) Object.assign(payload, { reasoning_effort: EFFORT[reasoning], include_reasoning: false });
    const opts = { stream: false, extractData: true, includePreset: false, includeInstruct: true, signal };
    const send = async (p, note) => {
        const entry = { at: Date.now(), reasoning: p.reasoning_effort || 'model default', maxTokens: max, note };
        log.push(entry);
        try {
            const res = await svc.sendRequest(profileId, prompt, max, opts, p);
            const text = typeof res === 'string' ? res : String(res?.content ?? '');
            entry.chars = text.length;
            return text;
        } catch (err) {
            entry.error = errText(err);
            throw err;
        }
    };
    try {
        return await send(payload, note);
    } catch (err) {
        if (signal?.aborted) throw err;
        // When the provider rejects the reasoning setting (or just says "Bad Request", which is all
        // SillyTavern passes on), try once without it. Refused requests aren't billed.
        if (payload.reasoning_effort && /reason|effort|thinking|bad request/i.test(errText(err))) {
            const { reasoning_effort: _r, include_reasoning: _i, ...rest } = payload;
            try {
                return await send(rest, `Retried without the reasoning setting ("${payload.reasoning_effort}") after the first call was refused.`);
            } catch (err2) {
                throw explainRefusal(err2);
            }
        }
        throw explainRefusal(err);
    }
}

const errText = (err) => err?.cause?.message || err?.message || String(err);

/** SillyTavern only passes on "Bad Request"; the provider's reason is in its server log. */
function explainRefusal(err) {
    if (!/^bad request$/i.test(errText(err).trim())) return err;
    return new Error('Bad Request: the provider refused the request. SillyTavern only passes on that label; the reason is in SillyTavern\'s server log (search it for "Chat completion request error"). Common causes: a setting the model or provider doesn\'t accept, or a provider-side content filter on the prompt.');
}

const CUT_OFF = 'The answer was cut off before the JSON ended, probably because the model reasoned despite the Reasoning setting (thinking counts towards the limit). Raise Max tokens in the Rulebook settings, or use a model or provider that honours "Off".';

/**
 * Calls the model and parses JSON. A malformed answer is retried once with a nudge
 * (if `retry`); a cut-off answer isn't, because it would be cut off again.
 */
async function callForJson(profileId, messages, opts, retry) {
    let raw = await callModel(profileId, messages, opts);
    try {
        return { raw, json: extractJson(raw) };
    } catch (err) {
        if (err.message.includes('incomplete')) throw Object.assign(new Error(CUT_OFF), { raw });
        if (!retry) throw Object.assign(new Error(`The answer wasn't valid JSON: ${err.message}`), { raw });
        const again = [...messages, { role: 'assistant', content: raw }, { role: 'user', content: 'That was not valid JSON. Reply with the JSON object only, nothing else.' }];
        raw = await callModel(profileId, again, { ...opts, note: 'Retry after an answer that wasn\'t valid JSON.' });
        try {
            return { raw, json: extractJson(raw) };
        } catch (err2) {
            if (err2.message.includes('incomplete')) throw Object.assign(new Error(CUT_OFF), { raw });
            throw Object.assign(new Error(`The answer wasn't valid JSON, twice: ${err2.message}`), { raw });
        }
    }
}

export async function judge({ rb, messages, prevEventCount, signal, log = [] }) {
    const s = settings().judge;
    try {
        const { raw, json } = await callForJson(s.profileId, messages, { maxTokens: s.maxTokens, temperature: s.temperature, reasoning: s.reasoning, signal, log }, s.retry);
        return { raw, verdict: cleanVerdict(rb, json, prevEventCount) };
    } catch (err) {
        throw Object.assign(new Error(errText(err)), { raw: err.raw });
    }
}

/**
 * The starting-point assessment. Returns { baseline, current, runs }: `current` is null for a new chat
 * (or when reading the story is switched off); then the baseline is also where the chat starts.
 */
/** The model for an assessment of this chat: one model does both runs. */
export function assessProfileId() {
    const s = settings();
    const story = s.assess.readHistory && hasStory();
    return (story && s.assess.storyProfileId) || s.assess.profileId || s.judge.profileId;
}

export async function assess(rb, log = []) {
    if (!rated(rb).length) return { baseline: {}, current: null, runs: [] }; // only counters: nothing to rate
    const s = settings();
    const profileId = assessProfileId();
    const opts = { maxTokens: s.judge.maxTokens, temperature: 0.3, reasoning: s.judge.reasoning, log };
    const runs = [];
    const run = async (label, messages) => {
        const entry = { label, messages };
        runs.push(entry);
        try {
            const { raw, json } = await callForJson(profileId, messages, opts, s.judge.retry);
            entry.raw = raw;
            return cleanAssessment(rb, json);
        } catch (err) {
            entry.raw = err.raw;
            throw Object.assign(new Error(`${label}: ${errText(err)}`), { runs });
        }
    };
    const baseline = await run('Card only', await buildAssessMessages(rb));
    let current = null;
    if (s.assess.readHistory && hasStory()) current = await run('Story so far', await buildAssessMessages(rb, baseline));
    return { baseline, current, runs };
}

export const characterName = () => currentCharacter()?.name || names().char;
