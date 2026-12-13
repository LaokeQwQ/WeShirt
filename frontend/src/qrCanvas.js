/** Render a 2D boolean QR matrix onto a canvas with clamped integer sizing. */
export function renderQrMatrixToCanvas(canvas, matrix, options = {}) {
  if (!canvas || !Array.isArray(matrix) || matrix.length === 0) {
    throw new Error('invalid_qr_matrix')
  }
  const modules = matrix.length
  const rawSize = Number(options.width ?? options.size ?? 220)
  const width = Math.max(120, Math.min(400, Number.isFinite(rawSize) ? Math.round(rawSize) : 220))
  const dark = options.dark || '#071321'
  const light = options.light || '#ffffff'

  canvas.width = width
  canvas.height = width
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas_2d_unavailable')

  ctx.fillStyle = light
  ctx.fillRect(0, 0, width, width)

  ctx.fillStyle = dark
  const scale = width / modules
  for (let row = 0; row < modules; row++) {
    const line = matrix[row]
    if (!line) continue
    const y0 = Math.floor(row * scale)
    const y1 = Math.floor((row + 1) * scale)
    const h = y1 - y0
    if (h <= 0) continue
    for (let col = 0; col < modules; col++) {
      if (!line[col]) continue
      const x0 = Math.floor(col * scale)
      const x1 = Math.floor((col + 1) * scale)
      const w = x1 - x0
      if (w > 0) ctx.fillRect(x0, y0, w, h)
    }
  }
  return { width, modules }
}

/** Encode text with the provided QR encoder and draw it onto a canvas. */
export function renderQrToCanvas(canvas, text, encodeFn, options = {}) {
  if (typeof text !== 'string' || !text) throw new Error('empty_qr_text')
  if (typeof encodeFn !== 'function') throw new Error('invalid_qr_encoder')
  const border = Number.isInteger(options.margin) && options.margin >= 0 ? options.margin : 4
  const ecc = options.ecc || 'M'
  const encoded = encodeFn(text, { ecc, border })
  return renderQrMatrixToCanvas(canvas, encoded?.data, options)
}
