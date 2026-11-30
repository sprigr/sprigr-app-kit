import { useCallback, useEffect, useState } from 'react';
import { invokeTool } from './gateway';

export interface ToolData<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * Reads a tool on this install. A null tool name stays idle. Args are compared
 * by their JSON, so a new object with the same content does not refetch.
 */
export function useTool<T = unknown>(
  toolName: string | null,
  args: Record<string, unknown> = {},
): ToolData<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(!!toolName);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const argsKey = JSON.stringify(args);

  useEffect(() => {
    if (!toolName) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const result = await invokeTool<T>(toolName, JSON.parse(argsKey));
        if (!alive) return;
        setData(result);
        setLoading(false);
      } catch (err) {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
        setData(null);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [toolName, argsKey, nonce]);

  return { data, loading, error, reload };
}
