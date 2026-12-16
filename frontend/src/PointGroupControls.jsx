import React, { useState } from 'react';
import { parseGroupScale } from './pointGroup';
import { parsePointDelta } from './pointMove';

const AXES = ['X', 'Y', 'Z'];
const SLIDER_LIMIT = 100;
const ZERO_DELTA = ['0', '0', '0'];

export default function PointGroupControls({ count, onPreview, onTransform, onEdit, onClear }) {
  const [values, setValues] = useState(ZERO_DELTA);
  const [scale, setScale] = useState('1');
  const [color, setColor] = useState('#ff0000');
  const delta = parsePointDelta(values);
  const factor = parseGroupScale(scale);

  function setDraft(next) {
    setValues(next);
    onPreview(parsePointDelta(next));
  }

  function changeAxis(index, value) {
    setDraft(values.map((current, i) => i === index ? value : current));
  }

  return (
    <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
      <div role="status">Выделено точек: {count.toLocaleString('ru-RU')}</div>
      <div>Жёлтые точки показывают перенос до применения. Ползунки: от −100 до +100 м; для других значений используйте поля.</div>
      {AXES.map((axis, index) => {
        const numeric = Number(values[index]);
        const position = Number.isFinite(numeric) ? Math.min(SLIDER_LIMIT, Math.max(-SLIDER_LIMIT, numeric)) : 0;
        return (
          <div key={axis} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 70px', alignItems: 'end', gap: 8 }}>
            <label style={{ display: 'grid', gap: 3, minWidth: 0 }}>
              Δ{axis}, м
              <input aria-label={'Смещение группы по ' + axis + ', ползунок'} type="range"
                min={-SLIDER_LIMIT} max={SLIDER_LIMIT} step={0.1} value={position}
                onChange={event => changeAxis(index, event.target.value)} style={{ width: '100%', margin: 0 }} />
            </label>
            <input aria-label={'Δ' + axis + ', м'} type="number" step="any" value={values[index]}
              onChange={event => changeAxis(index, event.target.value)} style={{ width: '100%', boxSizing: 'border-box' }} />
          </div>
        );
      })}
      <button type="button" disabled={values.every(value => value === '0')} onClick={() => setDraft(ZERO_DELTA)}>
        Обнулить смещение
      </button>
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
