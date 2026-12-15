import assert from 'node:assert/strict';
import test from 'node:test';
import { guiMapSettingsSchema, guiPidSchema, guiRobotSchema } from '../backend/src/gui-trajectory-settings';
import { defaultTrajectorySettings, loadTrajectorySettings, mapSettingsRequireSave, saveTrajectorySettings } from '../frontend/src/trajectory-settings-storage';

function storageStub() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
}

test('circle and square tools apply without a save, but geometry, filters and blocked cells still require one', () => {
  const saved = defaultTrajectorySettings.mapSettings;
  for (const shape of ['circle', 'square'] as const) {
    const draft = { ...saved, drawing: { ...saved.drawing, shape } };
    assert.equal(mapSettingsRequireSave(draft, saved), false);
    assert.equal(mapSettingsRequireSave({ ...draft, drawing: { ...draft.drawing, radius: .2 } }, saved), true);
    assert.equal(mapSettingsRequireSave({ ...draft, map: { ...draft.map, cols: 9 } }, saved), true);
    assert.equal(mapSettingsRequireSave({ ...draft, map: { ...draft.map, blocked: ['2,1'] } }, saved), true);
  }
});

test('Bản đồ tự hành loads the GUI (1).py map, pursuit and PID defaults for new robots', () => {
  const d = loadTrajectorySettings(storageStub(), 'ROBOT_01');
  assert.deepEqual(d.mapSettings.map, { cols: 10, rows: 10, cell: 0.5, originX: 0, originY: 0, blocked: [] });
  assert.deepEqual(d.mapSettings.drawing, { shape: 'free', radius: 0.6, degree: 3, window: 15 });
  assert.deepEqual(d.robot, { r: 0.0325, L: 0.075, Ts: 0.05, v_ref: 0.3, k_max: 3, Ld: 0.15 });
  assert.deepEqual(d.pid.left, { kp: 3.16, ki: 9.14, kd: 0.106, k_ff: 8.05, k_acc: 0, c_ff: 22 });
  assert.deepEqual(d.pid.right, { kp: 5.4, ki: 23, kd: 0.122, k_ff: 5.45, k_acc: 0.001, c_ff: 6.62 });
});

test('save groups independently, retain blocked cells and isolate presets per robot', () => {
  const storage = storageStub(), a = 'ROBOT_01', b = 'ROBOT_02';
  const robot = { ...defaultTrajectorySettings.robot, v_ref: 0.25 };
  const pid = { ...defaultTrajectorySettings.pid, left: { ...defaultTrajectorySettings.pid.left, kp: 3.2 } };
  const mapSettings = {
    map: { ...defaultTrajectorySettings.mapSettings.map, cell: 0.4, blocked: ['2,1'] },
    drawing: { ...defaultTrajectorySettings.mapSettings.drawing, shape: 'circle' as const },
  };
  saveTrajectorySettings(storage, a, 'robot', robot);
  saveTrajectorySettings(storage, a, 'pid', pid);
  assert.deepEqual(loadTrajectorySettings(storage, a), { ...defaultTrajectorySettings, robot, pid });
  saveTrajectorySettings(storage, a, 'mapSettings', mapSettings);
  assert.deepEqual(loadTrajectorySettings(storage, a), { robot, pid, mapSettings });
  assert.deepEqual(loadTrajectorySettings(storage, b), defaultTrajectorySettings);
});

test('validate edited values and only replace a damaged stored group with defaults', () => {
  const d = defaultTrajectorySettings;
  assert.equal(guiRobotSchema.safeParse({ ...d.robot, v_ref: 0.8 }).success, false);
  assert.equal(guiPidSchema.safeParse({ ...d.pid, right: { ...d.pid.right, kp: NaN } }).success, false);
  assert.equal(guiMapSettingsSchema.safeParse({ ...d.mapSettings, drawing: { ...d.mapSettings.drawing, window: 14 } }).success, false);
  assert.equal(guiMapSettingsSchema.safeParse({ ...d.mapSettings, map: { ...d.mapSettings.map, blocked: ['10,0'] } }).success, false);
  const robot = { ...d.robot, v_ref: 0.25 };
  assert.deepEqual(loadTrajectorySettings({ getItem: () => JSON.stringify({ ...d, robot, pid: null }) }, 'ROBOT_01'), { ...d, robot });
  assert.deepEqual(loadTrajectorySettings({ getItem: () => '{' }, 'ROBOT_01'), d);
});
