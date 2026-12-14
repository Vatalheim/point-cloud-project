import React, { useState } from 'react';
import { parseGroupScale } from './pointGroup';
import { parsePointDelta } from './pointMove';

export default function PointGroupControls({ count, onTransform, onEdit, onClear }) {
  const [values, setValues] = useState(['0', '0', '0']);
  const [scale, setScale] = useState('1');
  const [color, setColor] = useState('#ff0000');
  const delta = parsePointDelta(values);
  const factor = parseGroupScale(scale);

  return (
    <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
      <div role="status">Выделено точек: {count.toLocaleString('ru-RU')}</div>
      <div style={{ display: 'flex', gap: 6 }}>
        {['X', 'Y', 'Z'].map((axis, index) => (
          <label key={axis} style={{ flex: 1, minWidth: 0 }}>
            Δ{axis}, м
            <input type="number" step="any" value={values[index]} style={{ width: '100%', boxSizing: 'border-box' }}
              onChange={event => setValues(values.map((value, i) => i === index ? event.target.value : value))} />
          </label>
        ))}
      </div>
      <button type="button" disabled={!delta?.some(Boolean)} onClick={() => onTransform(delta, 1)}>
        Перенести группу
      </button>
      <label style={{ display: 'grid', gap: 3 }}>
        Коэффициент масштаба
        <input type="number" min="0" step="any" value={scale} onChange={event => setScale(event.target.value)} />
      </label>
      <button type="button" disabled={factor === null} onClick={() => onTransform([0, 0, 0], factor)}>
        Масштабировать группу
      </button>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        <label>Цвет группы <input type="color" value={color} onChange={event => setColor(event.target.value)} /></label>
        <button type="button" onClick={() => onEdit('color', color)}>Перекрасить</button>
        <button type="button" onClick={() => onEdit('delete')}>Скрыть группу</button>
        <button type="button" onClick={onClear}>Снять выделение</button>
      </div>
    </div>
  );
}
