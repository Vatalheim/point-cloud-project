import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { MAX_UPLOAD_BYTES, describeCloudError, uploadCloud, validateCloudFile, waitForCloud } from "./cloudUpload.js";
import {
  POINT_SIZES, editCloud, focusTileset, pointStyle, renderOnDemandWhileWaiting, resetCloudEdits, undoCloudEdit, updateCloud, visiblePointCount,
} from "./cloudScene.js";

const response = (body, status = 200) => Response.json(body, { status });
const controller = () => new AbortController();
const noDelay = async () => {};

test("Во время конвертации сцена рисуется по запросу; затем режим восстанавливается один раз", () => {
  let requests = 0;
  let destroyed = false;
  const scene = { requestRenderMode: false, maximumRenderTimeChange: 0, requestRender: () => { requests++; } };
  const viewer = { scene, isDestroyed: () => destroyed };
  const restore = renderOnDemandWhileWaiting(viewer);
  assert.equal(scene.requestRenderMode, true);
  assert.equal(scene.maximumRenderTimeChange, Infinity);
  restore();
  restore();
  assert.equal(scene.requestRenderMode, false);
  assert.equal(scene.maximumRenderTimeChange, 0);
  assert.equal(requests, 2);
  const restoreAfterClose = renderOnDemandWhileWaiting(viewer);
  destroyed = true;
  restoreAfterClose();
  renderOnDemandWhileWaiting(null)();
  assert.equal(requests, 3);
});

test("UC-01 / REQ-02–03: LAS и LAZ допускаются до лимита, неверный формат отклоняется", () => {
  for (const name of ["sample.las", "sample.LAZ"]) {
    assert.equal(validateCloudFile({ name, size: MAX_UPLOAD_BYTES }), "");
  }
  assert.match(validateCloudFile({ name: "sample.e57", size: 2 }), /только форматы/);
  assert.match(validateCloudFile({ name: "sample.laz", size: MAX_UPLOAD_BYTES + 1 }), /200 МБ/);
});

test("UC-01 / TC-01: POST передаёт исходный файл и возвращает идентификатор очереди", async () => {
  const file = new File(["sample data"], "sample.las");
  const { signal } = controller();
  const id = await uploadCloud(file, signal, async (path, options) => {
    assert.equal(path, "/api/clouds/upload");
    assert.equal(options.method, "POST");
    assert.equal(options.signal, signal);
    const sent = options.body.get("file");
    assert.equal(sent.name, "sample.las");
    assert.equal(await sent.text(), "sample data");
    return response({ task_id: "job", status: "queued" });
  });
  assert.equal(id, "job");
});

test("UC-01 A1 / TC-02: сообщение о CRS передаётся без подмены", async () => {
  const file = new File(["missing CRS"], "sample.las");
  await assert.rejects(uploadCloud(file, controller().signal, async () =>
    response({ detail: "В файле отсутствует информация о системе координат (CRS/SRS)!" }, 400)),
  /системе координат \(CRS\/SRS\)/);
});

test("UC-02 / REQ-05: последовательный опрос обновляет прогресс и возвращает тайлсет", async () => {
  const status = [
    { status: "queued" },
    { status: "processing", progress: 68 },
    { status: "success", progress: 100, tileset_url: "/tilesets/job/tileset.json", point_count: 4 },
  ];
  const updates = [];
  let polls = 0;
  const result = await waitForCloud("job", (...progress) => updates.push(progress), controller().signal,
    async path => {
      assert.equal(path, "/api/clouds/status/job");
      return response(status[polls++]);
    }, noDelay);
  assert.equal(polls, 3);
  assert.deepEqual(result, status[2]);
  assert.deepEqual(updates, [["В очереди", 0], ["Идёт нарезка тайлов…", 68]]);
});

