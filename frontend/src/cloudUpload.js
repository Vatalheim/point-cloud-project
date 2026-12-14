export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const POLL_INTERVAL_MS = 2_000;
const STATUS_TIMEOUT_MS = 130_000;
const ERROR_TITLES = {
  upload: "Ошибка загрузки",
  conversion: "Ошибка конвертации",
  render: "Ошибка отрисовки тайлсета",
};

export function validateCloudFile(file) {
  if (!file) return "";
  if (!/^.+\.(las|laz)$/i.test(file.name)) {
    return "Поддерживаются только форматы .las и .laz";
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return "Размер файла превышает лимит текущей конфигурации (200 МБ)";
  }
  return "";
}

export function describeCloudError(stage, error) {
  let title = ERROR_TITLES[stage];
  let message = error.message || "Не удалось обработать файл.";
  if (stage === "render") message = "Не удалось открыть тайлсет.";
  else if (error.name === "TimeoutError") message = "Сервер не ответил вовремя.";
  else if (error instanceof TypeError) message = "Сбой связи с сервером.";

  let recommendation = "Проверьте подключение и повторите попытку.";
  if (message.includes("CRS/SRS") || message.startsWith("Некорректный LAS")) {
    title = "Ошибка валидации файла";
    recommendation = "Проверьте файл и выберите набор с геопривязкой.";
  } else if (message.startsWith("Превышен таймаут")) {
    recommendation = "Загрузите облегчённую версию файла.";
  } else if (stage === "conversion" && message.startsWith("Не удалось преобразовать")) {
    recommendation = "Повторите попытку или загрузите облегчённую версию файла.";
  } else if (message.includes("200 МБ")) {
    recommendation = "Выберите файл меньшего размера.";
  }
  return { title, message, recommendation };
}

async function requestJson(path, options, request) {
  const response = await request(path, {
    ...options,
    headers: { "ngrok-skip-browser-warning": "true" },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(typeof data?.detail === "string" ? data.detail : `Сервер вернул ошибку HTTP ${response.status}.`);
  }
  return data;
}

export async function uploadCloud(file, signal, request = fetch) {
  const body = new FormData();
  body.append("file", file);
  const data = await requestJson("/api/clouds/upload", { method: "POST", body, signal }, request);
  if (data.status !== "queued" || typeof data.task_id !== "string" || !data.task_id) {
    throw new Error("Сервер не подтвердил постановку файла в очередь.");
  }
  return data.task_id;
}

export async function waitForCloud(
  taskId, onProgress, signal, request = fetch,
  wait = () => new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS)),
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]);
  while (true) {
    await wait();
    deadline.throwIfAborted();
    const data = await requestJson(
      "/api/clouds/status/" + encodeURIComponent(taskId),
      { signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]) },
      request,
    );
    switch (data.status) {
      case "queued":
        onProgress("В очереди", 0);
        break;
      case "processing":
        onProgress("Идёт нарезка тайлов…", Number.isFinite(data.progress) ? data.progress : null);
        break;
      case "success":
        if (typeof data.tileset_url !== "string" || !data.tileset_url) {
          throw new Error("Сервер не вернул адрес тайлсета.");
        }
        return data;
      case "failed":
      case "error":
        throw new Error(data.message || "Не удалось преобразовать файл в 3D Tiles.");
      default:
        throw new Error("Сервер вернул неизвестный статус конвертации.");
    }
  }
}
