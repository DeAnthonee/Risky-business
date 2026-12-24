export interface GlobeData {
  id: string;
  frequency: number;
  spin: number;
  territories: string[];
  badges: number[];
  corners: number[];
  cells: { v: number[]; t: number; r?: [number, number] }[];
}

const loaders = import.meta.glob<GlobeData>('./generated/*.globe.json', { import: 'default' });
const loaderFor = (mapId: string) => loaders[`./generated/${mapId}.globe.json`];

export const hasGlobe = (mapId: string) => !!loaderFor(mapId);
export const loadGlobe = (mapId: string): Promise<GlobeData> => loaderFor(mapId)();

let webgl: boolean | null = null;
export function webglAvailable(): boolean {
  if (webgl === null) {
    try {
      const canvas = document.createElement('canvas');
      webgl = !!(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
    } catch {
      webgl = false;
    }
  }
  return webgl;
}

const VIEW_KEY = 'risk.globeView';
export function preferFlat(): boolean {
  try {
    return localStorage.getItem(VIEW_KEY) === 'flat';
  } catch {
    return false;
  }
}
export function setPreferFlat(flat: boolean): void {
  try {
    localStorage.setItem(VIEW_KEY, flat ? 'flat' : 'globe');
  } catch {
  }
}