for (const [label, body, status, message] of [
  ["таймаут", { status: "error", message: "Превышен таймаут обработки." }, 200, /таймаут/],
  ["HTTP 404", { detail: "Задача не найдена" }, 404, /Задача не найдена/],
  ["нет тайлсета", { status: "success" }, 200, /не вернул адрес тайлсета/],
  ["неизвестный статус", { status: "other" }, 200, /неизвестный статус/],
]) {
  test(`UC-02 / REQ-05: ${label} завершает опрос`, async () => {
    let polls = 0;
    await assert.rejects(waitForCloud("job", () => assert.fail("Unexpected progress"), controller().signal,
      async () => { polls++; return response(body, status); }, noDelay), message);
    assert.equal(polls, 1);
  });
}

test("UC-02 / REQ-05: отмена исключает запрос статуса", async () => {
  const abort = controller();
  await assert.rejects(waitForCloud("job", () => {}, abort.signal,
    async () => assert.fail("Unexpected fetch"), async () => abort.abort()), { name: "AbortError" });
});

test("UC-01 A1 и UC-02 A1: текст диалога объясняет причину и действие пользователя", () => {
  const crs = "В файле отсутствует информация о системе координат (CRS/SRS)! Позиционирование невозможно.";
  assert.deepEqual(describeCloudError("upload", new Error(crs)), {
    title: "Ошибка валидации файла",
    message: crs,
    recommendation: "Проверьте файл и выберите набор с геопривязкой.",
  });
  const timeout = describeCloudError("conversion", new Error("Превышен таймаут обработки."));
  assert.equal(timeout.recommendation, "Загрузите облегчённую версию файла.");
});

const sample = {
  color: "#0055ff", deletedSpots: [], coloredSpots: [],
  movedPoints: [], groupPoints: [], groupRegions: [], history: [],
};
const spot = { x: 40, y: 80, z: 120, r: 0.35 };

test("UC-03 / REQ-06: камера фокусируется на переданном тайлсете за 1,5 секунды", async () => {
  const target = {};
  class HeadingPitchRange {
    constructor(...values) { this.values = values; }
  }
  const viewer = {
    async flyTo(tileset, options) {
      assert.equal(tileset, target);
      assert.equal(options.duration, 1.5);
      assert.deepEqual(options.offset.values, [0, -0.6, 0]);
      return true;
    },
  };
  assert.equal(await focusTileset(viewer, target, HeadingPitchRange), true);
});

test("UC-04 / REQ-07: на стиль влияют размер и цвет точек", () => {
  assert.equal(pointStyle(sample).pointSize, 2);
  assert.deepEqual(POINT_SIZES, [2, 3, 4, 5]);
  const style = pointStyle({ ...sample, pointSize: 4, color: "#ffc000" });
  assert.equal(style.pointSize, 4);
  assert.deepEqual(style.color.conditions, [["true", "color('#ffc000')"]]);
});

test("UC-05 / REQ-08, REQ-10: скрытие и возврат съёмки независимы от другого слоя", () => {
  const first = { id: "2009", name: "USGS_2009", visible: true, pointCount: 11, color: "#ff0000" };
  const second = { id: "2017", name: "USGS_2017", visible: true, pointCount: 9, color: "#0000ff" };
  const layers = [first, second];
  assert.equal(visiblePointCount(layers), 20);
  const hidden = updateCloud(layers, "2017", { visible: false });
  assert.equal(hidden[0], first);
  assert.equal(visiblePointCount(hidden), 11);
  const restored = updateCloud(hidden, "2017", { visible: true, name: "Съёмка 2017" });
  assert.equal(visiblePointCount(restored), 20);
  assert.equal(restored[1].name, "Съёмка 2017");
  assert.equal(restored[1].color, second.color);
});

test("REQ-09: скрытие, перекраска, отмена и сброс изменяют стиль одного облака", () => {
  const hidden = editCloud(sample, "delete", spot);
  assert.equal(pointStyle(hidden).show, "!(${deleted_0} < 0.35)");
  const first = editCloud(hidden, "color", { ...spot, color: "#aa0000" });
  const second = editCloud(first, "color", { ...spot, color: "#00aa00" });
  assert.deepEqual(pointStyle(second).color.conditions[0], ["${colored_0} < 0.35", "color('#00aa00')"]);
  assert.deepEqual(undoCloudEdit(second), first);
  assert.deepEqual(resetCloudEdits(second), sample);
  assert.equal(pointStyle(sample).show, "true");
});
