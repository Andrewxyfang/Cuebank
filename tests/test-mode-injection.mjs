import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CuebankModes } from '../src/core/modes.js';
import { CuebankStore } from '../src/core/store.js';
import { createDesignConsultations } from '../src/design/consultation.js';
import { definitions, designConsultationTool, handler, prefix } from '../src/index.js';

const productionSource = '# Production workflow\n\nFollow the production workflow.\n';
const sharedDesignSource = '# Legacy shared design workflow\n';
const routes = {
  visual: { provider: 'mock', model: 'visual' },
  story: { provider: 'mock', model: 'story' },
};
const tracks = [
  { name: 'Continuity track', granularity: 'One row per cut', description: 'Carry silhouettes across cuts.' },
  { name: 'Performance track', granularity: 'One row per gesture', description: 'Record the start and end poses.' },
  { name: 'Background track', granularity: 'One row per backdrop', description: 'Record the background palette.' },
];
const reviewStandards = [
  { name: 'Pose standard', description: 'Watch each gesture at normal speed.' },
  { name: 'Cut standard', description: 'Compare the frames on both sides of each cut.' },
  { name: 'Palette standard', description: 'Compare the thumbnails of adjacent backgrounds.' },
];
const productionInjection = { trackNames: [tracks[0].name], standardNames: [reviewStandards[0].name] };
const designAdvisors = [
  {
    description: 'Review performance',
    tracks: ['Performance footage'],
    skill: '# Visual advisor\n\nReview visible evidence.',
    modelOverride: routes.visual,
    injectTrackNames: [tracks[1].name],
    injectStandardNames: [reviewStandards[1].name],
  },
  {
    description: 'Review story',
    tracks: ['Narrative notes'],
    skill: '# Story advisor\n\nReview narrative evidence.',
    modelOverride: routes.story,
    injectTrackNames: [],
    injectStandardNames: [],
  },
];

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'cuebank-mode-injection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reopenModes = () => new CuebankModes(root, { seedPath: null });
  return { store: new CuebankStore(root), modes: reopenModes(), reopenModes };
}

function createMode(modes) {
  return modes.create({
    title: 'Injection fixture',
    skillText: productionSource,
    designSkill: sharedDesignSource,
    tracks,
    reviewStandards,
    productionInjection,
    designAdvisors,
  });
}

function assertSkillRows(skill, source, trackNames, standardNames) {
  assert.ok(skill.startsWith(source.trimEnd()), 'preserves the role’s authored Skill');
  for (const [rows, names] of [[tracks, trackNames], [reviewStandards, standardNames]]) {
    for (const row of rows) {
      for (const cell of Object.values(row)) {
        assert.equal(skill.includes(cell), names.includes(row.name), `Skill selection for ${JSON.stringify(cell)}`);
      }
    }
  }
}

function productionTool(store, modes) {
  return definitions(store, modes).find(tool => tool.name === 'cuebank_mode');
}

function mockConsultations(t, store, modes) {
  const snapshots = new Map();
  const design = createDesignConsultations({
    store,
    modes,
    modeManaged: true,
    resolveModel: async () => ({ inputModalities: ['text'] }),
    createRuntime: () => ({
      async ask({ model, loadSnapshot }) {
        snapshots.set(model.model, await loadSnapshot());
        return { reply: 'mock reply' };
      },
    }),
  });
  t.after(() => design.close());
  return { tool: designConsultationTool(design), snapshots };
}

async function readModePreview(t, store, modes, id) {
  let origin;
  const server = createServer(handler(store, () => origin, modes));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`${origin}${prefix}/mode?id=${id}`);
  assert.equal(response.status, 200);
  return response.json();
}

test('persists shared tracks, review standards, and role selections across create and update', async t => {
  const { modes, reopenModes } = await fixture(t);
  const { id } = await createMode(modes);
  const reopened = reopenModes();
  const saved = await reopened.read(id);
  assert.deepEqual(saved.tracks, tracks);
  assert.deepEqual(saved.reviewStandards, reviewStandards);
  assert.deepEqual(saved.productionInjection, productionInjection);
  assert.deepEqual(saved.designAdvisors.map(({ id: advisorId, ...row }) => row), designAdvisors);
  assert.equal(saved.skill, productionSource);

  const updatedTracks = tracks.map((row, index) => index === 0 ? { ...row, description: 'Use matching silhouettes.' } : row);
  const updatedStandards = reviewStandards.map((row, index) => index === 0 ? { ...row, description: 'Review gestures at full speed.' } : row);
  const updatedInjection = { trackNames: [tracks[2].name], standardNames: [] };
  await reopened.update(id, { tracks: updatedTracks, reviewStandards: updatedStandards, productionInjection: updatedInjection });
  const updated = await reopenModes().read(id);
  assert.deepEqual(updated.tracks, updatedTracks);
  assert.deepEqual(updated.reviewStandards, updatedStandards);
  assert.deepEqual(updated.productionInjection, updatedInjection);
  assert.deepEqual(updated.designAdvisors, saved.designAdvisors);
  assert.equal(updated.skill, productionSource);
});

