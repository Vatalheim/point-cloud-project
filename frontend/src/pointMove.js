// py3dtiles emits PNTS with float32 POSITION coordinates in each tile's local frame.
export function readPntsPositions(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 28 || view.getUint32(0, false) !== 0x706e7473 || view.getUint32(4, true) !== 1) {
    throw new Error("Плитка не содержит поддерживаемого облака PNTS.");
  }
  const jsonLength = view.getUint32(12, true);
  const binaryLength = view.getUint32(16, true);
  const binaryStart = 28 + jsonLength;
  if (binaryStart + binaryLength > view.byteLength) throw new Error("Плитка PNTS повреждена.");
  const table = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 28, jsonLength)).trim());
  const start = table.POSITION?.byteOffset;
  const count = table.POINTS_LENGTH;
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(count) || count < 1 ||
      start + count * 12 > binaryLength) {
    throw new Error("Плитка не содержит поддерживаемых координат POSITION.");
  }

  const center = Array.isArray(table.RTC_CENTER) ? table.RTC_CENTER : [0, 0, 0];
  return {
    count,
    center,
    read(index, result) {
      const offset = binaryStart + start + index * 12;
      result.x = view.getFloat32(offset, true);
      result.y = view.getFloat32(offset + 4, true);
      result.z = view.getFloat32(offset + 8, true);
      return result;
    },
  };
}

export function nearestPntsPoint(buffer, position, rtcOffset) {
  const { count, center, read } = readPntsPositions(buffer);
  rtcOffset.x = center[0];
  rtcOffset.y = center[1];
  rtcOffset.z = center[2];
  let minimum = Infinity;
  let closest;
  const point = {};
  for (let index = 0; index < count; index++) {
    const { x, y, z } = read(index, point);
    const distance = (x + rtcOffset.x - position.x) ** 2 +
      (y + rtcOffset.y - position.y) ** 2 + (z + rtcOffset.z - position.z) ** 2;
    if (distance < minimum) {
      minimum = distance;
      closest = { x, y, z };
    }
  }
  if (!closest) throw new Error("В плитке не удалось найти выбранную точку.");
  return closest;
}

export function parsePointDelta(fields) {
  if (fields.some(value => value.trim() === "")) return null;
  const values = fields.map(Number);
  return values.every(Number.isFinite) ? values : null;
}

export function axisDragDelta(start, end, axisStart, axisEnd, axisLength) {
  const x = axisEnd.x - axisStart.x;
  const y = axisEnd.y - axisStart.y;
  const lengthSquared = x * x + y * y;
  if (lengthSquared < 64) return null;
  return axisLength * ((end.x - start.x) * x + (end.y - start.y) * y) / lengthSquared;
}
