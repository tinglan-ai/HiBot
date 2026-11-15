import { describe, expect, it } from "vitest";
import {
  AVATAR_CROP_VIEWPORT,
  clampCrop,
  coverScale,
  cropGeometry,
  initialCrop,
  panCrop,
  zoomCrop,
  type CropTransform,
} from "./avatar.js";

const VIEWPORT = AVATAR_CROP_VIEWPORT;

/** 预览中心对应的图片位置（0~1）。缩放前后这个值不变，就说明中心没跑偏 */
function centerRatio(
  crop: CropTransform,
  imageWidth: number,
  imageHeight: number,
): { x: number; y: number } {
  const scale = coverScale(imageWidth, imageHeight, VIEWPORT) * crop.zoom;
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return { x: (VIEWPORT / 2 - crop.x) / width, y: (VIEWPORT / 2 - crop.y) / height };
}

describe("头像裁剪数学", () => {
  it("cover 缩放取长短边中更紧的一边，保证圆形区域不露白", () => {
    expect(coverScale(400, 200, VIEWPORT)).toBeCloseTo(1.4);
    expect(coverScale(200, 400, VIEWPORT)).toBeCloseTo(1.4);
    expect(coverScale(280, 280, VIEWPORT)).toBeCloseTo(1);

    const landscape = initialCrop(400, 200, VIEWPORT);
    expect(landscape.zoom).toBe(1);
    // 560×280 的图放进 280×280：横向居中后左右各溢出 140
    expect(landscape.x).toBeCloseTo(-140);
    expect(landscape.y).toBeCloseTo(0);
  });

  it("拖动时把偏移夹在边界内，图片不会被拖出圆形", () => {
    const image = { width: 400, height: 200 };
    const start = initialCrop(image.width, image.height, VIEWPORT);

    const farRight = panCrop(image.width, image.height, VIEWPORT, start, 10_000, 0);
    expect(farRight.x).toBe(0);

    const farLeft = panCrop(image.width, image.height, VIEWPORT, start, -10_000, 0);
    expect(farLeft.x).toBe(VIEWPORT - image.width * coverScale(image.width, image.height, VIEWPORT));
    expect(farLeft.y).toBe(0);

    const portrait = initialCrop(200, 400, VIEWPORT);
    expect(panCrop(200, 400, VIEWPORT, portrait, 0, 10_000).y).toBe(0);
    expect(panCrop(200, 400, VIEWPORT, portrait, 0, -10_000).y).toBe(
      VIEWPORT - 400 * coverScale(200, 400, VIEWPORT),
    );
    // 横向超出的一边在纵向图上本来就没有余量，拖它也还是 0
    expect(panCrop(200, 400, VIEWPORT, portrait, 10_000, 0).x).toBe(0);
  });

  it("缩放后预览中心对着的图片点不跑偏", () => {
    const before = initialCrop(400, 200, VIEWPORT);
    const beforeCenter = centerRatio(before, 400, 200);
    const after = zoomCrop(400, 200, VIEWPORT, before, 2);

    expect(after.zoom).toBe(2);
    const afterCenter = centerRatio(after, 400, 200);
    expect(afterCenter.x).toBeCloseTo(beforeCenter.x);
    expect(afterCenter.y).toBeCloseTo(beforeCenter.y);
    // 放大后仍然被边界夹住，不会因为保持中心反而露出空白
    expect(after.x).toBeLessThanOrEqual(0);
    expect(after.x).toBeGreaterThanOrEqual(VIEWPORT - 400 * coverScale(400, 200, VIEWPORT) * 2);
  });

  it("缩放范围夹在 1~3，导出几何按输出尺寸等比缩放", () => {
    const start = initialCrop(400, 200, VIEWPORT);
    expect(zoomCrop(400, 200, VIEWPORT, start, 0).zoom).toBe(1);
    expect(zoomCrop(400, 200, VIEWPORT, start, 10).zoom).toBe(3);
    expect(clampCrop(400, 200, VIEWPORT, { ...start, zoom: 10 }).zoom).toBe(3);

    const out = cropGeometry(400, 200, VIEWPORT, start, 32);
    expect(out.width).toBeCloseTo(64);
    expect(out.height).toBeCloseTo(32);
    expect(out.x).toBeCloseTo(-16);
    expect(out.y).toBeCloseTo(0);
  });
});
