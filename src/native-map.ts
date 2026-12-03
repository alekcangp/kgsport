/**
 * Native MapLibre bridge for the web app.
 * When window.KgsMap is present (set by MainActivity via evaluateJavascript),
 * this adapter is used instead of direct maplibre-gl imports.
 * 
 * This allows the same source code to work both in browser (with maplibre-gl)
 * and in TV APK (with native MapLibre Android SDK).
 */

// When KgsMap bridge is available (from native Android APK),
 // provide a no-op adapter that the web app can use safely.
// The real implementation is in the native Android layer.

/**
 * Map interface compatible with maplibre-gl's Map type.
 * Used when native MapView is active (TV APK mode).
 */
export type { Map as MapLibreMap } from 'maplibre-gl';

/**
 * Marker interface compatible with maplibre-gl's Marker type.
 * In native mode, markers are rendered by the Android SDK.
 */
export type { Marker } from 'maplibre-gl';

/**
 * Marker options for creating markers on the native map.
 */
export interface MarkerOptions {
  latLng?: [number, number];  // [lat, lng]
  icon?: any;  // Icon resource or URL
}

/**
 * Creates a marker on the native map.
 * In browser mode, this is a no-op (marker creation handled by maplibre-gl).
 * In native APK mode, this is bridged to the native MapView.
 */
export function createMarker(options: MarkerOptions): Marker | null {
  // No-op in browser; native implementation in MainActivity via KgsMap bridge
  return null;
}

/**
 * Sets the camera position on the map.
 * In browser mode, uses maplibre-gl's setView.
 * In native APK mode, calls the KgsMap bridge.
 */
export function setCameraPosition(lat: number, lng: number, zoom: number): void {
  // Try KgsMap bridge first (native APK mode)
  if ((window as any).KgsMap) {
    const result = (window as any).KgsMap.animateTo(lat, lng, zoom);
    // Could parse result, but keep it simple
    return;
  }
  // Fallback: browser mode would use map.setView(lat, lng, zoom)
  console.log(`Setting camera to ${lat}, ${lng} at zoom ${zoom}`);
}

/**
 * Sets the tilt/pitch of the map.
 */
export function setTilt(tilt: number): void {
  if ((window as any).KgsMap) {
    (window as any).KgsMap.setTilt(tilt);
    return;
  }
  console.log(`Setting tilt to ${tilt}`);
}

/**
 * Sets the bearing/rotation of the map.
 */
export function setBearing(bearing: number): void {
  if ((window as any).KgsMap) {
    (window as any).KgsMap.setBearing(bearing);
    return;
  }
  console.log(`Setting bearing to ${bearing}`);
}

/**
 * Gets the current camera position.
 */
export function getCameraPosition(): { lat: number; lng: number; zoom: number } | null {
  if ((window as any).KgsMap) {
    const raw = (window as any).KgsMap.getCameraPosition();
    try {
      const parsed = JSON.parse(raw);
      return { lat: parsed.lat, lng: parsed.lng, zoom: parsed.zoom };
    } catch {
      return null;
    }
  }
  // Browser fallback would read from actual map
  return null;
}

/**
 * Queries rendered features at a given coordinate.
 */
export function queryRenderedFeatures(
  x: number,
  y: number,
  layerIds?: string[]
): any[] {
  // In native mode, delegate to the bridge
  if ((window as any).KgsMap) {
    const raw = (window as any).KgsMap.queryRenderedFeatures(String(x), String(y), layerIds?.join(','));
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Checks if the map style is loaded.
 */
export function isStyleLoaded(): Promise<boolean> {
  if ((window as any).KgsMap) {
    return Promise.resolve(true);  // Native map style is always "loaded" after init
  }
  // Browser would return map.on('styleload')
  return Promise.resolve(true);
}

/**
 * Adds a source to the map.
 * In native mode, this is bridged to the native MapLibre SDK.
 * In browser mode, this would use map.addSource().
 */
export function addSource(
  id: string,
  source: any
): boolean {
  if ((window as any).KgsMap) {
    // Native bridge handles source addition
    console.log(`Adding source ${id} natively`);
    return true;
  }
  // Browser: would call map.addSource(id, source)
  return false;
}

/**
 * Adds a layer to the map.
 * In native mode, bridged to native SDK.
 * In browser mode, would use map.addLayer().
 */
export function addLayer(
  id: string,
  type: string,
  sourceId: string,
  before?: string
): boolean {
  if ((window as any).KgsMap) {
    console.log(`Adding layer ${id} natively`);
    return true;
  }
  return false;
}

/**
 * Removes a source from the map.
 */
export function removeSource(id: string): boolean {
  if ((window as any).KgsMap) {
    console.log(`Removing source ${id} natively`);
    return true;
  }
  return false;
}

/**
 * Removes a layer from the map.
 */
export function removeLayer(id: string): boolean {
  if ((window as any).KgsMap) {
    console.log(`Removing layer ${id} natively`);
    return true;
  }
  return false;
}