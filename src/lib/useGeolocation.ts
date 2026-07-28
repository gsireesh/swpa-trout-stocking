import { useCallback, useEffect, useState } from 'react';

import { FALLBACK_CENTER } from '../config.ts';
import type { LatLng } from '../types.ts';

export type GeoStatus = 'locating' | 'located' | 'denied' | 'unsupported' | 'failed';

export interface GeoState {
  status: GeoStatus;
  /** Never null: falls back to the configured centre so distances always work. */
  origin: LatLng;
  /** True while `origin` is the fallback rather than a real fix. */
  isFallback: boolean;
  message: string | null;
}

const FALLBACK: LatLng = [FALLBACK_CENTER.lat, FALLBACK_CENTER.lon];

/**
 * Current position, degrading to the configured fallback centre rather than
 * leaving distances blank. Distance-sorting is the primary way into this data,
 * so it has to work even when the browser says no.
 */
export function useGeolocation(): GeoState & { retry: () => void } {
  const [state, setState] = useState<GeoState>({
    status: 'locating',
    origin: FALLBACK,
    isFallback: true,
    message: null,
  });

  const locate = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setState({
        status: 'unsupported',
        origin: FALLBACK,
        isFallback: true,
        message: 'This browser cannot share a location.',
      });
      return;
    }

    setState((s) => ({ ...s, status: 'locating', message: null }));
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        setState({
          status: 'located',
          origin: [pos.coords.latitude, pos.coords.longitude],
          isFallback: false,
          message: null,
        }),
      (err) =>
        setState({
          status: err.code === err.PERMISSION_DENIED ? 'denied' : 'failed',
          origin: FALLBACK,
          isFallback: true,
          message:
            err.code === err.PERMISSION_DENIED
              ? 'Location is blocked, so distances are measured from downtown Pittsburgh.'
              : 'Could not get a location fix, so distances are measured from downtown Pittsburgh.',
        }),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 },
    );
  }, []);

  useEffect(locate, [locate]);

  return { ...state, retry: locate };
}
