/**
 * 圆形裁剪的纯数学。
 *
 * 抽出来是因为预览（280px DOM）和导出（32/64/128 canvas）必须用同一套坐标：
 * 各写一份迟早出现"预览里居中、存下来偏左"这种只在某些尺寸下才露出来的 bug。
 * 这里不碰 DOM，单测能直接算边界。
 */

/** 预览框边长。三个输出尺寸都由它按比例缩放，改这里会同时影响预览与导出 */
export const AVATAR_CROP_VIEWPORT = 280;

export const AVATAR_MIN_ZOOM = 1;
export const AVATAR_MAX_ZOOM = 3;

/** 图片在裁剪框里的变换。x/y 是图片左上角相对裁剪框的偏移，永远是 0 或负数 */
export interface CropTransform {
  /** 相对"刚好盖满"的放大倍数，取值 1~3 */
  zoom: number;
  x: number;
  y: number;
}

/** 给 <img> 或 canvas 用的绝对几何 */
export interface CropGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 图片原始像素 → 裁剪框像素的比例 */
  scale: number;
}

function assertPositive(imageWidth: number, imageHeight: number, viewport: number): void {
  if (imageWidth <= 0 || imageHeight <= 0 || viewport <= 0) {
    throw new Error("图片与裁剪框的尺寸必须大于 0");
  }
}

function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return AVATAR_MIN_ZOOM;
  return Math.min(AVATAR_MAX_ZOOM, Math.max(AVATAR_MIN_ZOOM, zoom));
}

/** 刚好盖满裁剪框所需的比例：短边决定，保证圆形区域不露白 */
export function coverScale(imageWidth: number, imageHeight: number, viewport: number): number {
  assertPositive(imageWidth, imageHeight, viewport);
  return Math.max(viewport / imageWidth, viewport / imageHeight);
}

/** 当前 zoom 下图片的实际显示尺寸 */
function renderedSize(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
  zoom: number,
): { width: number; height: number; scale: number } {
  const scale = coverScale(imageWidth, imageHeight, viewport) * clampZoom(zoom);
  return { width: imageWidth * scale, height: imageHeight * scale, scale };
}

/**
 * 把偏移夹回"图片始终盖满裁剪框"的范围。
 *
 * 上界恒为 0（图片左上角不能往右下跑，否则圆形里会露底），
 * 下界是"图片右下角刚好贴住裁剪框右下角"。
 */
export function clampCrop(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
  crop: CropTransform,
): CropTransform {
  const { width, height } = renderedSize(imageWidth, imageHeight, viewport, crop.zoom);
  const minX = viewport - width;
  const minY = viewport - height;
  return {
    zoom: clampZoom(crop.zoom),
    x: Math.min(0, Math.max(minX, crop.x)),
    y: Math.min(0, Math.max(minY, crop.y)),
  };
}

/** 初始状态：zoom=1，图片居中 */
export function initialCrop(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
): CropTransform {
  const { width, height } = renderedSize(imageWidth, imageHeight, viewport, 1);
  return clampCrop(imageWidth, imageHeight, viewport, {
    zoom: 1,
    x: (viewport - width) / 2,
    y: (viewport - height) / 2,
  });
}

/** 拖动：在上一帧基础上加位移，再夹边界。用 origin 而不是累加，避免一帧丢事件就漂移 */
export function panCrop(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
  crop: CropTransform,
  dx: number,
  dy: number,
): CropTransform {
  return clampCrop(imageWidth, imageHeight, viewport, {
    zoom: crop.zoom,
    x: crop.x + dx,
    y: crop.y + dy,
  });
}

/**
 * 缩放时保持裁剪框中心对着的图片点不动。
 *
 * 直接按左上角缩放会让画面往右下跑：用户刚对准脸，一拉滑块脸就没了。
 * 先把中心点换算回图片坐标，再按新比例反推左上角。
 */
export function zoomCrop(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
  crop: CropTransform,
  nextZoom: number,
): CropTransform {
  const before = renderedSize(imageWidth, imageHeight, viewport, crop.zoom);
  const after = renderedSize(imageWidth, imageHeight, viewport, nextZoom);
  // 中心点占图片宽高的比例（0~1），不依赖原始像素尺寸
  const centerX = (viewport / 2 - crop.x) / before.width;
  const centerY = (viewport / 2 - crop.y) / before.height;
  return clampCrop(imageWidth, imageHeight, viewport, {
    zoom: nextZoom,
    x: viewport / 2 - centerX * after.width,
    y: viewport / 2 - centerY * after.height,
  });
}

/** 当前裁剪状态对应到指定输出尺寸的绘制几何 */
export function cropGeometry(
  imageWidth: number,
  imageHeight: number,
  viewport: number,
  crop: CropTransform,
  outputSize: number,
): CropGeometry {
  const safe = clampCrop(imageWidth, imageHeight, viewport, crop);
  const { width, height, scale } = renderedSize(imageWidth, imageHeight, viewport, safe.zoom);
  const factor = outputSize / viewport;
  return {
    x: safe.x * factor,
    y: safe.y * factor,
    width: width * factor,
    height: height * factor,
    scale: scale * factor,
  };
}
