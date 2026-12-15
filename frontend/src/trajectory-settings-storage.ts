import { guiDrawing, guiMap, guiPid, guiRobot } from '../../backend/src/gui-trajectory-math';
import { guiMapSettingsSchema, guiPidSchema, guiRobotSchema } from '../../backend/src/gui-trajectory-settings';

export const defaultTrajectorySettings = { mapSettings: { map: guiMap, drawing: guiDrawing }, robot: guiRobot, pid: guiPid };
export type TrajectorySettings = typeof defaultTrajectorySettings;
type StorageReader = { getItem: (key: string) => string | null };
type StorageWriter = StorageReader & { setItem: (key: string, value: string) => void };
const storageKey = (deviceId: string) => `gui-trajectory-settings-v1:${deviceId}`;

// Selecting a drawing tool applies immediately; explicit Save only remembers
// that tool for the next visit. Geometry/filter/blocked edits still need Save.
export function mapSettingsRequireSave(
  draft: TrajectorySettings['mapSettings'], saved: TrajectorySettings['mapSettings'],
) {
  return JSON.stringify({ ...draft, drawing: { ...draft.drawing, shape: saved.drawing.shape } }) !== JSON.stringify(saved);
}

export function loadTrajectorySettings(storage: StorageReader | undefined, deviceId: string): TrajectorySettings {
  try {
    const raw = JSON.parse(storage?.getItem(storageKey(deviceId)) ?? 'null');
    const mapSettings = guiMapSettingsSchema.safeParse(raw?.mapSettings);
    const robot = guiRobotSchema.safeParse(raw?.robot);
    const pid = guiPidSchema.safeParse(raw?.pid);
    return {
      mapSettings: mapSettings.success ? mapSettings.data : defaultTrajectorySettings.mapSettings,
      robot: robot.success ? robot.data : defaultTrajectorySettings.robot,
      pid: pid.success ? pid.data : defaultTrajectorySettings.pid,
    };
  } catch { return defaultTrajectorySettings; }
}

export function saveTrajectorySettings<K extends keyof TrajectorySettings>(storage: StorageWriter, deviceId: string,
  group: K, value: TrajectorySettings[K]) {
  const previous = loadTrajectorySettings(storage, deviceId);
  storage.setItem(storageKey(deviceId), JSON.stringify({ ...previous, [group]: value }));
}
