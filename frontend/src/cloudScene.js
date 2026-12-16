import { insideRadius } from './pointGroup.js';

export function renderOnDemandWhileWaiting(viewer) {
  if (!viewer || viewer.isDestroyed()) return () => {};
  const { scene } = viewer;
  const previousMode = scene.requestRenderMode;
  const previousThreshold = scene.maximumRenderTimeChange;
  scene.requestRenderMode = true;
  scene.maximumRenderTimeChange = Infinity;
  scene.requestRender();
  let restored = false;
  return () => {
    if (restored || viewer.isDestroyed()) return;
    restored = true;
    scene.requestRenderMode = previousMode;
    scene.maximumRenderTimeChange = previousThreshold;
    scene.requestRender();
  };
}

export const DEFAULT_POINT_SIZE = 2;
export const POINT_SIZES = [2, 3, 4, 5];

export function pointStyle({
  color, pointSize = DEFAULT_POINT_SIZE, deletedSpots, coloredSpots, movedPoints = [], groupRegions = [],
}) {
  const defines = {};
  const deletions = deletedSpots.map((spot, index) => {
    const name = `deleted_${index}`;
    defines[name] = `distance(\${POSITION_ABSOLUTE}, vec3(${spot.x}, ${spot.y}, ${spot.z}))`;
    return `\${${name}} < ${spot.r}`;
  });
  const colors = coloredSpots.slice().reverse().map((spot, index) => {
    const name = `colored_${index}`;
    defines[name] = `distance(\${POSITION_ABSOLUTE}, vec3(${spot.x}, ${spot.y}, ${spot.z}))`;
    return [`\${${name}} < ${spot.r}`, `color('${spot.color}')`];
  });
  for (const [index, spot] of groupRegions.entries()) {
    const name = `group_${index}`;
    defines[name] = `distance(\${POSITION_ABSOLUTE}, vec3(${spot.x}, ${spot.y}, ${spot.z}))`;
    deletions.push(`\${${name}} <= ${spot.r}`);
  }
  for (const { local, world } of movedPoints) {
    // The local coordinate identifies the vertex. The world check separates tile origins.
    const localPosition = '${POSITION}';
    const worldPosition = '${POSITION_ABSOLUTE}';
    deletions.push(
      `(${localPosition} === vec3(${local.x}, ${local.y}, ${local.z}) && ` +
      `distance(${worldPosition}, vec3(${world.x}, ${world.y}, ${world.z})) < 2.0)`,
    );
  }
  colors.push(["true", `color('${color}')`]);

  return {
    defines,
    pointSize,
    show: deletions.length ? `!(${deletions.join(" || ")})` : "true",
    color: { conditions: colors },
  };
}

function cloudGeometry(cloud) {
  const { deletedSpots, coloredSpots, movedPoints = [], groupRegions = [], groupPoints = [] } = cloud;
  return { deletedSpots, coloredSpots, movedPoints, groupRegions, groupPoints };
}

export function editCloud(cloud, type, edit) {
  const before = cloudGeometry(cloud);
  let geometry;
  if (type === 'group') {
    geometry = edit;
  } else if (type === 'move') {
    geometry = { movedPoints: [...before.movedPoints, edit] };
  } else {
    const updateMarker = (marker) => {
      if (marker.hidden || !insideRadius(marker.destination, edit)) return marker;
      return type === 'delete' ? { ...marker, hidden: true } : { ...marker, color: edit.color };
    };
    geometry = {
      deletedSpots: type === 'delete' ? [...before.deletedSpots, edit] : before.deletedSpots,
      coloredSpots: type === 'color' ? [...before.coloredSpots, edit] : before.coloredSpots,
      movedPoints: before.movedPoints.map(updateMarker),
      groupPoints: before.groupPoints.map(updateMarker),
    };
  }
  return {
    ...cloud,
    ...geometry,
    history: [...cloud.history, before],
  };
}

export function undoCloudEdit(cloud) {
  const previous = cloud.history.at(-1);
  if (!previous) return cloud;
  return {
    ...cloud,
    ...previous,
    history: cloud.history.slice(0, -1),
  };
}

export function resetCloudEdits(cloud) {
  return { ...cloud, deletedSpots: [], coloredSpots: [], movedPoints: [], groupRegions: [], groupPoints: [], history: [] };
}

export function updateCloud(clouds, id, update) {
  return clouds.map(cloud => cloud.id === id ? { ...cloud, ...update } : cloud);
}

export function visiblePointCount(clouds) {
  return clouds.reduce((count, cloud) => count + (cloud.visible ? cloud.pointCount : 0), 0);
}

export function focusTileset(viewer, tileset, HeadingPitchRange) {
  return viewer.flyTo(tileset, { duration: 1.5, offset: new HeadingPitchRange(0, -0.6, 0) });
}
