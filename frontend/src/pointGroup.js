import { Cartesian3, Matrix4 } from 'cesium';
import { readPntsPositions } from './pointMove.js';

const MAX_SELECTED_POINTS = 50_000;

export function insideRadius(point, { x, y, z, r }) {
  return (point.x - x) ** 2 + (point.y - y) ** 2 + (point.z - z) ** 2 <= r ** 2;
}

function intersectsRadius(box, matrix, region) {
  if (!box) return true;
  const [x, y, z, ...axes] = box;
  const center = Matrix4.multiplyByPoint(matrix, new Cartesian3(x, y, z), new Cartesian3());
  const extent = new Cartesian3();
  for (let index = 0; index < axes.length; index += 3) {
    const axis = Matrix4.multiplyByPointAsVector(
      matrix, Cartesian3.fromArray(axes, index), new Cartesian3(),
    );
    extent.x += Math.abs(axis.x);
    extent.y += Math.abs(axis.y);
    extent.z += Math.abs(axis.z);
  }
  return Math.max(0, Math.abs(region.x - center.x) - extent.x) ** 2 +
    Math.max(0, Math.abs(region.y - center.y) - extent.y) ** 2 +
    Math.max(0, Math.abs(region.z - center.z) - extent.z) ** 2 <= region.r ** 2;
}

async function getTile(url, signal, request) {
  const response = await request(url.href, { signal });
  if (!response.ok) throw new Error('Не удалось прочитать тайлы для выделения группы.');
  return response;
}

export async function collectGroupPoints(url, region, cloud, signal, request = fetch) {
  const rootUrl = new URL(url);
  const sourceTiles = [];
  async function visit(tile, base, parentMatrix, inheritedRefine) {
    signal.throwIfAborted();
    const matrix = tile.transform
      ? Matrix4.multiply(parentMatrix, Matrix4.fromArray(tile.transform), new Matrix4())
      : parentMatrix;
    if (!intersectsRadius(tile.boundingVolume?.box, matrix, region)) return;
    const refine = tile.refine ?? inheritedRefine;
    const uri = tile.content?.uri ?? tile.content?.url;
    const children = tile.children ?? [];
    if (uri) {
      const content = new URL(uri, base);
      if (content.origin !== rootUrl.origin) throw new Error('Тайл группы расположен вне сервера облаков.');
      if (content.pathname.endsWith('.json')) {
        const external = await (await getTile(content, signal, request)).json();
        await visit(external.root, content, matrix, refine);
      } else if (refine !== 'REPLACE' || children.length === 0) {
        // The py3dtiles REPLACE root is a preview of the same points in its children.
        sourceTiles.push({ content, matrix });
      }
    }
    for (const child of children) await visit(child, base, matrix, refine);
  }

  const tileset = await (await getTile(rootUrl, signal, request)).json();
  await visit(tileset.root, rootUrl, Matrix4.IDENTITY, 'REPLACE');
  const points = [];
  const hidden = [...cloud.deletedSpots, ...(cloud.groupRegions ?? [])];
  const moved = new Map();
  for (const marker of cloud.movedPoints ?? []) {
    const key = [marker.local.x, marker.local.y, marker.local.z].join(',');
    const origins = moved.get(key) ?? [];
    origins.push(marker.origin);
    moved.set(key, origins);
  }
  const recentColors = [...cloud.coloredSpots].reverse();
  const add = (point) => {
    if (points.length === MAX_SELECTED_POINTS) {
      throw new Error('В радиусе больше 50 000 точек. Уменьшите радиус и повторите выделение.');
    }
    points.push(point);
  };
  for (const marker of [...(cloud.movedPoints ?? []), ...(cloud.groupPoints ?? [])]) {
    if (!marker.hidden && insideRadius(marker.destination, region)) {
      add({ marker, position: marker.destination, color: marker.color });
    }
  }
  let nextTile = 0;
  async function readTile() {
    while (nextTile < sourceTiles.length) {
      signal.throwIfAborted();
      const { content, matrix } = sourceTiles[nextTile++];
      const buffer = await (await getTile(content, signal, request)).arrayBuffer();
      signal.throwIfAborted();
      const tile = readPntsPositions(buffer);
      const center = Cartesian3.fromArray(tile.center);
      const local = new Cartesian3();
      const position = new Cartesian3();
      for (let i = 0; i < tile.count; i++) {
        tile.read(i, local);
        const { x, y, z } = local;
        Cartesian3.add(local, center, position);
        Matrix4.multiplyByPoint(matrix, position, position);
        if (!insideRadius(position, region) || hidden.some(spot => insideRadius(position, spot))) continue;
        if (moved.size && moved.get(`${x},${y},${z}`)?.some(origin => Cartesian3.distanceSquared(position, origin) < 4)) continue;
        add({
          position: Cartesian3.clone(position),
          color: recentColors.find(spot => insideRadius(position, spot))?.color,
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, sourceTiles.length) }, readTile));
  return points;
}

export function groupPreviewMatrix(groupModelMatrix, delta) {
  return Matrix4.multiplyByTranslation(
    groupModelMatrix, Cartesian3.fromArray(delta ?? [0, 0, 0]), new Matrix4(),
  );
}

export function transformGroup(cloud, { points, region }, delta, scale) {
  const [x, y, z] = delta;
  const markers = new Map();
  const added = [];
  for (const { marker, position, color } of points) {
    const destination = new Cartesian3(
      region.x + (position.x - region.x) * scale + x,
      region.y + (position.y - region.y) * scale + y,
      region.z + (position.z - region.z) * scale + z,
    );
    if (![destination.x, destination.y, destination.z].every(Number.isFinite)) {
      throw new Error('Смещение или масштаб выводит точки за допустимый диапазон координат.');
    }
    if (marker) markers.set(marker, { ...marker, destination });
    else added.push({ destination, color });
  }
  return {
    groupRegions: added.length > 0 ? [...(cloud.groupRegions ?? []), region] : cloud.groupRegions,
    movedPoints: (cloud.movedPoints ?? []).map(point => markers.get(point) ?? point),
    groupPoints: [...(cloud.groupPoints ?? []).map(point => markers.get(point) ?? point), ...added],
  };
}

export function parseGroupScale(value) {
  const factor = Number(value.trim());
  return Number.isFinite(factor) && factor > 0 && factor !== 1 ? factor : null;
}
