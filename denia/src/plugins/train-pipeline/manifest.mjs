// Compatibility entry for callers of the 0.4 plugin API.
import data from './manifest.json' with { type: 'json' };
export const manifest = Object.freeze(data);
export default manifest;
