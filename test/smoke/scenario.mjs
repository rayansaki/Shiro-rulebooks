// The fixed run that shows a rulebook without counters behaves the same from version to version:
// a new chat, the assessment, then every event at every severity, one a turn.
// Prints JSON: every prompt sent, every note, and each turn's resulting state and changes.
// Usage: node scenario.mjs <extension folder> <rulebook.json>
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { boot, greeting } from './harness.mjs';

const [root, file] = process.argv.slice(2);
const rulebook = JSON.parse(await readFile(file, 'utf8'));
const value = Object.fromEntries(rulebook.meters.map((m, i) => [m.id, { value: Math.round(m.min + (m.max - m.min) * (0.3 + 0.1 * (i % 3))), reason: 'test' }]));
const app = await boot({ root, rulebook, chat: greeting(), answers: [{ meters: value }] });
app.c.extensionSettings.shuri_rulebooks.assess.confirm = false;
await app.controller.attach(Object.keys(app.c.extensionSettings.shuri_rulebooks.library)[0]);
await app.controller.setContextMode('full');
const notes = [], turns = [];
let n = 0;
for (const type of Object.keys(rulebook.events)) {
    for (const severity of ['minor', 'severe', 'trivial', 'serious']) {
        const revise = n % 5 === 4 ? [{ index: 0, action: 'cancel', reason: 'undone' }] : [];
        const s = await app.turn(`Sam does something (${n}).`, `Ada answers (${n}).`, { events: [{ type, severity, reason: `reason ${n}` }], revise });
        turns.push({ after: s.after, events: s.events, journal: s.journal, fades: s.fades, cooled: s.cooled, cooling: s.cooling });
        notes.push(app.note());
        n++;
    }
    // A quiet turn, so fading meters fade.
    const s = await app.turn('Sam waits.', 'Ada waits.', { events: [], revise: [] });
    turns.push({ after: s.after, fades: s.fades });
    notes.push(app.note());
}
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
app.done();
process.stdout.write(JSON.stringify({
    turns: turns.length,
    assessPrompt: app.calls[0], firstJudgePrompt: app.calls[1], lastNote: notes.at(-1),
    allPrompts: sha(app.calls), allNotes: sha(notes), allResults: sha(turns),
}));
process.exit(0);
