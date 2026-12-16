import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Cesium3DTileStyle, Matrix4 } from 'cesium';
import { editCloud, pointStyle, resetCloudEdits, undoCloudEdit } from './cloudScene.js';
import { collectGroupPoints, groupPreviewMatrix, parseGroupScale, transformGroup } from './pointGroup.js';

const expected = (x, y = 0, z = 0) => new Cartesian3(x, y, z);
const cloud = { color: '#0055ff', deletedSpots: [], coloredSpots: [], history: [] };
const region = { x: 100, y: 0, z: 0, r: 2 };

test('Предпросмотр совпадает с применённым переносом по трём осям и не меняет облако', () => {
  const model = Matrix4.fromTranslation(expected(100, 50, 900));
  const point = expected(101, -5, 2);
  const delta = [2.4, -3.1, 0.6];
  const preview = Matrix4.multiplyByPoint(groupPreviewMatrix(model, delta), point, new Cartesian3());
  const selection = { region, points: [{ position: point, color: cloud.color }] };
  const transform = transformGroup(cloud, selection, delta, 1);
  const applied = Matrix4.multiplyByPoint(model, transform.groupPoints[0].destination, new Cartesian3());
  assert.ok(Cartesian3.equalsEpsilon(preview, applied, 0, 1e-10));
  assert.ok(Matrix4.equals(groupPreviewMatrix(model, null), model));
  assert.deepEqual(selection.points[0].position, expected(101, -5, 2));
  assert.equal(cloud.history.length, 0);
});

function pnts(positions, center = [0, 0, 0]) {
  const json = new TextEncoder().encode(JSON.stringify({
    POINTS_LENGTH: positions.length, POSITION: { byteOffset: 0 }, RTC_CENTER: center,
  }));
  const binary = positions.length * 12;
  const buffer = new ArrayBuffer(28 + json.length + binary);
  const data = new DataView(buffer);
  data.setUint32(0, 0x706e7473, false);
  data.setUint32(4, 1, true);
  data.setUint32(12, json.length, true);
  data.setUint32(16, binary, true);
  new Uint8Array(buffer, 28, json.length).set(json);
  positions.flat().forEach((value, i) => data.setFloat32(28 + json.length + i * 4, value, true));
  return buffer;
}

test('TC-13: группа охватывает несколько тайлов, исключает точки вне сферы и пропускает обзорную копию', async () => {
  const translation = Matrix4.toArray(Matrix4.fromTranslation(expected(100)));
  const box = [0, 0, 0, 3, 0, 0, 0, 3, 0, 0, 0, 3];
  const source = {
    'tileset.json': { root: {
      transform: translation, refine: 'REPLACE', content: { uri: 'preview.pnts' }, children: [
        { refine: 'ADD', boundingVolume: { box }, content: { uri: 'west.pnts' } },
        { refine: 'ADD', content: { uri: 'east.pnts' } },
        { refine: 'ADD', boundingVolume: { box: [80, ...box.slice(1)] }, content: { uri: 'far.pnts' } },
      ],
    } },
    'west.pnts': pnts([[-2, 0, 0], [1, 2, 1]]),
    'east.pnts': pnts([[0, 1, 0], [2, 2, 0]], [1, 0, 0]),
  };
  const requests = [];
  const request = async (url) => {
    const name = new URL(url).pathname.slice(1);
    requests.push(name);
    return { ok: name in source, json: async () => source[name], arrayBuffer: async () => source[name] };
  };
  const points = await collectGroupPoints('https://stand.test/tileset.json', region, cloud, new AbortController().signal, request);
  assert.deepEqual(points.map(point => point.position).sort((a, b) => a.x - b.x), [expected(98), expected(101, 1)]);
  assert.deepEqual(requests, ['tileset.json', 'west.pnts', 'east.pnts']);
  const cancelled = AbortSignal.abort();
  await assert.rejects(collectGroupPoints('https://stand.test/tileset.json', region, cloud, cancelled, request),
    { name: 'AbortError' });
});

test('TC-14/15: перенос и масштаб меняют координаты всей группы, отмена восстанавливает каждое состояние', () => {
  const points = [
    { position: expected(98) },
    { position: expected(101, 1), color: '#ff0000' },
  ];
  const moved = editCloud(cloud, 'group', transformGroup(cloud, { points, region }, [0, 0, 5], 1));
  assert.deepEqual(moved.groupPoints.map(point => point.destination), [expected(98, 0, 5), expected(101, 1, 5)]);
  const reselected = moved.groupPoints.map(marker => ({ marker, position: marker.destination, color: marker.color }));
  const scaled = editCloud(moved, 'group', transformGroup(moved, {
    points: reselected, region: { ...region, z: 5 },
  }, [0, 0, 0], 2));
  assert.deepEqual(scaled.groupPoints.map(point => point.destination), [expected(96, 0, 5), expected(102, 2, 5)]);
  assert.equal(scaled.groupPoints[1].color, '#ff0000');
  assert.deepEqual(scaled.groupRegions, [region]);
  const style = new Cesium3DTileStyle(pointStyle(scaled));
  assert.match(style.getShowShaderFunction('showPoint', { POSITION_ABSOLUTE: 'worldPoint' }, {}), /distance\(worldPoint,/);
  assert.deepEqual(undoCloudEdit(scaled).groupPoints, moved.groupPoints);
  assert.deepEqual(resetCloudEdits(scaled).groupPoints, []);
  assert.deepEqual(resetCloudEdits(scaled).groupRegions, []);
});

test('TC-16: пустой, нулевой, отрицательный и единичный масштабы не создают исправлений', () => {
  for (const value of ['', '0', '-2', '1', 'Infinity', 'abc']) assert.equal(parseGroupScale(value), null);
  assert.equal(parseGroupScale('0.5'), 0.5);
  assert.equal(parseGroupScale('2'), 2);
});

test('TC-17: скрытие и окрашивание перемещённых точек обратимы и сохраняют соседний слой', () => {
  const other = { ...cloud, id: 'other' };
  const points = [{ position: expected(101) }, { position: expected(102) }];
  const moved = editCloud(cloud, 'group', transformGroup(cloud, { region, points }, [0, 0, 5], 1));
  const spot = { x: 101, y: 0, z: 5, r: 0.4 };
  const colored = editCloud(moved, 'color', { ...spot, color: '#00ff00' });
  const deleted = editCloud(colored, 'delete', spot);
  assert.equal(deleted.groupPoints[0].hidden, true);
  assert.equal(deleted.groupPoints[1].hidden, undefined);
  assert.equal(undoCloudEdit(deleted).groupPoints[0].color, '#00ff00');
  assert.deepEqual(other.history, []);
});
