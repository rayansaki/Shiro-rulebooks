// A pretend SillyTavern in jsdom: just enough for the whole extension to start, judge turns through
// a scripted "model" and draw its windows. Used by smoke.test.mjs and scenario.mjs.
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');

/**
 * Starts the extension from `root` with one rulebook in the library.
 * `answers` is the queue of model answers: objects are sent back as JSON, one per call.
 */
export async function boot({ root = ROOT, rulebook, chat, answers = [], assign = false }) {
    const dom = new JSDOM(`<!doctype html><body><div id="chat"></div><div id="extensionsMenu"></div><div id="extensions_settings2"></div></body>`, { url: 'http://localhost/', pretendToBeVisual: true });
    const { window } = dom;
    for (const k of ['window', 'document', 'HTMLElement', 'Event', 'CustomEvent', 'EventTarget', 'MouseEvent', 'localStorage', 'getComputedStyle']) {
        Object.defineProperty(globalThis, k, { value: k === 'window' ? window : window[k], configurable: true, writable: true });
    }
    globalThis.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`) };
    const toasts = [];
    globalThis.toastr = { error: (t) => toasts.push(t), success() {}, info() {}, warning() {} };
    globalThis.fetch = async (url) => { const text = await readFile(fileURLToPath(url), 'utf8'); return { text: async () => text, json: async () => JSON.parse(text) }; };

    const handlers = {};
    const calls = [];
    let injected = null;
    const id = rulebook.id || 'book';
    const macros = (t) => String(t).replaceAll('{{char}}', 'Ada').replaceAll('{{user}}', 'Sam');
    const c = {
        name1: 'Sam', name2: 'Ada', groupId: null, characterId: 0, maxContext: 8000,
        characters: [{ name: 'Ada', avatar: 'ada.png', first_mes: 'Ada looks up from the counter.' }],
        chat, chatMetadata: {},
        extensionSettings: { shuri_rulebooks: { library: { [id]: { ...structuredClone(rulebook), id } }, assignments: assign ? { 'ada.png': id } : {}, judge: { profileId: 'p1' } } },
        getCurrentChatId: () => 'chat-1',
        substituteParams: macros,
        getCharacterCardFields: () => ({ description: 'Ada runs a shop.', personality: 'Dry.', scenario: 'A quiet town.', persona: 'Sam is a traveller.' }),
        saveSettingsDebounced() {}, saveMetadataDebounced() {}, async saveMetadata() {}, async saveChat() {},
        setExtensionPrompt: (_key, text) => { injected = text; },
        eventSource: { on: (e, f) => { (handlers[e] ||= []).push(f); } },
        eventTypes: Object.fromEntries(['CHAT_CHANGED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'MORE_MESSAGES_LOADED'].map(x => [x, x])),
        Popup: { show: { confirm: async () => true } },
        ConnectionManagerRequestService: {
            getSupportedProfiles: () => [{ id: 'p1', name: 'Test', model: 'test-model' }],
            getProfile: () => ({}), validateProfile: () => ({ selected: 'openai' }),
            constructPrompt: (m) => m,
            sendRequest: async (_id, messages) => {
                calls.push(structuredClone(messages));
                if (!answers.length) throw new Error('The test has no answer left for this call.');
                const a = answers.shift();
                return { content: typeof a === 'string' ? a : JSON.stringify(a) };
            },
        },
    };
    globalThis.SillyTavern = { getContext: () => c };
    let ready;
    globalThis.jQuery = (f) => { ready = f(); };
    const warn = console.warn, log = console.log;
    console.warn = () => {}; // the pretend site has no world-info.js
    console.log = () => {};
    const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
    await load('index.js');
    await ready;
    console.log = log;
    const controller = await load('src/controller.js');
    const drawMessages = () => { document.getElementById('chat').innerHTML = chat.map((_, i) => `<div class="mes" mesid="${i}"><div class="mes_text"></div></div>`).join(''); };
    drawMessages();
    return {
        c, calls, controller, load, toasts,
        note: () => injected,
        el: (sel) => document.querySelector(sel),
        text: (sel) => (document.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim(),
        /** Adds a user message and a reply, and judges the reply with `answer`. */
        async turn(user, reply, answer) {
            answers.push(answer);
            chat.push({ name: 'Sam', is_user: true, mes: user }, { name: 'Ada', is_user: false, mes: reply });
            drawMessages();
            await controller.scheduleJudge(chat.length - 1);
            return chat.at(-1).extra?.shuri_rulebook;
        },
        done() { console.warn = warn; window.close(); },
    };
}

export const greeting = () => [{ name: 'Ada', is_user: false, mes: 'Ada looks up from the counter.' }];
