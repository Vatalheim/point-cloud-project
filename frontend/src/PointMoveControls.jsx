import React, { useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import { axisDragDelta, parsePointDelta } from './pointMove';

const AXES = [
  { name: 'X', direction: Cesium.Cartesian3.UNIT_X, color: Cesium.Color.CORAL },
  { name: 'Y', direction: Cesium.Cartesian3.UNIT_Y, color: Cesium.Color.LIME },
  { name: 'Z', direction: Cesium.Cartesian3.UNIT_Z, color: Cesium.Color.DEEPSKYBLUE },
];

export default function PointMoveControls({ viewer, selected, onApply, onClear }) {
  const [fields, setFields] = useState(['0', '0', '0']);
  const draft = useRef(fields);
  const updateFields = (values) => {
    draft.current = values;
    setFields(values);
  };

  useEffect(() => {
    const { scene, camera, entities } = viewer;
    const origin = selected.world;
    const length = Math.max(0.5, Cesium.Cartesian3.distance(camera.positionWC, origin) * 0.075);
    const position = (result = new Cesium.Cartesian3()) => {
      const [x, y, z] = parsePointDelta(draft.current) ?? [0, 0, 0];
      return Cesium.Cartesian3.fromElements(origin.x + x, origin.y + y, origin.z + z, result);
    };
    const endpoint = (start, direction) => Cesium.Cartesian3.add(
      start, Cesium.Cartesian3.multiplyByScalar(direction, length, new Cesium.Cartesian3()), new Cesium.Cartesian3(),
    );
    const preview = entities.add({
      position: new Cesium.CallbackProperty((_, result) => position(result), false),
      point: { pixelSize: 9, color: Cesium.Color.YELLOW, outlineColor: Cesium.Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Infinity },
    });
    const handles = AXES.map(({ name, direction, color }) => entities.add({
      position: new Cesium.CallbackProperty(() => endpoint(position(), direction), false),
      point: { pixelSize: 12, color, disableDepthTestDistance: Infinity },
      label: { text: name, font: 'bold 16px sans-serif', fillColor: color, pixelOffset: new Cesium.Cartesian2(11, -9), disableDepthTestDistance: Infinity },
      polyline: {
        positions: new Cesium.CallbackProperty(() => {
          const start = position();
          return [start, endpoint(start, direction)];
        }, false),
        arcType: Cesium.ArcType.NONE,
        width: 3,
        material: color,
        depthFailMaterial: new Cesium.ColorMaterialProperty(color),
      },
    }));
    const canvas = scene.canvas;
    let drag;
    function canvasPoint(event) {
      const bounds = canvas.getBoundingClientRect();
      return new Cesium.Cartesian2(event.clientX - bounds.left, event.clientY - bounds.top);
    }
    function down(event) {
      if (event.button !== 0 || drag) return;
      const mouse = canvasPoint(event);
      const axis = handles.indexOf(scene.pick(mouse)?.id);
      if (axis < 0) return;
      // Take the axis projection before dragging so the scale stays fixed while preview moves.
      event.stopImmediatePropagation();
      event.preventDefault();
      const start = position();
      const a = scene.cartesianToCanvasCoordinates(start);
      const b = scene.cartesianToCanvasCoordinates(endpoint(start, AXES[axis].direction));
      if (!a || !b || axisDragDelta(mouse, mouse, a, b, length) === null) return;
      const previousInputs = scene.screenSpaceCameraController.enableInputs;
      scene.screenSpaceCameraController.enableInputs = false;
      drag = { axis, mouse, a, b, baseline: parsePointDelta(draft.current) ?? [0, 0, 0], previousInputs };
    }
    function move(event) {
      if (!drag) return;
      const distance = axisDragDelta(drag.mouse, canvasPoint(event), drag.a, drag.b, length);
      const next = drag.baseline.map((value, index) => String(index === drag.axis ? Math.round((value + distance) * 100) / 100 : value));
      updateFields(next);
    }
    function release() {
      if (!drag) return;
      if (!viewer.isDestroyed()) scene.screenSpaceCameraController.enableInputs = drag.previousInputs;
      drag = undefined;
    }
    canvas.addEventListener('pointerdown', down, true);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    return () => {
      release();
      canvas.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
      if (!viewer.isDestroyed()) {
        entities.remove(preview);
        handles.forEach(handle => entities.remove(handle));
      }
    };
  }, [selected, viewer]);

  const delta = parsePointDelta(fields);
  return (
    <div style={{ display: 'grid', gap: 6, fontSize: 12 }}>
      <div>Введите смещение вдоль осей ECEF или перетащите цветную ручку. Значения указаны в метрах.</div>
      <div style={{ display: 'flex', gap: 6 }}>
        {AXES.map(({ name }, index) => (
          <label key={name} style={{ flex: 1, minWidth: 0 }}>
            Δ{name}, м
            <input type="number" step="any" value={fields[index]} style={{ width: '100%', boxSizing: 'border-box' }}
              onChange={event => updateFields(fields.map((value, i) => i === index ? event.target.value : value))}
            />
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <button disabled={!delta?.some(Boolean)} onClick={() => onApply(delta)}>Применить перенос</button>
        <button onClick={onClear}>Снять выделение</button>
      </div>
    </div>
  );
}
