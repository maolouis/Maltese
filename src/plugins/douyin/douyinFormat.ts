// 格式化工具：数量、时间、有效期。

export function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 100000000) {
    return `${trimZero(value / 100000000)}亿`;
  }
  if (value >= 10000) {
    return `${trimZero(value / 10000)}万`;
  }
  return String(Math.round(value));
}

function trimZero(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

export function formatDateFromSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "时间未知";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function formatDateTimeFromSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "时间未知";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day} ${hour}:${minute}`;
}

export function formatExpiry(iso: string | null): string {
  if (!iso) return "有效期未知";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "有效期未知";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day} ${hour}:${minute}`;
}
