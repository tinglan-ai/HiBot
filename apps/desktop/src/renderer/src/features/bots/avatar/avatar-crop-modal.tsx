import { useCallback, useEffect, useRef, useState } from "react";
import type { AvatarUploadInput } from "@hibot/protocol";
import { errorText } from "../../../lib/error.js";
import {
  AVATAR_CROP_VIEWPORT,
  AVATAR_MAX_ZOOM,
  AVATAR_MIN_ZOOM,
  cropGeometry,
  initialCrop,
  panCrop,
  zoomCrop,
  type CropTransform,
} from "../../../lib/avatar.js";
import { keepFocusInside, useDialogFocus } from "../../../hooks/use-dialog-focus.js";

/** 业务允许的格式与大小，和产品文档第 4.2 节一致 */
const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

interface LoadedImage {
  element: HTMLImageElement;
  width: number;
  height: number;
}

/**
 * 上传头像的裁剪弹层。
 *
 * 圆形预览用 CSS 的 border-radius + overflow:hidden，最终 PNG 用 canvas 的圆形 clip：
 * 两处都按同一套 cropGeometry 画，预览看到的就是存下来的那部分。
 * 上传在"确认"时就完成，失败留在弹层里重试——父组件拿到的永远是 upload:<id>，
 * 不会把 dataURL 写进 agents 表。
 */
