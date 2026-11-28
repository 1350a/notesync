import { CLIENT_ID_HEADER, getClientId } from '@/lib/client-id';
import type { ModelProbeStatus, ProviderModel, ProviderStatus } from '@/lib/provider/types';
import { useCallback, useEffect, useState } from 'react';

/** /api/models 响应（与 app/api/models/route.ts 保持一致） */
interface ModelsResponse {
  models?: ProviderModel[];
  available?: boolean;
  status?: ModelProbeStatus;
  providers?: ProviderStatus[];
  message?: string;
}

/** 服务端探测结果的整体状态（七个字段永远同涨同落，单一 state 整体替换） */
interface ModelsState {
  models: ProviderModel[];
  providers: ProviderStatus[];
  status: ModelProbeStatus;
  available: boolean;
  message?: string;
  error?: string;
}

const INITIAL_STATE: ModelsState = {
  models: [],
  providers: [],
  status: 'unconfigured',
  available: false,
  message: undefined,
  error: undefined,
};

export interface UseModelsResult {
  /** 可请求的模型列表（首项为后端推荐的默认模型） */
  models: ProviderModel[];
  /** 各 Provider 明细状态（分组标注与排障用） */
  providers: ProviderStatus[];
  /** 聚合状态：ok / degraded / unauthorized / unconfigured */
  status: ModelProbeStatus;
  /** 是否存在至少一个可请求模型 */
  available: boolean;
  /** 后端给出的提示（配置缺失 / 鉴权失败 / 降级原因） */
  message?: string;
  loading: boolean;
  /** 请求失败（网络 / 服务端异常）时的错误文案 */
  error?: string;
  /** 强制重新探测（跳过服务端 30s 缓存） */
  reload: () => Promise<void>;
}

/**
 * 拉取真实可用模型列表。
 * 不读取 localStorage、不做本地兜底——模型名一律来自 GET /api/models。
 * 首屏加载走 requestModels + then 回调更新状态，避免在 effect 内同步 setState。
 */
export function useModels(): UseModelsResult {
  // 服务端探测结果作为单一 state 整体替换：此前七个 useState 每次整体同涨同落，
  // applySuccess/applyFailure 要逐字段手工镜像（漏一个就留下脏状态）
  const [state, setState] = useState<ModelsState>(INITIAL_STATE);
  const [loading, setLoading] = useState(true);

  /** 纯请求：不触碰任何状态 */
  const requestModels = useCallback(async (refresh: boolean): Promise<ModelsResponse> => {
    const res = await fetch(refresh ? '/api/models?refresh=1' : '/api/models', {
      cache: 'no-store',
      headers: { [CLIENT_ID_HEADER]: getClientId() },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as ModelsResponse;
  }, []);

  const describeError = (err: unknown): string =>
    err instanceof Error ? `模型列表获取失败：${err.message}` : '模型列表获取失败';

  useEffect(() => {
    let alive = true;
    requestModels(false)
      .then((data) => {
        if (alive) {
          setState({
            models: data.models ?? [],
            providers: data.providers ?? [],
            status: data.status ?? 'unconfigured',
            available: Boolean(data.available),
            message: data.message,
            error: undefined,
          });
        }
      })
      .catch((err: unknown) => {
        if (alive) setState({ ...INITIAL_STATE, error: describeError(err) });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [requestModels]);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const data = await requestModels(true);
      setState({
        models: data.models ?? [],
        providers: data.providers ?? [],
        status: data.status ?? 'unconfigured',
        available: Boolean(data.available),
        message: data.message,
        error: undefined,
      });
    } catch (err: unknown) {
      setState({ ...INITIAL_STATE, error: describeError(err) });
    } finally {
      setLoading(false);
    }
  }, [requestModels]);

  return { ...state, loading, reload };
}
