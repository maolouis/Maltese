// T-60 切片 A：版本化状态（设置 / 待办 / 迁移快照）的 IPC 契约。
//
// Rust 侧 `src-tauri/src/state_store.rs`；字段名与 `#[serde(rename_all = "camelCase")]` 对齐。
// 开关优先级：`MALTESE_NATIVE_PET=0|1` > 持久化 `nativePetRenderer`（默认 false）。

import { invoke, isTauri } from "@tauri-apps/api/core";

/** 状态实际来自哪个文件。 */
export type NativeStateSource = "journal" | "primaryBootstrapped" | "default";

export interface AppStateSnapshot {
  schemaVersion: number;
  /** 单调递增写入序号；IPC 写入必须回传它做乐观并发。 */
  revision: number;
  nativePetRenderer: boolean;
  legacyMigrated: boolean;
  legacyRect: unknown | null;
  legacyRectSource: string | null;
  legacyFiles: Record<string, string>;
  legacyLocalStorage: Record<string, string>;
  legacyCapturedAt: number;
}

export interface NativeStateStatus {
  state: AppStateSnapshot;
  /** 已经算上环境变量后的生效值。 */
  effectiveNativePetRenderer: boolean;
  /** 本次调用是否真的写了迁移数据。 */
  migrated: boolean;
  source: NativeStateSource;
  journalRevision: number;
}

let migrationScheduled = false;

/**
 * 捕获首次运行前的旧 localStorage 快照并交给 Rust 留档。
 *
 * 必须在 React 挂载、开始写 localStorage 之前**同步**取快照；invoke 可以异步。
 * 重复调用会被本地标记挡住（Rust 侧也是幂等的）。
 */
export function migrateNativeState(): void {
  if (!isTauri() || migrationScheduled) return;
  migrationScheduled = true;
  try {
    const snapshot: Record<string, string> = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key === null) continue;
      const value = localStorage.getItem(key);
      if (value !== null) snapshot[key] = value;
    }
    void invoke<NativeStateStatus>("migrate_native_state", { localStorage: snapshot })
      .then((status) => {
        console.info(
          `[native-state] revision=${status.state.revision} migrated=${status.migrated} source=${status.source} nativePetRenderer=${status.effectiveNativePetRenderer}`,
        );
      })
      .catch((error: unknown) => console.error("Native state migration failed", error));
  } catch (error) {
    console.error("Native state snapshot failed", error);
  }
}

/** 读状态；非 Tauri 或失效时返回 null（调用方按「legacy 默认」处理）。 */
export async function getNativeState(): Promise<NativeStateStatus | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<NativeStateStatus>("get_native_state");
  } catch (error) {
    console.error("get_native_state failed", error);
    return null;
  }
}

/**
 * 切换持久化的原生渲染开关。`expectedRevision` 必须是上一次读到的 revision，
 * 否则 Rust 会以 `stale revision` 拒绝（防止旧窗口覆盖新状态）。
 * 环境变量存在时，返回值里的 `effectiveNativePetRenderer` 仍以环境变量为准。
 */
export async function setNativePetRenderer(
  expectedRevision: number,
  enabled: boolean,
): Promise<NativeStateStatus> {
  return invoke<NativeStateStatus>("set_native_pet_renderer", {
    expectedRevision,
    enabled,
  });
}
