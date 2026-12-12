import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Like the audio-lane tests, exercise pure helpers without running the Web factory.
const source = await readFile(new URL('../src/client.js', import.meta.url), 'utf8');
function section(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}
const ui = Function(`"use strict";
  ${section('const id=', 'const messages=')}
  ${section('const query=', 'async function request(')}
  ${section('const fields=', 'const formattedTime=')}
  ${section('const audioKind=', 'const field=')}
  ${section('const clampUnit=', 'const rectStyle=')}
  ${section('function tableCells(', 'function replyInline(')}
  ${section('const tokensPerK=', 'Object.assign(messages.zh,')}
  return { id, api, modeForm, modeDraftChanged, modeFormBody, updateModeDefinition, modeDraftSkill, markdownTable,
    designProviderModelPayload, designProviderModelValid, markPayload, mediaFor, framePoint,
    containedVideoFrame, captureTime, seekAnchor };
`)();

test('Web registration, storage and API are scoped to the open bundle', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(source.match(/__ModuleLoader__\.load\(\{\s*id:'([^']+)'/)[1], pkg.name);
  assert.equal(pkg.name, 'dsh-cuebank-open');
  assert.equal(ui.id, 'cuebank-open');
  assert.equal(ui.api, '/api/cuebank-open');
  assert.deepEqual([...source.matchAll(/\brequire\('([^']+)'\)/g)].map(m => m[1]), ['react']);
  for (const slot of ['main', 'sidebar.panellist']) {
    assert.ok(source.includes(`ctx.slots.inject('${slot}',()=>ctx.slots.register({name:'${slot}'`));
  }
  for (const group of ['workspace', 'timeline', 'design', 'sidebar']) {
    assert.ok(source.includes(`${ui.id}.${group}.`));
  }
});

test('mode track rename preserves both injection lists and independent advisor models', () => {
  const track = { name: 'Beat | motion', granularity: 'Shot', description: 'A \\ B\nC' };
  const route = { provider: 'reviews', model: 'audio-1' };
  const draft = ui.modeForm({ mode: { id: 'm', title: 'Demo', skill: 'Produce', tracks: [track],
    productionInjection: { trackNames: [track.name], standardNames: [] },
    designAdvisors: [{ id: 'a', description: 'Review', skill: 'Check', injectTrackNames: [track.name], modelOverride: route }] } });
  const body = ui.modeFormBody(ui.updateModeDefinition(draft, 'tracks', 0, 'name', 'Rhythm'));
  assert.deepEqual(body.productionInjection.trackNames, ['Rhythm']);
  assert.deepEqual(body.designAdvisors[0].injectTrackNames, ['Rhythm']);
  assert.deepEqual(body.designAdvisors[0].modelOverride, route);
  const preview = ui.modeDraftSkill('Produce', [track], [], draft.productionInjection).split('\n');
  const table = ui.markdownTable(preview, preview.findIndex(line => line.startsWith('|')));
  assert.deepEqual(table.rows, [[track.name, 'Shot', 'A \\ B<br>C']]);
  assert.equal(ui.markdownTable(['A|B', 'not|a separator'], 0), null);
  const model = ui.designProviderModelPayload({ id: route.model, contextWindowK: '128', inputModalities: ['text', 'image', 'audio'] });
  assert.ok(ui.designProviderModelValid(model));
  assert.equal(model.contextWindow, 128000);
  assert.deepEqual(model.inputModalities, ['text', 'image', 'audio']);
});

test('timeline records retain media ranges, reference code and working folder', () => {
  const reference = { image: 'attachments/still.png', video: 'attachments/take.mp4', audio: 'attachments/stem.wav',
    code: 'draw()', startMs: 500, endMs: 1800, audioStartMs: 10, audioEndMs: 210, description: 'cut' };
  const { body } = ui.markPayload({ id: 'p' }, { kind: 'Shot', start: '00:02.000', end: '3500', ...reference,
    description: 'intro', referenceDescription: reference.description, sourceStart: '0:00.500', sourceEnd: '1800', workPath: ' work ' });
  assert.equal(body.description, 'intro');
  assert.deepEqual(body.reference, reference);
  assert.equal(body.workPath, 'work');
  for (const key of ['image', 'video', 'audio']) {
    const media = ui.mediaFor('p', { ...body, id: 'r' }, key);
    assert.equal(media.src, `${ui.api}/reference-${key}?id=p&mark=r`);
  }
});

test('review anchors respect video letterboxing, source offsets and media identity', () => {
  const frame = ui.containedVideoFrame({ width: 800, height: 600, left: 0, top: 0 }, 1600, 900);
  assert.equal(ui.framePoint(frame, 400, 10), null);
  assert.deepEqual(ui.framePoint(frame, 400, 300), { x: .5, y: .5 });
  const anchor = { mediaKey: 'take', timeMs: ui.captureTime(1.25, 800, 0, 2) };
  assert.equal(anchor.timeMs, 2050);
  assert.equal(ui.seekAnchor(anchor, 'take', 800, 0, 2), 1.25);
  assert.equal(ui.seekAnchor(anchor, 'changed', 800, 0, 2), null);
});

test('an incomplete track does not hide unsaved mode edits',()=>{
  const draft=ui.modeForm({mode:{id:'m',title:'Story',skill:'Start'}});
  assert.equal(ui.modeDraftChanged(draft),false);
  draft.production.text='Edited Skill';
  draft.tracks.push({key:1,name:'',granularity:'',description:''});
  assert.equal(ui.modeFormBody(draft),null);
  assert.equal(ui.modeDraftChanged(draft),true);
  const blank=ui.modeForm();
  assert.equal(ui.modeDraftChanged(blank),false);
  blank.enginePath='new';
  assert.equal(ui.modeDraftChanged(blank),true);
});