export function AvatarCropModal({
  onClose,
  onConfirm,
}: {
  onClose: () => void;
  onConfirm: (input: AvatarUploadInput) => Promise<void>;
}): React.JSX.Element {
  const [image, setImage] = useState<LoadedImage | null>(null);
  const [crop, setCrop] = useState<CropTransform | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; origin: CropTransform } | null>(null);
  // Esc 关闭要读最新的 busy，但 onClose 的引用必须稳定：useDialogFocus 依赖它，
  // 每次上传状态变化都重跑 effect 会把焦点从弹层里拽出去再抢回来。
  const busyRef = useRef(false);
  busyRef.current = busy;

  // 每次换图都释放上一张的 object URL：不释放会一直攥着用户磁盘上的文件句柄
  useEffect(() => {
    return () => {
      if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose();
  }, [onClose]);
  const dialogRef = useDialogFocus<HTMLDivElement>(requestClose);

  function pickFile(event: React.ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    // 清空 value：同一张图选第二次也要能触发 change
    event.target.value = "";
    if (!file) return;
    if (!(ACCEPTED_TYPES as readonly string[]).includes(file.type)) {
      setError("只支持 PNG / JPG / WebP / GIF 图片。");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError("图片不能超过 5MB。");
      return;
    }

    const url = URL.createObjectURL(file);
    const element = new Image();
    const fail = (): void => {
      URL.revokeObjectURL(url);
      setError("这张图片读不出来，换一张试试。");
    };
    element.addEventListener(
      "load",
      () => {
        element.removeEventListener("error", fail);
        if (element.naturalWidth <= 0 || element.naturalHeight <= 0) {
          fail();
          return;
        }
        setImage({
          element,
          width: element.naturalWidth,
          height: element.naturalHeight,
        });
        setCrop(initialCrop(element.naturalWidth, element.naturalHeight, AVATAR_CROP_VIEWPORT));
        setPreviewUrl(url);
        setError(null);
      },
      { once: true },
    );
    element.addEventListener("error", fail, { once: true });
    element.src = url;
  }

  function startDrag(event: React.PointerEvent<HTMLDivElement>): void {
    if (image === null || crop === null || busy) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startY: event.clientY, origin: crop };
  }

  function moveDrag(event: React.PointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current;
    if (drag === null || image === null) return;
    setCrop(
      panCrop(
        image.width,
        image.height,
        AVATAR_CROP_VIEWPORT,
        drag.origin,
        event.clientX - drag.startX,
        event.clientY - drag.startY,
      ),
    );
  }

  function endDrag(event: React.PointerEvent<HTMLDivElement>): void {
    if (dragRef.current === null) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  /** 把当前裁剪画到 size×size 的 canvas，裁圆形并导出 PNG dataURL */
  function renderDataUrl(size: number): string {
    if (image === null || crop === null) throw new Error("还没有选择图片");
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("这个环境不支持图片裁剪。");
    const geometry = cropGeometry(image.width, image.height, AVATAR_CROP_VIEWPORT, crop, size);
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(image.element, geometry.x, geometry.y, geometry.width, geometry.height);
    return canvas.toDataURL("image/png");
  }

  async function submit(): Promise<void> {
    if (image === null || crop === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm({
        s32: renderDataUrl(32),
        s64: renderDataUrl(64),
        s128: renderDataUrl(128),
      });
    } catch (err) {
      // 失败保留当前选择与裁剪位置：让用户改完尺寸/换图后直接重试，而不是从头再来
      setError(errorText(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    onClose();
  }

  const geometry =
    image === null || crop === null
      ? null
      : cropGeometry(image.width, image.height, AVATAR_CROP_VIEWPORT, crop, AVATAR_CROP_VIEWPORT);

  return (
    <div className="settings" data-testid="avatar-crop-backdrop" onClick={requestClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings__panel settings__panel--avatar"
        role="dialog"
        aria-modal="true"
        aria-labelledby="avatar-crop-title"
        data-testid="avatar-crop"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // 裁剪层叠在 Bot 表单里：Esc 必须只关这一层，不能顺带触发表单的"放弃修改"
          if (event.key === "Escape") {
            event.stopPropagation();
            requestClose();
            return;
          }
          keepFocusInside(event);
        }}
      >
        <h2 className="settings__title" id="avatar-crop-title">
          上传头像
        </h2>
        <p className="settings__intro">
          拖动图片调整位置，滑块缩放。确认后会生成 32 / 64 / 128 三档圆形图片。
        </p>

        {error === null ? null : (
          <div className="settings__status settings__status--bad" role="alert" data-testid="avatar-crop-error">
            {error}
          </div>
        )}

        <input
          ref={fileRef}
          className="avatar-crop__file"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={pickFile}
          data-testid="avatar-file"
        />

        {image === null || crop === null || geometry === null ? (
          <div className="avatar-crop__empty">
            <p className="panel__empty">选一张图片开始裁剪（PNG / JPG / WebP / GIF，最大 5MB）。</p>
            <button type="button" className="btn" onClick={() => fileRef.current?.click()} data-testid="avatar-choose">
              选择图片
            </button>
          </div>
        ) : (
          <>
            <div
              className="avatar-crop__viewport"
              data-testid="avatar-crop-viewport"
              onPointerDown={startDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <img
                className="avatar-crop__image"
                src={previewUrl ?? undefined}
                alt=""
                draggable={false}
                style={{
                  left: geometry.x,
                  top: geometry.y,
                  width: geometry.width,
                  height: geometry.height,
                }}
              />
            </div>
            <label className="avatar-crop__controls">
              <span className="settings__label">缩放</span>
              <input
                className="avatar-crop__slider"
                type="range"
                min={AVATAR_MIN_ZOOM}
                max={AVATAR_MAX_ZOOM}
                step={0.01}
                value={crop.zoom}
                disabled={busy}
                aria-label="缩放头像"
                data-testid="avatar-zoom"
                onChange={(event) => {
                  setCrop(
                    zoomCrop(
                      image.width,
                      image.height,
                      AVATAR_CROP_VIEWPORT,
                      crop,
                      Number(event.target.value),
                    ),
                  );
                }}
              />
            </label>
            <button
              type="button"
              className="btn btn--ghost btn--sm avatar-crop__rechoose"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
            >
              换一张
            </button>
          </>
        )}

        <div className="settings__actions">
          <button type="button" className="btn btn--ghost" onClick={requestClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void submit()}
            disabled={image === null || busy}
            data-testid="avatar-crop-confirm"
          >
            {busy ? "上传中…" : "确认"}
          </button>
        </div>
      </div>
    </div>
  );
}
