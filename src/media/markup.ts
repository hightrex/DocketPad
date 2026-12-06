/**
 * Finger-Draw Red Circle & Arrow Markup Geometry Helpers (Pure TypeScript).
 */

export type MarkupTool = 'circle' | 'arrow';

export const MARKUP_RED = '#EF4444';
export const DEFAULT_MARKUP_STROKE_WIDTH = 4;

export interface MarkupShape {
  readonly id: string;
  readonly tool: MarkupTool;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly color: string;
  readonly strokeWidth: number;
}

export interface CircleGeometry {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
}

export interface ArrowGeometry {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly headPolygonPoints: string;
}

/**
 * Ignores accidental single taps when finger-drawing on dirty screens.
 */
export function isMeaningfulMarkupDrag(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  minPx: number = 8
): boolean {
  const dx = endX - startX;
  const dy = endY - startY;
  return Math.hypot(dx, dy) >= minPx;
}

/**
 * Computes SVG circle center and radius from drag start (center) to drag end (edge).
 */
export function computeCircleProps(shape: MarkupShape): CircleGeometry {
  const dx = shape.endX - shape.startX;
  const dy = shape.endY - shape.startY;
  const r = Math.max(8, Math.round(Math.hypot(dx, dy)));
  return {
    cx: Math.round(shape.startX * 10) / 10,
    cy: Math.round(shape.startY * 10) / 10,
    r,
  };
}

/**
 * Computes SVG arrow shaft and triangular arrowhead polygon points from drag start to drag tip.
 */
export function computeArrowProps(
  shape: MarkupShape,
  headLength: number = 22,
  headAngleRad: number = Math.PI / 6
): ArrowGeometry {
  const x1 = shape.startX;
  const y1 = shape.startY;
  const x2 = shape.endX;
  const y2 = shape.endY;

  const angle = Math.atan2(y2 - y1, x2 - x1);
  const leftX = x2 - headLength * Math.cos(angle - headAngleRad);
  const leftY = y2 - headLength * Math.sin(angle - headAngleRad);
  const rightX = x2 - headLength * Math.cos(angle + headAngleRad);
  const rightY = y2 - headLength * Math.sin(angle + headAngleRad);

  const fmt = (n: number): string => String(Math.round(n * 10) / 10);
  const headPolygonPoints = `${fmt(x2)},${fmt(y2)} ${fmt(leftX)},${fmt(leftY)} ${fmt(rightX)},${fmt(rightY)}`;

  return {
    x1: Math.round(x1 * 10) / 10,
    y1: Math.round(y1 * 10) / 10,
    x2: Math.round(x2 * 10) / 10,
    y2: Math.round(y2 * 10) / 10,
    headPolygonPoints,
  };
}
