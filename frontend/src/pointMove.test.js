import assert from 'node:assert/strict';
import test from 'node:test';
import { Cesium3DTileStyle } from 'cesium';
import { axisDragDelta, nearestPntsPoint, parsePointDelta } from './pointMove.js';
import { editCloud, pointStyle, resetCloudEdits, undoCloudEdit } from './cloudScene.js';

test('ФТ-10 / TC-08: выбирается исходная вершина PNTS, а не округлённая позиция курсора', () => {
  const json = new TextEncoder().encode(JSON.stringify({
    POINTS_LENGTH: 2, POSITION: { byteOffset: 0 }, RTC_CENTER: [100, 200, 300],
  }));
  const buffer = new ArrayBuffer(28 + json.length + 24);
  const view = new DataView(buffer);
  view.setUint32(0, 0x706e7473, false);
  view.setUint32(4, 1, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 24, true);
  new Uint8Array(buffer, 28, json.length).set(json);
  [1, 2, 3, 1.25, 2, 3].forEach((value, i) => view.setFloat32(28 + json.length + i * 4, value, true));

  const center = {};
  assert.deepEqual(nearestPntsPoint(buffer, { x: 101.24, y: 202, z: 303 }, center), { x: 1.25, y: 2, z: 3 });
  assert.deepEqual(center, { x: 100, y: 200, z: 300 });
  assert.throws(() => nearestPntsPoint(buffer.slice(0, -1), { x: 0, y: 0, z: 0 }, {}), /повреждена/);
});

test('ФТ-10: числовые поля принимают конечные дельты вдоль трёх осей', () => {
  assert.deepEqual(parsePointDelta(['1.25', '-2', '0']), [1.25, -2, 0]);
  assert.equal(parsePointDelta(['1', '', '0']), null);
  assert.equal(parsePointDelta(['Infinity', '0', '0']), null);
});

test('ФТ-10: перетаскивание влияет только на выбранную ось, включая обратное направление', () => {
  const start = { x: 200, y: 100 };
  assert.equal(axisDragDelta(start, { x: 175, y: 112 }, { x: 100, y: 100 }, start, 20), -5);
  assert.equal(axisDragDelta(start, { x: 200, y: 120 }, { x: 100, y: 100 }, start, 20), 0);
  assert.equal(axisDragDelta(start, { x: 200, y: 120 }, { x: 199, y: 100 }, start, 20), null);
});

test('ФТ-10 / TC-08: Cesium скрывает выбранную вершину, а отмена и сброс восстанавливают её', () => {
  const layer = { color: '#0055ff', deletedSpots: [], coloredSpots: [], history: [] };
  const local = { x: 1.25, y: 2, z: 3 };
  const origin = { x: 2100000, y: 4200000, z: 4400000 };
  const moved = editCloud(layer, 'move', { local, origin, destination: { ...origin, z: 4400003 } });
  const style = new Cesium3DTileStyle(pointStyle({
    ...moved, movedPoints: moved.movedPoints.map(move => ({ local: move.local, world: move.origin })),
  }));
  const shader = style.getShowShaderFunction('showPoint', { POSITION: 'localPoint', POSITION_ABSOLUTE: 'worldPoint' }, {});
  assert.match(shader, /localPoint.*vec3\(1\.25, 2\.0, 3\.0\)/);
  assert.match(shader, /distance\(worldPoint,/);
  assert.deepEqual(undoCloudEdit(moved).movedPoints, []);
  assert.deepEqual(resetCloudEdits(moved).movedPoints, []);
  assert.deepEqual(layer.history, []);
});
