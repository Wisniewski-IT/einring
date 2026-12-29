import { useEffect, useState } from "react";
import { useApi } from "./hooks";

/**
 * Blob → object URL, revoked on cleanup. For data already held in memory
 * (query results, generated Blobs) rather than fetched paths — see useBlobUrl.
 */
export function useObjectUrl(blob: Blob | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

/**
 * Authenticated `api.blob(path)` → object URL, revoked on cleanup or path
 * change. `failed` reports a rejected fetch; callers render their own
 * loading/error fallback from ({ url, failed }).
 */
export function useBlobUrl(path: string | null): { url: string | null; failed: boolean } {
  const api = useApi();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!path) {
      setUrl(null);
      setFailed(false);
      return;
    }
    let objectUrl: string | null = null;
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    void api
      .blob(path)
      .then((b) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(b);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, path]);
  return { url, failed };
}
