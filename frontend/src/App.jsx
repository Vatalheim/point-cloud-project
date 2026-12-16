import React, { useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import { describeCloudError, uploadCloud, validateCloudFile, waitForCloud } from './cloudUpload';
import PointMoveControls from './PointMoveControls';
import PointGroupControls from './PointGroupControls';
import { nearestPntsPoint } from './pointMove';
import { collectGroupPoints, groupPreviewMatrix, insideRadius, transformGroup } from './pointGroup';
import {
  DEFAULT_POINT_SIZE, POINT_SIZES, editCloud, focusTileset, pointStyle, resetCloudEdits, undoCloudEdit,
  renderOnDemandWhileWaiting, updateCloud, visiblePointCount,
} from './cloudScene';

Cesium.Ion.defaultAccessToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiIwZjE0YjBiYy1iNjZiLTQ5ZWQtOTBmOS0yODQxZjYyMGQ0ZGIiLCJpZCI6MjY5MDcsImlhdCI6MTcxMzQzOTMxMH0.O4RDeS46mL3ABENB4wHIbiFPdCj8ze1xYPUrDrRVs1Y';

const DEFAULT_COLORS = ["#00e5ff", "#ff0055", "#00ff66", "#ffaa00", "#9d00ff"];

export default function App() {
  const cesiumContainer = useRef(null);
  const viewerRef = useRef(null);
  const handlerRef = useRef(null);
  const fileInput = useRef(null);
  const uploadRequest = useRef(null);
  const errorDialog = useRef(null);
  const groupSelectionSequence = useRef(0);
  const groupHighlights = useRef(null);
  const groupPreview = useRef(null);

  // Список облаков. Теперь каждое облако хранит СВОИ удаленные и перекрашенные точки
  // { id, name, tileset, visible, color, pointCount, heightOffset, deletedSpots: [], coloredSpots: [], history: [] }
  const [clouds, setClouds] = useState([]);
  const [activeCloudId, setActiveCloudId] = useState(null); // ID выбранного облака для правки (ТЗ)

  const [file, setFile] = useState(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [uploadError, setUploadError] = useState(null);
  const [progress, setProgress] = useState(null);

  useEffect(() => () => uploadRequest.current?.abort(), []);

  useEffect(() => {
    if (uploadError) errorDialog.current?.showModal();
  }, [uploadError]);

  // Режим редактирования
  const [editMode, setEditMode] = useState(false);
  const [selectionMode, setSelectionMode] = useState("single");
  const [editAction, setEditAction] = useState("delete");
  const [brushRadius, setBrushRadius] = useState(3.0);
  const [brushColor, setBrushColor] = useState("#ff0000");
  const [selectedPoint, setSelectedPoint] = useState(null);
  const [selectedGroup, setSelectedGroup] = useState(null);

  // Инициализация глобуса
  useEffect(() => {
    if (!cesiumContainer.current) return;

    const esriImagery = new Cesium.UrlTemplateImageryProvider({
      url: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      maximumLevel: 19
    });

    const viewer = new Cesium.Viewer(cesiumContainer.current, {
      baseLayer: new Cesium.ImageryLayer(esriImagery),
      animation: false,
      timeline: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      infoBox: false,
      selectionIndicator: false,
    });

    viewer.scene.debugShowFramesPerSecond = true;
    viewer.scene.globe.depthTestAgainstTerrain = true;
    viewer.scene.globe.show = true;
    viewer.scene.skyAtmosphere.show = true;

    Cesium.createWorldTerrainAsync({ requestVertexNormals: true })
      .then(terrain => { if (!viewer.isDestroyed()) viewer.terrainProvider = terrain; })
      .catch(e => console.warn("Terrain error:", e));

    Cesium.createOsmBuildingsAsync()
      .then(buildings => {
        if (viewer.isDestroyed()) buildings.destroy();
        else viewer.scene.primitives.add(buildings);
      })
      .catch(e => console.warn("Buildings error:", e));

    viewerRef.current = viewer;

    return () => {
      if (viewer && !viewer.isDestroyed()) {
        viewer.destroy();
      }
    };
  }, []);

  const getFrontPointPosition = (viewer, screenPosition, cloud) => {
    if (!viewer.scene.pickPositionSupported) return undefined;
    let closestPoint = null;
    let minDistance = Infinity;
    const cameraPos = viewer.camera.positionWC;

    const offsets = [
      { x: 0, y: 0 },
      { x: -2, y: 0 }, { x: 2, y: 0 }, { x: 0, y: -2 }, { x: 0, y: 2 },
      { x: -3, y: -3 }, { x: 3, y: -3 }, { x: -3, y: 3 }, { x: 3, y: 3 },
      { x: -4, y: 0 }, { x: 4, y: 0 }, { x: 0, y: -4 }, { x: 0, y: 4 }
    ];

    for (const off of offsets) {
      const samplePos = new Cesium.Cartesian2(screenPosition.x + off.x, screenPosition.y + off.y);
      const picked = viewer.scene.pick(samplePos, 1, 1);
      const marker = picked?.id?.cloudId === cloud.id ? picked.id.marker : undefined;
      if (picked?.primitive !== cloud.tileset && !marker) continue;
      const pos = marker ? Cesium.Matrix4.multiplyByPoint(cloud.tileset.modelMatrix, marker.destination, new Cesium.Cartesian3())
        : viewer.scene.pickPosition(samplePos);
      if (Cesium.defined(pos)) {
        const dist = Cesium.Cartesian3.distance(cameraPos, pos);
        if (dist < minDistance) {
          minDistance = dist;
          closestPoint = { position: pos, content: picked.content, marker };
        }
      }
    }

    return closestPoint;
  };

  const updateCloudShaderStyle = (cloud) => {
    const toWorld = (point) => Cesium.Matrix4.multiplyByPoint(cloud.tileset.modelMatrix, point, new Cesium.Cartesian3());
    const transformSpot = (spot) => ({ ...spot, ...toWorld(spot) });
    const movedPoints = cloud.movedPoints?.map(move => ({
      local: move.local,
      world: toWorld(move.origin),
    }));
    cloud.tileset.style = new Cesium.Cesium3DTileStyle(pointStyle({
      ...cloud,
      movedPoints,
      deletedSpots: cloud.deletedSpots.map(transformSpot),
      coloredSpots: cloud.coloredSpots.map(transformSpot),
      groupRegions: cloud.groupRegions?.map(transformSpot),
    }));
  };

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !clouds.some(cloud => cloud.visible && (cloud.movedPoints?.length || cloud.groupPoints?.length))) return;
    const markers = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection({ blendOption: Cesium.BlendOption.OPAQUE }));
    for (const cloud of clouds) {
      if (!cloud.visible) continue;
      for (const move of [...(cloud.movedPoints ?? []), ...(cloud.groupPoints ?? [])]) {
        if (move.hidden) continue;
        markers.add({
          id: { cloudId: cloud.id, marker: move },
          position: Cesium.Matrix4.multiplyByPoint(cloud.tileset.modelMatrix, move.destination, new Cesium.Cartesian3()),
          pixelSize: cloud.pointSize,
          color: Cesium.Color.fromCssColorString(move.color ?? cloud.color),
        });
      }
    }
    return () => {
      if (!viewer.isDestroyed()) viewer.scene.primitives.remove(markers);
    };
  }, [clouds]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const cloud = clouds.find(item => item.id === selectedGroup?.cloudId);
    if (groupPreview.current?.selection !== selectedGroup) groupPreview.current = null;
    if (!viewer || !cloud?.visible) return;
    const delta = groupPreview.current?.delta ?? null;
    const highlights = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection({
      blendOption: Cesium.BlendOption.OPAQUE,
      modelMatrix: groupPreviewMatrix(cloud.tileset.modelMatrix, delta),
    }));
    groupHighlights.current = { selection: selectedGroup, highlights, cloud, viewer };
    for (const { position } of selectedGroup.points) {
      highlights.add({
        id: { cloudId: cloud.id, marker: { destination: position } },
        position,
        pixelSize: Math.max(cloud.pointSize + 2, 4),
        color: Cesium.Color.YELLOW,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
    return () => {
      if (groupHighlights.current?.highlights === highlights) groupHighlights.current = null;
      if (!viewer.isDestroyed()) viewer.scene.primitives.remove(highlights);
    };
  }, [clouds, selectedGroup]);

  // Клик по точкам: теперь применяем к ВЫБРАННОМУ (активному) облаку
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;

    if (handlerRef.current) {
      handlerRef.current.destroy();
      handlerRef.current = null;
    }

    let request;
    if (editMode && clouds.length > 0) {
      const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

      handler.setInputAction(async (movement) => {
        const activeCloud = clouds.find(c => c.id === activeCloudId) || clouds[0];
        if (!activeCloud?.visible) return;
        if (selectionMode === 'single' && editAction === 'move' && selectedPoint) return;
        const hit = getFrontPointPosition(viewer, movement.position, activeCloud);
        const cartesian = hit?.position;
        if (selectionMode === 'brush') {
          request?.abort();
          setSelectedGroup(null);
          if (!hit) {
            setStatusMsg('Нажмите на точку видимого активного слоя.');
            return;
          }
          const controller = new AbortController();
          request = controller;
          const inverse = Cesium.Matrix4.inverseTransformation(activeCloud.tileset.modelMatrix, new Cesium.Matrix4());
          const center = Cesium.Matrix4.multiplyByPoint(inverse, cartesian, new Cesium.Cartesian3());
          const region = { ...center, r: brushRadius };
          setStatusMsg('Выделяю точки в заданном радиусе…');
          try {
            const points = await collectGroupPoints(activeCloud.tilesetUrl, region, activeCloud, controller.signal);
            if (controller.signal.aborted) return;
            if (points.length) {
              setSelectedGroup({ id: ++groupSelectionSequence.current, cloudId: activeCloud.id, region, points });
            }
            setStatusMsg(points.length ? '' : 'В этом радиусе нет видимых точек.');
          } catch (error) {
            if (!controller.signal.aborted) {
              controller.abort();
              setStatusMsg(error.message);
            }
          }
          return;
        }

        if (editAction === 'move' && hit) {
          if (hit.marker) {
            setSelectedPoint({ cloudId: activeCloud.id, world: cartesian, marker: hit.marker });
            return;
          }
          request?.abort();
          const controller = new AbortController();
          request = controller;
          try {
            const content = hit.content;
            if (!content?.url || !content.tile?.computedTransform) throw new Error("Не удалось определить тайл выбранной точки.");
            const transform = Cesium.Matrix4.clone(content.tile.computedTransform);
            const inverse = Cesium.Matrix4.inverse(transform, new Cesium.Matrix4());
            const tilePosition = Cesium.Matrix4.multiplyByPoint(inverse, cartesian, new Cesium.Cartesian3());
            const response = await fetch(content.url, { signal: controller.signal });
            if (!response.ok) throw new Error("Не удалось прочитать координаты точки из тайла.");
            const center = new Cesium.Cartesian3();
            const local = nearestPntsPoint(await response.arrayBuffer(), tilePosition, center);
            if (controller.signal.aborted) return;
            const world = Cesium.Matrix4.multiplyByPoint(
              transform, Cesium.Cartesian3.add(local, center, new Cesium.Cartesian3()), new Cesium.Cartesian3(),
            );
            setSelectedPoint({ cloudId: activeCloud.id, local, world });
            setStatusMsg("Точка выбрана. Задайте смещение и примените перенос.");
          } catch (error) {
            if (!controller.signal.aborted) setStatusMsg(error.message);
          }
          return;
        }

        if (Cesium.defined(cartesian)) {
          const inverse = Cesium.Matrix4.inverseTransformation(activeCloud.tileset.modelMatrix, new Cesium.Matrix4());
          const position = Cesium.Matrix4.multiplyByPoint(inverse, cartesian, new Cesium.Cartesian3());
          const spot = { ...position, r: 0.35, color: brushColor };

          setClouds(prev => prev.map(cloud => {
            if (cloud.id !== activeCloud.id) return cloud;
            const next = editCloud(cloud, editAction, spot);
            updateCloudShaderStyle(next);
            return next;
          }));
          setStatusMsg(editAction === "delete" ? "Точки скрыты." : "Точки перекрашены.");
        } else {
          setStatusMsg("Клик мимо облака точек");
        }
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

      handlerRef.current = handler;
    }

    return () => {
      request?.abort();
      if (handlerRef.current && !handlerRef.current.isDestroyed()) {
        handlerRef.current.destroy();
        handlerRef.current = null;
      }
    };
  }, [editMode, selectionMode, editAction, brushRadius, brushColor, clouds, activeCloudId, selectedPoint]);

  const applyCloudEdit = (operation) => {
    if (!activeCloud?.history.length) return;
    setSelectedPoint(null);
    setSelectedGroup(null);
    setClouds(prev => prev.map(cloud => {
      if (cloud.id !== activeCloud.id) return cloud;
      const next = operation(cloud);
      updateCloudShaderStyle(next);
      return next;
    }));
  };

  const applyPointMove = ([x, y, z]) => {
    if (!activeCloud?.visible || selectedPoint?.cloudId !== activeCloud.id) return;
    const { world, local, marker } = selectedPoint;
    const inverse = Cesium.Matrix4.inverseTransformation(activeCloud.tileset.modelMatrix, new Cesium.Matrix4());
    const origin = Cesium.Matrix4.multiplyByPoint(inverse, world, new Cesium.Cartesian3());
    const destination = Cesium.Cartesian3.add(origin, new Cesium.Cartesian3(x, y, z), new Cesium.Cartesian3());
    const changed = marker ? editCloud(activeCloud, 'group', {
      movedPoints: (activeCloud.movedPoints ?? []).map(point => point === marker ? { ...point, destination } : point),
      groupPoints: (activeCloud.groupPoints ?? []).map(point => point === marker ? { ...point, destination } : point),
    }) : editCloud(activeCloud, 'move', {
      local, origin, destination,
      color: [...activeCloud.coloredSpots].reverse().find(spot => insideRadius(origin, spot))?.color,
    });
    updateCloudShaderStyle(changed);
    setClouds(prev => prev.map(cloud => cloud.id === changed.id ? changed : cloud));
    setSelectedPoint(null);
    setStatusMsg("Точка перенесена. Перенос можно отменить.");
  };

  const saveGroupEdit = (type, edit, message) => {
    if (!activeCloud?.visible || selectedGroup?.cloudId !== activeCloud.id) return;
    const changed = editCloud(activeCloud, type, edit);
    updateCloudShaderStyle(changed);
    setClouds(prev => prev.map(cloud => cloud.id === changed.id ? changed : cloud));
    setSelectedGroup(null);
    setStatusMsg(message);
  };

  const previewGroupTranslation = (delta) => {
    groupPreview.current = { selection: selectedGroup, delta };
    const entry = groupHighlights.current;
    if (!entry || entry.selection !== selectedGroup || entry.viewer.isDestroyed()) return;
    entry.highlights.modelMatrix = groupPreviewMatrix(entry.cloud.tileset.modelMatrix, delta);
    entry.viewer.scene.requestRender();
  };

  const applyGroupTransform = (delta, scale) => {
    if (!activeCloud?.visible || selectedGroup?.cloudId !== activeCloud.id) return;
    try {
      const edit = transformGroup(activeCloud, selectedGroup, delta, scale);
      saveGroupEdit('group', edit, scale === 1 ? 'Группа перенесена.' : 'Масштаб группы изменён.');
    } catch (error) {
      setStatusMsg(error.message);
    }
  };
  const renameCloud = (id, name) => {
    setClouds(prev => updateCloud(prev, id, { name }));
  };

  const setCloudHeightOffset = (tileset, offsetMeters) => {
    if (!tileset) return;
    const cartographic = Cesium.Cartographic.fromCartesian(tileset.boundingSphere.center);
    const surface = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, 0.0);
    const offset = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, offsetMeters);
    const translation = Cesium.Cartesian3.subtract(offset, surface, new Cesium.Cartesian3());
    tileset.modelMatrix = Cesium.Matrix4.fromTranslation(translation);
  };

  const selectCloudFile = (selectedFile) => {
    if (uploadRequest.current) return;
    const error = validateCloudFile(selectedFile);
    setFileError(error);
    setFile(error ? null : selectedFile || null);
    setStatusMsg("");
  };

  const handleUpload = async () => {
    if (!file || uploadRequest.current) return;
    const controller = new AbortController();
    uploadRequest.current = controller;
    setIsLoading(true);
    setStatusMsg("");
    setProgress({ message: "Отправка файла…", percent: null });
    let stage = "upload";
    // Avoid rendering unchanged frames while tiles are being generated.
    const restoreRendering = renderOnDemandWhileWaiting(viewerRef.current);

    try {
      const uploadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      const taskId = await uploadCloud(file, uploadSignal);
      stage = "conversion";
      setProgress({ message: "В очереди", percent: 0 });
      const data = await waitForCloud(taskId, (message, percent) => {
        setProgress({ message, percent });
      }, controller.signal);
      restoreRendering();
      stage = "render";
      setProgress({ message: "Отрисовка в сцене…", percent: 100 });
      await addCloudToScene(taskId, file.name, data.tileset_url, data.point_count || 0);
      if (controller.signal.aborted) return;
      setFile(null);
      setStatusMsg(`Облако «${file.name}» добавлено на сцену.`);
    } catch (error) {
      if (controller.signal.aborted) return;
      setUploadError(describeCloudError(stage, error));
    } finally {
      restoreRendering();
      uploadRequest.current = null;
      if (!controller.signal.aborted) {
        setProgress(null);
        setIsLoading(false);
      }
    }
  };

  const addCloudToScene = async (id, name, tilesetUrl, pointCount) => {
    const viewer = viewerRef.current;
    const tileset = await Cesium.Cesium3DTileset.fromUrl(tilesetUrl, {
      // Large clouds show coarser tiles in overview and refine as the camera gets closer.
      maximumScreenSpaceError: pointCount >= 10_000_000 ? 96 : 16,
    });
    if (!viewer || viewer.isDestroyed()) {
      tileset.destroy();
      throw new Error("3D-сцена недоступна.");
    }

    const color = DEFAULT_COLORS[clouds.length % DEFAULT_COLORS.length];
    const cloud = {
      id,
      name,
      tileset,
      tilesetUrl: new URL(tilesetUrl, window.location.href).href,
      visible: true,
      color,
      pointSize: DEFAULT_POINT_SIZE,
      pointCount,
      heightOffset: 0,
      deletedSpots: [],
      coloredSpots: [],
      movedPoints: [],
      groupPoints: [],
      groupRegions: [],
      history: [],
    };
    updateCloudShaderStyle(cloud);
    viewer.scene.primitives.add(tileset);
    setSelectedGroup(null);
    setClouds(prev => [...prev, cloud]);
    setActiveCloudId(id);
    focusCloud(tileset);
  };

  const setCloudVisibility = (cloud, visible) => {
    if (!visible && selectedPoint?.cloudId === cloud.id) setSelectedPoint(null);
    if (!visible && selectedGroup?.cloudId === cloud.id) setSelectedGroup(null);
    cloud.tileset.show = visible;
    setClouds(prev => updateCloud(prev, cloud.id, { visible }));
  };

  const changeDisplayStyle = (id, settings) => {
    setClouds(prev => prev.map(cloud => {
      if (cloud.id !== id) return cloud;
      const next = { ...cloud, ...settings };
      updateCloudShaderStyle(next);
      return next;
    }));
  };

  const changeHeight = (id, newHeight) => {
    const val = parseFloat(newHeight) || 0;
    if (selectedPoint?.cloudId === id) setSelectedPoint(null);
    if (selectedGroup?.cloudId === id) setSelectedGroup(null);
    setClouds(prev => prev.map(c => {
      if (c.id === id) {
        setCloudHeightOffset(c.tileset, val);
        if (c.history.length) updateCloudShaderStyle(c);
        return { ...c, heightOffset: val };
      }
      return c;
    }));
  };

  const removeCloud = (id) => {
    if (selectedPoint?.cloudId === id) setSelectedPoint(null);
    if (selectedGroup?.cloudId === id) setSelectedGroup(null);
    const cloudToRemove = clouds.find(c => c.id === id);
    if (cloudToRemove && viewerRef.current) {
      viewerRef.current.scene.primitives.remove(cloudToRemove.tileset);
    }
    const remaining = clouds.filter(c => c.id !== id);
    setClouds(remaining);
    if (activeCloudId === id) {
      setActiveCloudId(remaining[0]?.id ?? null);
    }
  };

  const focusCloud = (tileset) => {
    if (viewerRef.current && tileset) {
      void focusTileset(viewerRef.current, tileset, Cesium.HeadingPitchRange)
        .catch(() => setStatusMsg("Не удалось переместить камеру к облаку."));
    }
  };

  const totalVisiblePoints = visiblePointCount(clouds);
  const activeCloud = clouds.find(c => c.id === activeCloudId) || clouds[0];

  return (
    <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#000' }}>
      <div ref={cesiumContainer} style={{ width: '100%', height: '100%' }} />

      <aside aria-label="Управление облаками точек" style={{
        position: 'absolute', top: 20, left: 20, width: 'min(412px, calc(100% - 40px))',
        boxSizing: 'border-box', maxHeight: 'calc(100% - 40px)', overflowY: 'auto',
        background: 'rgba(255, 255, 255, 0.85)', padding: '16px', borderRadius: '10px',
        zIndex: 999, boxShadow: '0 8px 24px rgba(0,0,0,0.3)', fontFamily: 'system-ui, sans-serif'
      }}>
        <h3 style={{ margin: '0 0 8px 0', fontSize: '16px', color: '#111' }}>
          ☁️ Управление облаками точек
        </h3>

        <div style={{ background: '#e9ecef', padding: '6px 10px', borderRadius: '6px', fontSize: '12px', fontWeight: 'bold', color: '#333', marginBottom: '12px' }}>
          📊 Всего точек в сцене: {totalVisiblePoints.toLocaleString('ru-RU')}
        </div>

        {/* Загрузка */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingBottom: '12px', borderBottom: '1px solid #ddd' }}>
          <strong style={{ fontSize: '13px' }}>Загрузка LAS/LAZ</strong>
          <div
            onDragOver={event => event.preventDefault()}
            onDrop={event => {
              event.preventDefault();
              selectCloudFile(event.dataTransfer.files[0]);
            }}
            style={{
              display: 'flex', alignItems: 'center', gap: '10px', padding: '8px', borderRadius: '6px',
              background: fileError ? '#fff1f2' : '#f1f5f9', border: `1px solid ${fileError ? '#b91c1c' : '#dbe3eb'}`,
            }}
          >
            <input ref={fileInput} type="file" accept=".las,.laz" hidden disabled={isLoading}
              onChange={event => {
                if (event.target.files.length) selectCloudFile(event.target.files[0]);
                event.target.value = "";
              }}
            />
            <button type="button" onClick={() => fileInput.current.click()} disabled={isLoading} style={{ flexShrink: 0 }}>
              Выбрать файл
            </button>
            <span title={file?.name} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px' }}>
              {file?.name ?? "Файл не выбран"}
            </span>
          </div>
          <span style={{ fontSize: '12px' }}>Или перетащите файл в область выбора</span>
          <button 
            onClick={handleUpload} 
            disabled={!file || isLoading}
            style={{ 
              padding: '8px', 
              cursor: file && !isLoading ? 'pointer' : 'not-allowed', 
              background: !file || isLoading ? '#d9e2ec' : '#1557d5',
              color: !file || isLoading ? '#334155' : '#fff', border: 'none', borderRadius: '5px', fontWeight: 'bold'
            }}
          >
            Загрузить на сцену
          </button>
          <div aria-live="polite" style={{ minHeight: '38px', fontSize: '12px', overflowWrap: 'anywhere' }}>
            {fileError && <span style={{ color: '#b91c1c' }}>{fileError}</span>}
            {progress && (
              <>
                <span>{progress.message}{progress.percent === null ? "" : ` ${progress.message === "Идёт нарезка тайлов…" ? "≈" : ""}${progress.percent}%`}</span>
                <progress aria-label="Ход обработки файла" max={100} value={progress.percent ?? undefined} style={{ display: 'block', width: '100%' }} />
              </>
            )}
          </div>
          <button type="button" onClick={() => focusCloud(activeCloud.tileset)} disabled={!activeCloud?.visible}>
            Прилететь к облаку
          </button>
          {activeCloud && (
            <details>
              <summary style={{ cursor: 'pointer', fontSize: '13px' }}>Настройки отображения</summary>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', paddingTop: '8px', fontSize: '12px' }}>
                <label>Размер точек{" "}
                  <select value={activeCloud.pointSize} onChange={event => changeDisplayStyle(activeCloud.id, { pointSize: Number(event.target.value) })}>
                    {POINT_SIZES.map(size => <option key={size} value={size}>{size} пикс.</option>)}
                  </select>
                </label>
                <label>Цвет точек{" "}
                  <input type="color" value={activeCloud.color} onChange={event => changeDisplayStyle(activeCloud.id, { color: event.target.value })} />
                </label>
              </div>
            </details>
          )}
        </div>

        {/* Инструмент правки точек */}
        <div style={{ padding: '12px 0', borderBottom: '1px solid #ddd' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
            <div>
              <span style={{ fontSize: '13px', fontWeight: 'bold' }}>Правка точек: </span>
              {activeCloud && (
                <span style={{ fontSize: '11px', color: '#007bff', fontWeight: 'bold' }}>
                  ({activeCloud.name})
                </span>
              )}
            </div>
            <button
              onClick={() => { setSelectedPoint(null); setSelectedGroup(null); setEditMode(!editMode); }}
              disabled={!activeCloud && !editMode}
              style={{
                padding: '4px 10px', borderRadius: '4px', border: 'none', cursor: 'pointer',
                fontWeight: 'bold', fontSize: '12px', background: editMode ? '#dc3545' : '#28a745', color: '#fff'
              }}
            >
              {editMode ? "Выключить" : "Включить"}
            </button>
          </div>

          {editMode && (
            <div style={{ background: '#f8f9fa', padding: '10px', borderRadius: '6px', display: 'flex', flexDirection: 'column', gap: '8px', border: '1px solid #e9ecef' }}>
              
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  aria-pressed={selectionMode === 'single'}
                  onClick={() => { setSelectedGroup(null); setSelectionMode('single'); }}
                  style={{
                    flex: 1, padding: '5px', fontSize: '11px', borderRadius: '4px', border: 'none', cursor: 'pointer',
                    fontWeight: selectionMode === 'single' ? 'bold' : 'normal',
                    background: selectionMode === 'single' ? '#007bff' : '#dee2e6',
                    color: selectionMode === 'single' ? '#fff' : '#333'
                  }}
                >
                  Одна точка
                </button>
                <button
                  aria-pressed={selectionMode === 'brush'}
                  onClick={() => { setSelectedPoint(null); setSelectionMode('brush'); }}
                  style={{
                    flex: 1, padding: '5px', fontSize: '11px', borderRadius: '4px', border: 'none', cursor: 'pointer',
                    fontWeight: selectionMode === 'brush' ? 'bold' : 'normal',
                    background: selectionMode === 'brush' ? '#007bff' : '#dee2e6',
                    color: selectionMode === 'brush' ? '#fff' : '#333'
                  }}
                >
                  По радиусу
                </button>
              </div>

              {selectionMode === 'single' && <div style={{ display: 'flex', gap: '16px', fontSize: '12px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                  <input type="radio" name="editAction" value="delete" checked={editAction === 'delete'} onChange={() => { setSelectedPoint(null); setEditAction('delete'); }} />
                  Скрыть
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                  <input type="radio" name="editAction" value="color" checked={editAction === 'color'} onChange={() => { setSelectedPoint(null); setEditAction('color'); }} />
                  Перекрасить
                </label>
                <label>
                  <input type="radio" name="editAction" value="move" checked={editAction === 'move'} onChange={() => setEditAction('move')} />
                  Перенести
                </label>
              </div>}

              {selectionMode === 'single' && editAction === 'move' && (selectedPoint && activeCloud?.visible && activeCloud.id === selectedPoint.cloudId ? (
                <PointMoveControls viewer={viewerRef.current} selected={selectedPoint}
                  onApply={applyPointMove} onClear={() => setSelectedPoint(null)} />
              ) : <div style={{ fontSize: 12 }}>Нажмите на точку видимого активного слоя.</div>)}

              {selectionMode === 'brush' && (
                <>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                    Радиус, м
                    <input type="range" min="1" max="15" step="1"
                      value={brushRadius}
                      onChange={event => { setSelectedGroup(null); setBrushRadius(Number(event.target.value)); }}
                      style={{ flex: 1 }} />
                    <span aria-hidden="true">{brushRadius}</span>
                  </label>
                  {selectedGroup && activeCloud?.visible && activeCloud.id === selectedGroup.cloudId ? (
                    <PointGroupControls key={selectedGroup.id} count={selectedGroup.points.length}
                      onPreview={previewGroupTranslation}
                      onTransform={applyGroupTransform}
                      onEdit={(type, color) => saveGroupEdit(type, { ...selectedGroup.region, color },
                        type === 'delete' ? 'Группа скрыта.' : 'Группа перекрашена.')}
                      onClear={() => setSelectedGroup(null)} />
                  ) : <div style={{ fontSize: 12 }}>Нажмите на облако, чтобы подсветить точки в радиусе.</div>}
                </>
              )}

              {selectionMode === 'single' && editAction === 'color' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' }}>
                  <span>Цвет:</span>
                  <input type="color" value={brushColor} onChange={(e) => setBrushColor(e.target.value)} style={{ border: 'none', background: 'transparent', cursor: 'pointer' }} />
                </div>
              )}

              {/* Кнопки Undo / Сброс конкретно для активного облака */}
              <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                <button
                  onClick={() => applyCloudEdit(undoCloudEdit)}
                  disabled={!activeCloud || activeCloud.history.length === 0}
                  style={{
                    flex: 1, padding: '4px 8px', fontSize: '11px', borderRadius: '4px', border: '1px solid #ccc',
                    background: activeCloud && activeCloud.history.length > 0 ? '#ffc107' : '#e9ecef',
                    cursor: activeCloud && activeCloud.history.length > 0 ? 'pointer' : 'not-allowed'
                  }}
                >
                  ↩️ Отменить ({activeCloud ? activeCloud.history.length : 0})
                </button>
                <button
                  onClick={() => applyCloudEdit(resetCloudEdits)}
                  disabled={!activeCloud || activeCloud.history.length === 0}
                  style={{
                    flex: 1, padding: '4px 8px', fontSize: '11px', borderRadius: '4px', border: '1px solid #ccc',
                    background: activeCloud && activeCloud.history.length > 0 ? '#fff' : '#e9ecef',
                    cursor: activeCloud && activeCloud.history.length > 0 ? 'pointer' : 'not-allowed'
                  }}
                >
                  🔄 Сбросить
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Список слоёв: ТЕПЕРЬ С ВЫБОРОМ АКТИВНОГО ОБЛАКА ДЛЯ ПРАВКИ */}
        <div style={{ marginTop: '12px' }}>
          <h4 style={{ margin: '0 0 8px 0', fontSize: '13px', color: '#333' }}>
            Слои ({clouds.length})
          </h4>

          {clouds.length === 0 ? (
            <div style={{ fontSize: '12px', color: '#888', fontStyle: 'italic' }}>
              Нет загруженных наборов
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '200px', overflowY: 'auto' }}>
              {clouds.map((cloud) => {
                const isActive = cloud.id === activeCloudId;
                return (
                  <div 
                    key={cloud.id} 
                    onClick={() => {
                      if (cloud.id !== activeCloudId) {
                        setSelectedPoint(null);
                        setSelectedGroup(null);
                      }
                      setActiveCloudId(cloud.id);
                    }}
                    style={{ 
                      display: 'flex', flexDirection: 'column', gap: '4px',
                      padding: '8px', borderRadius: '6px', cursor: 'pointer',
                      background: isActive ? '#e7f1ff' : '#f8f9fa',
                      border: isActive ? '2px solid #007bff' : '1px solid #eee'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <input 
                        type="checkbox" 
                        checked={cloud.visible} 
                        onClick={(e) => e.stopPropagation()}
                        onChange={event => setCloudVisibility(cloud, event.target.checked)}
                        aria-label={`Видимость слоя ${cloud.name}`}
                        style={{ cursor: 'pointer' }}
                      />

                      <div style={{ flex: 1, margin: '0 6px', overflow: 'hidden' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <input 
                            type="text" 
                            value={cloud.name} 
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => renameCloud(cloud.id, e.target.value)} 
                            title="Кликните для переименования"
                            style={{ flex: 1, minWidth: 0, fontSize: '12px', fontWeight: 'bold', border: 'none', background: 'transparent' }}
                          />
                          {isActive && (
                            <span style={{ fontSize: '10px', background: '#007bff', color: '#fff', padding: '1px 4px', borderRadius: '3px' }}>
                              Активно
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '11px', color: '#666' }}>
                          Точек: <b>{cloud.pointCount.toLocaleString('ru-RU')}</b>
                        </div>
                      </div>

                      <input 
                        type="color" 
                        value={cloud.color} 
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => changeDisplayStyle(cloud.id, { color: e.target.value })}
                        title="Базовый цвет облака"
                        style={{ width: '20px', height: '20px', border: 'none', cursor: 'pointer', background: 'transparent', marginRight: '4px' }}
                      />

                      <button onClick={(e) => { e.stopPropagation(); focusCloud(cloud.tileset); }} disabled={!cloud.visible} title="Прилететь к облаку" style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '13px' }}>
                        🎯
                      </button>

                      <button onClick={(e) => { e.stopPropagation(); removeCloud(cloud.id); }} title="Удалить" style={{ border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '13px', color: '#dc3545' }}>
                        ❌
                      </button>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: '#555', marginTop: '2px' }} onClick={(e) => e.stopPropagation()}>
                      <span>Смещение Z:</span>
                      <input 
                        type="range" 
                        min="-200" 
                        max="200" 
                        step="5" 
                        value={cloud.heightOffset} 
                        onChange={(e) => changeHeight(cloud.id, e.target.value)} 
                        style={{ flex: 1, cursor: 'pointer' }}
                      />
                      <span style={{ minWidth: '35px', textAlign: 'right' }}>{cloud.heightOffset}м</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {statusMsg && (
          <div role="status" style={{ marginTop: '10px', fontSize: '12px', color: '#0757a8', fontWeight: '500', overflowWrap: 'anywhere' }}>
            {statusMsg}
          </div>
        )}
      </aside>
      {uploadError && (
        <dialog ref={errorDialog} aria-labelledby="upload-error-title" onClose={() => setUploadError(null)}
          style={{ width: 'min(440px, calc(100% - 48px))', boxSizing: 'border-box', padding: '20px', border: '0', borderRadius: '10px', fontFamily: 'system-ui, sans-serif', overflowWrap: 'anywhere' }}>
          <h2 id="upload-error-title" style={{ marginTop: 0, fontSize: '18px' }}>{uploadError.title}</h2>
          <p>{uploadError.message}</p>
          <p>{uploadError.recommendation}</p>
          <button onClick={() => {
            errorDialog.current.close();
            fileInput.current.click();
          }}>Выбрать другой файл</button>
          <button onClick={() => errorDialog.current.close()} style={{ marginLeft: '8px' }}>Закрыть</button>
        </dialog>
      )}
    </div>
  );
}
