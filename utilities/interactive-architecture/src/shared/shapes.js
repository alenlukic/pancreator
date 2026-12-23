// SVG geometry shared by both modes: outlines, lines and arrowheads.

/** Direction in which a line leaves each side of a box. */
export const NORMAL = {
  left: [-1, 0],
  right: [1, 0],
  top: [0, -1],
  bottom: [0, 1],
}

function roundedBox(x, y, w, h, r) {
  const right = x + w
  const bottom = y + h
  return (
    `M${x + r} ${y}H${right - r}Q${right} ${y} ${right} ${y + r}` +
    `V${bottom - r}Q${right} ${bottom} ${right - r} ${bottom}` +
    `H${x + r}Q${x} ${bottom} ${x} ${bottom - r}` +
    `V${y + r}Q${x} ${y} ${x + r} ${y}Z`
  )
}

const RADIUS = 9
const LID = 9
const FOLD = 14
const POINT = 15

/**
 * Path data for the outline of a box. The first path is the closed outline;
 * any other is a detail line drawn on top of it.
 */
export function outline(kind, { x = 0, y = 0, w, h }) {
  const right = x + w
  const bottom = y + h
  const cx = x + w / 2
  const cy = y + h / 2
  switch (kind) {
    case 'store': {
      const quarter = w / 4
      return [
        `M${x} ${y + LID}C${x} ${y + 3} ${cx - quarter} ${y} ${cx} ${y}` +
          `S${right} ${y + 3} ${right} ${y + LID}V${bottom - LID}` +
          `C${right} ${bottom - 3} ${cx + quarter} ${bottom} ${cx} ${bottom}` +
          `S${x} ${bottom - 3} ${x} ${bottom - LID}Z`,
        `M${x} ${y + LID}C${x} ${y + 13} ${cx - quarter} ${y + 16} ` +
          `${cx} ${y + 16}S${right} ${y + 13} ${right} ${y + LID}`,
      ]
    }
    case 'artifact':
      return [
        `M${x} ${y}H${right - FOLD}L${right} ${y + FOLD}V${bottom}H${x}Z`,
        `M${right - FOLD} ${y}V${y + FOLD}H${right}`,
      ]
    case 'decision':
      return [
        `M${x + POINT} ${y}H${right - POINT}L${right} ${cy}` +
          `L${right - POINT} ${bottom}H${x + POINT}L${x} ${cy}Z`,
      ]
    case 'interface':
      return [roundedBox(x, y, w, h, RADIUS), `M${x} ${y + 9}H${right}`]
    case 'oval':
      return [
        `M${x} ${cy}A${w / 2} ${h / 2} 0 1 1 ${right} ${cy}` +
          `A${w / 2} ${h / 2} 0 1 1 ${x} ${cy}Z`,
      ]
    case 'diamond':
      return [`M${cx} ${y}L${right} ${cy}L${cx} ${bottom}L${x} ${cy}Z`]
    case 'text':
      return [`M${x} ${y}H${right}V${bottom}H${x}Z`]
    default:
      return [roundedBox(x, y, w, h, RADIUS)]
  }
}

/** Drop repeated points and points in the middle of a straight run. */
export function simplify(points) {
  const out = []
  for (const p of points) {
    const a = out.at(-1)
    const b = out.at(-2)
    if (a && Math.abs(a[0] - p[0]) < 0.5 && Math.abs(a[1] - p[1]) < 0.5) {
      continue
    }
    const vertical = b && b[0] === a[0] && a[0] === p[0]
    const horizontal = b && b[1] === a[1] && a[1] === p[1]
    if (vertical || horizontal) out.pop()
    out.push(p)
  }
  return out
}

/** Path through `[x, y]` points with rounded corners. */
export function linePath(points, radius = 8) {
  let d = `M${points[0][0]} ${points[0][1]}`
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1]
    const [x, y] = points[i]
    const [nx, ny] = points[i + 1]
    const before = Math.hypot(x - px, y - py)
    const after = Math.hypot(nx - x, ny - y)
    const r = Math.min(radius, before / 2, after / 2)
    d += `L${x - ((x - px) / before) * r} ${y - ((y - py) / before) * r}`
    d += `Q${x} ${y} ${x + ((nx - x) / after) * r} ${y + ((ny - y) / after) * r}`
  }
  const [x, y] = points.at(-1)
  return `${d}L${x} ${y}`
}

/**
 * An arrowhead that turns with its line and also works as a line start.
 * It grows with the line unless `size` fixes it in drawing units.
 */
export const arrowhead = (id, attributes, size) =>
  `<marker id="${id}" ${attributes} viewBox="0 0 8 8" refX="7" refY="4" ` +
  `markerWidth="${size ?? 7}" markerHeight="${size ?? 7}" ` +
  `${size ? 'markerUnits="userSpaceOnUse" ' : ''}orient="auto-start-reverse">` +
  `<path d="M0 .6 7.4 4 0 7.4Z"/></marker>`