test('production reads inject only the selected tracks and standards', async t => {
  const { store, modes } = await fixture(t);
  const { id } = await createMode(modes);
  await modes.setDefault(id);
  const tool = productionTool(store, modes);
  const { skill } = await tool.execute({ modeId: id });
  assertSkillRows(skill, productionSource, productionInjection.trackNames, productionInjection.standardNames);
  assert.equal((await tool.execute({})).skill, skill);
  assert.equal((await modes.read(id)).skill, productionSource);
});

test('consultation snapshots inject each selected advisor’s own rows', async t => {
  const { store, modes } = await fixture(t);
  const { id, designAdvisors: advisors } = await createMode(modes);
  const { project } = await store.createEmpty({ title: 'Bound project', modeId: id });
  const { tool, snapshots } = mockConsultations(t, store, modes);
  const result = await tool.execute({
    action: 'discuss', projectId: project.id, text: 'Review this project', targetAdvisorIds: advisors.map(advisor => advisor.id),
  });
  assert.deepEqual(result.replies.map(reply => reply.status), ['completed', 'completed']);
  assert.equal(snapshots.size, advisors.length);
  for (const advisor of advisors) {
    const snapshot = snapshots.get(advisor.modelOverride.model);
    assertSkillRows(snapshot.modeSkill, advisor.skill, advisor.injectTrackNames, advisor.injectStandardNames);
    assert.deepEqual(snapshot.advisorScope, { tracks: advisor.tracks });
    assert.ok(!snapshot.modeSkill.includes(sharedDesignSource.trimEnd()));
  }
  assert.equal(snapshots.get(routes.story.model).modeSkill, designAdvisors[1].skill);
});

test('complete mode previews contain only the rows selected for each respective role', async t => {
  const { store, modes } = await fixture(t);
  const { id } = await createMode(modes);
  const { mode, productionSkill, productionSkillSource, advisorSkills } = await readModePreview(t, store, modes, id);
  assert.equal(productionSkillSource, productionSource);
  assert.equal(productionSkill, (await productionTool(store, modes).execute({ modeId: id })).skill);
  assertSkillRows(productionSkill, productionSource, productionInjection.trackNames, productionInjection.standardNames);
  assert.equal(mode.designAdvisors.length, designAdvisors.length);
  assert.deepEqual(Object.keys(advisorSkills).sort(), mode.designAdvisors.map(advisor => advisor.id).sort());
  for (const [index, advisor] of mode.designAdvisors.entries()) {
    const source = designAdvisors[index];
    assertSkillRows(advisorSkills[advisor.id], source.skill, source.injectTrackNames, source.injectStandardNames);
    assert.equal(advisor.skill, source.skill);
  }
});

test('legacy Markdown-only modes and older mode content fall back to authored Skills', async t => {
  const { store, modes, reopenModes } = await fixture(t);
  const { id } = await modes.create({ title: 'Legacy mode', skillText: productionSource });
  const filename = path.join(modes.modeDir(id), 'mode-content.json');
  await rm(filename, { force: true });
  const reopened = reopenModes();
  assert.equal((await productionTool(store, reopened).execute({ modeId: id })).skill, productionSource);
  const markdownOnly = await reopened.read(id);
  assert.deepEqual(markdownOnly.tracks, []);
  assert.deepEqual(markdownOnly.reviewStandards, []);
  assert.deepEqual(markdownOnly.productionInjection, { trackNames: [], standardNames: [] });

  const legacyAdvisor = { id: 'aaaaaaaa-0000-4000-8000-000000000000', ...designAdvisors[0] };
  delete legacyAdvisor.injectTrackNames;
  delete legacyAdvisor.injectStandardNames;
  const legacyContent = { skill: productionSource, designSkill: sharedDesignSource, enginePath: null, designAdvisors: [legacyAdvisor] };
  const legacyJson = JSON.stringify(legacyContent);
  await writeFile(filename, legacyJson, 'utf8');
  const contentMode = await reopened.read(id);
  assert.deepEqual(contentMode.designAdvisors, [{ ...legacyAdvisor, injectTrackNames: [], injectStandardNames: [] }]);
  const { productionSkill, designSkill } = await readModePreview(t, store, reopened, id);
  assert.equal(productionSkill, productionSource);
  assert.equal(designSkill, sharedDesignSource);
  const { project } = await store.createEmpty({ title: 'Legacy project', modeId: id });
  const { tool, snapshots } = mockConsultations(t, store, reopened);
  await tool.execute({
    action: 'discuss', projectId: project.id, text: 'Review this project', targetAdvisorIds: [legacyAdvisor.id],
  });
  assert.equal(snapshots.get(routes.visual.model).modeSkill, legacyAdvisor.skill);
  assert.equal(await readFile(filename, 'utf8'), legacyJson);
});
